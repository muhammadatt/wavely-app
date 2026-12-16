/**
 * Spectral Denoise — how much of the VOICE the settings take away, the other
 * half of the trade-off the panel shows (owner, December 2026: what helps set
 * Sensitivity is seeing noise removed against voice eaten into; the LIVE
 * spectrum showed neither).
 *
 * It runs the kernel over a sample of the region the plugin will process (up
 * to 10 s in 5 blocks spread over it, voiceProfileSpans), on the channel mean
 * the kernel decides its gain on, and lets the kernel tally — per display
 * band — every time-frequency cell that stands VOICE_MARGIN (10 dB) over the
 * noise's mean and the cut its gain makes there, in dB
 * (DenoiserKernel._tallyVoice). The figure is the MEAN CUT over those cells,
 * each counted once: weighted by power, the loud vowels (never cut) hid every
 * quiet detail the settings took away and the total read ~0 at any setting. "Voice" is therefore anything well over
 * the learned (or tracked) noise: a loud breath counts. The first frames of a
 * run are left out while the decision-directed estimate — and in ADAPTIVE the
 * tracker — settles.
 *
 * Measured on the file, not on what reaches a chain slot (as the other
 * plugins' previews measure). Reasoned thresholds, not auditioned.
 */

import { DenoiserKernel } from './denoiserProcessor.js'
import { DENOISE_DISPLAY_BANDS, DENOISE_HOP_SIZE, binPowerToDb } from './dsp/spectralDenoise.js'

/** Amber from here: the first loss that may be heard. Reasoned. */
export const VOICE_LOSS_TOUCH_DB = 0.5
/** Red from here. Reasoned. */
export const VOICE_LOSS_WARN_DB = 1.5
/** A band is drawn only with at least this share of the busiest band's voice cells, and this many. */
const BAND_MIN_SHARE = 0.02
const BAND_MIN_CELLS = 20
const SMOOTH_BANDS = 2
/** Fewer voice cells than this share of all cells is no voice (stray noise outliers, a pause). */
const MIN_VOICE_SHARE = 5e-4
/** ROOM per band: a band needs this many tail cells (pooled ±SMOOTH_BANDS) to be drawn. */
const ROOM_BAND_MIN_CELLS = 40

/**
 * The predicted late tail per display band, before and after the cut: the
 * MEAN POWER of the cells the tail owns (binPowerToDb, the noise profile's
 * scale), pooled ±SMOOTH_BANDS. So it reads "how loud the echo is where there
 * is echo" — conditional, not a long-term average, which is why it stands
 * over the noise. NaN where a band holds too few tail cells. null with no
 * tail found.
 */
function roomBands(t) {
  const n = DENOISE_DISPLAY_BANDS
  const before = new Float32Array(n).fill(NaN)
  const after = new Float32Array(n).fill(NaN)
  let any = false
  for (let b = 0; b < n; b++) {
    let c = 0, i = 0, o = 0
    for (let j = Math.max(0, b - SMOOTH_BANDS); j <= Math.min(n - 1, b + SMOOTH_BANDS); j++) {
      c += t.roomCellsB[j]
      i += t.roomInB[j]
      o += t.roomOutB[j]
    }
    if (c < ROOM_BAND_MIN_CELLS || !(i > 0)) continue
    before[b] = binPowerToDb(i / c)
    after[b] = binPowerToDb(Math.max(o, 1e-30) / c)
    any = true
  }
  return any ? { before, after } : null
}

/**
 * @param {Float32Array} mono      the sample, channel mean
 * @param {number} sampleRate
 * @param {object} kernelParams    toKernelParams() of the panel's settings
 * @returns {{ totalDb: number|null, bandsDb: Float32Array, roomDb: number|null, roomBandsDb: object|null }} mean cut on voice, dB (≥ 0);
 *   bandsDb NaN where a band holds too little voice to say. null total when
 *   the sample holds no voice at all. roomDb: with REVERB on, how far the
 *   predicted late tail's energy came down (dB, ≥ 0); null with it off or no
 *   tail found. roomBandsDb: { before, after } per display band (see
 *   roomBands), or null with REVERB off or no tail found. With REVERB on,
 *   also what ECHO CAN reach (owner, December 2026: the display shows the
 *   echo still AVAILABLE to cut, not a level ECHO cannot get near): the same
 *   cells rendered at ECHO 100 (`ECHO_REACH_AMOUNT`) with every other setting
 *   as given — roomMaxDb (dB, ≥ 0) and roomBandsDb.max (the after level per
 *   band at ECHO 100). The cells are told apart by the tail at the ESTIMATE
 *   (reverbClassify), so both renders tally the same cells.
 */
export function measureVoiceLoss(mono, sampleRate, kernelParams) {
  // `reverbTally`: at ECHO 0 the tail is still predicted (not applied), so
  // the echo available to cut shows in full before the fader moves.
  const tally = runTally(mono, sampleRate, { ...kernelParams, reverbTally: true })
  const roomDb = roomDropDb(tally)
  const roomBandsDb = roomDb == null ? null : roomBands(tally)
  let roomMaxDb = null
  // Whenever there is a tail, even one too thin to draw per band: the ECHO
  // row's "of" figure must not fall back to what is already taken.
  if (roomDb != null) {
    const amount = +kernelParams.reverbAmount || 0
    const reach = amount >= ECHO_REACH_AMOUNT ? tally : runTally(mono, sampleRate, { ...kernelParams, reverbAmount: ECHO_REACH_AMOUNT, distanceTally: false })
    roomMaxDb = roomDropDb(reach)
    if (!(roomMaxDb >= roomDb)) roomMaxDb = roomDb // never "reached" more than reachable
    if (roomBandsDb) roomBandsDb.max = roomBands(reach)?.after ?? roomBandsDb.after
  }
  return { ...voiceResult(tally), roomDb, roomMaxDb, roomBandsDb, echoTailBandsDb: tailBands(tally), distanceBandsDb: distanceBands(tally) }
}

/**
 * DISTANCE per display band (with `distanceTally`): the reverberation the WPE
 * filter takes off at DISTANCE 100 — the mean power of R on the cells where
 * it stands over the noise (DenoiserKernel._tallyDistance), binPowerToDb's
 * scale, pooled ±SMOOTH_BANDS — before the cut (`before`) and after the noise
 * gain (`after`, at DISTANCE 0; DISTANCE m leaves (1 − m)² of it, which the
 * panel applies). NaN where a band holds too few cells; null with the tally
 * off or nothing over the noise. Measured with the filter learning the room
 * over the sample's few seconds, so it is a lower bound on a long file.
 */
function distanceBands(t) {
  if (!t.distCellsB) return null
  const n = DENOISE_DISPLAY_BANDS
  const before = new Float32Array(n).fill(NaN)
  const after = new Float32Array(n).fill(NaN)
  let any = false
  for (let b = 0; b < n; b++) {
    let c = 0, i = 0, o = 0
    for (let j = Math.max(0, b - SMOOTH_BANDS); j <= Math.min(n - 1, b + SMOOTH_BANDS); j++) {
      c += t.distCellsB[j]
      i += t.distInB[j]
      o += t.distOutB[j]
    }
    if (c < ROOM_BAND_MIN_CELLS || !(i > 0)) continue
    before[b] = binPowerToDb(i / c)
    after[b] = binPowerToDb(Math.max(o, 1e-30) / c)
    any = true
  }
  return any ? { before, after } : null
}

/**
 * ECHO's tail per display band (owner, December 2026: drawn on REVERB's
 * footing): the mean power of the PREDICTED late tail at the estimate on the
 * cells where it stands over the noise mean (DenoiserKernel._tallyVoice),
 * binPowerToDb's scale, pooled ±SMOOTH_BANDS. The panel takes ECHO's depth
 * (echoDepthFor) off it. ⚠ Like REVERB's, it is the part ECHO aims at, not the
 * drop in the sound: the cells hold the voice too, and the decision-directed
 * ξ holds the cut back just after a word, so RESULT's ECHO row (measured)
 * reads far less. NaN where too few cells; null with no tail.
 */
function tailBands(t) {
  if (!t.tailCellsB) return null
  const n = DENOISE_DISPLAY_BANDS
  const before = new Float32Array(n).fill(NaN)
  let any = false
  for (let b = 0; b < n; b++) {
    let c = 0, i = 0
    for (let j = Math.max(0, b - SMOOTH_BANDS); j <= Math.min(n - 1, b + SMOOTH_BANDS); j++) {
      c += t.tailCellsB[j]
      i += t.tailInB[j]
    }
    if (c < ROOM_BAND_MIN_CELLS || !(i > 0)) continue
    before[b] = binPowerToDb(i / c)
    any = true
  }
  return any ? { before } : null
}

/** The ECHO setting the "available" area measures against: the fader's top. */
export const ECHO_REACH_AMOUNT = 100

function roomDropDb(t) {
  return t.roomIn > 0 && t.roomOut > 0 ? Math.max(0, 10 * Math.log10(t.roomIn / t.roomOut)) : null
}

function runTally(mono, sampleRate, kernelParams) {
  const kernel = new DenoiserKernel(sampleRate)
  kernel.setParams(kernelParams)
  const settleS = kernelParams.noiseMode === 'adaptive' ? 3 : 0.6
  const tally = {
    skip: Math.round((settleS * sampleRate) / DENOISE_HOP_SIZE),
    cells: 0,
    in: new Float64Array(DENOISE_DISPLAY_BANDS),
    out: new Float64Array(DENOISE_DISPLAY_BANDS),
    roomIn: 0,
    roomOut: 0,
    roomCellsB: new Float64Array(DENOISE_DISPLAY_BANDS),
    roomInB: new Float64Array(DENOISE_DISPLAY_BANDS),
    roomOutB: new Float64Array(DENOISE_DISPLAY_BANDS),
  }
  kernel.voiceTally = tally
  const n = mono.length
  const out = new Float32Array(128)
  for (let off = 0; off < n; off += 128) {
    const len = Math.min(128, n - off)
    kernel.process([mono.subarray(off, off + len)], [out.subarray(0, len)], len)
  }
  return tally
}

function voiceResult(tally) {
  let cells = 0
  let cutDb = 0
  let maxCells = 0
  for (let b = 0; b < DENOISE_DISPLAY_BANDS; b++) {
    cells += tally.in[b]
    cutDb += tally.out[b]
    if (tally.in[b] > maxCells) maxCells = tally.in[b]
  }
  const bandsDb = new Float32Array(DENOISE_DISPLAY_BANDS).fill(NaN)
  if (!(cells > 0) || cells < tally.cells * MIN_VOICE_SHARE) return { totalDb: null, bandsDb }
  // Pooled over ±SMOOTH_BANDS (cell-weighted): one band's few cells made a
  // comb of spikes that read as noise rather than a place on the spectrum.
  for (let b = 0; b < DENOISE_DISPLAY_BANDS; b++) {
    if (tally.in[b] < maxCells * BAND_MIN_SHARE || tally.in[b] < BAND_MIN_CELLS) continue
    let c = 0
    let d = 0
    for (let j = Math.max(0, b - SMOOTH_BANDS); j <= Math.min(DENOISE_DISPLAY_BANDS - 1, b + SMOOTH_BANDS); j++) {
      c += tally.in[j]
      d += tally.out[j]
    }
    bandsDb[b] = d / c
  }
  return { totalDb: cutDb / cells, bandsDb }
}
