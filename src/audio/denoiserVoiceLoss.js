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
import {
  DENOISE_DISPLAY_BANDS, DENOISE_FFT_SIZE, DENOISE_HOP_SIZE, SPEECH_BAND_PERCENTILE,
  displayBandMap, powerToBandsDb,
} from './dsp/spectralDenoise.js'
import { getFFT, rfftBinCount } from './dsp/fft.js'
import { hannPeriodic } from './dsp/stft.js'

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

/**
 * @param {Float32Array} mono      the sample, channel mean
 * @param {number} sampleRate
 * @param {object} kernelParams    toKernelParams() of the panel's settings
 * @returns {{ totalDb: number|null, bandsDb: Float32Array }} mean cut on voice, dB (≥ 0);
 *   bandsDb NaN where a band holds too little voice to say. null total when
 *   the sample holds no voice at all.
 */
export function measureVoiceLoss(mono, sampleRate, kernelParams) {
  const kernel = new DenoiserKernel(sampleRate)
  kernel.setParams(kernelParams)
  const settleS = kernelParams.noiseMode === 'adaptive' ? 3 : 0.6
  const tally = {
    skip: Math.round((settleS * sampleRate) / DENOISE_HOP_SIZE),
    cells: 0,
    in: new Float64Array(DENOISE_DISPLAY_BANDS),
    out: new Float64Array(DENOISE_DISPLAY_BANDS),
  }
  kernel.voiceTally = tally
  const n = mono.length
  const out = new Float32Array(128)
  for (let off = 0; off < n; off += 128) {
    const len = Math.min(128, n - off)
    kernel.process([mono.subarray(off, off + len)], [out.subarray(0, len)], len)
  }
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

/** Frames under this (dBFS, frame RMS) are digital silence: left out of the voice's level. */
const VOICE_SILENCE_DB = -100

/**
 * The VOICE's level per display band, dB on the profile's own scale (the mean
 * |X|² of a band's bins under the kernel's window and transform — so it and
 * the noise can be drawn on one axis): the 90th percentile of every frame's
 * band level over the sample (SPEECH_BAND_PERCENTILE, the profile warning's
 * "speech" statistic), so pauses and quiet syllables do not pull it down.
 * Frames hop a whole FFT (no overlap): ~215 on a 10 s sample, plenty for a
 * percentile and a few ms of work. Depends on the file only, never on the
 * settings — the panel's fixed reference the noise is drawn against
 * (owner, December 2026).
 *
 * @param {Float32Array} mono  the sample, channel mean
 * @returns {Float32Array|null} per display band, dB; null when the sample is too short or silent
 */
export function voiceSpectrumDb(mono, sampleRate, { fftSize = DENOISE_FFT_SIZE, hop = DENOISE_FFT_SIZE } = {}) {
  const n = mono.length
  if (n < fftSize) return null
  const bins = rfftBinCount(fftSize)
  const fft = getFFT(fftSize)
  const win = hannPeriodic(fftSize)
  const map = displayBandMap(sampleRate, fftSize)
  const frame = new Float64Array(fftSize)
  const re = new Float64Array(bins)
  const im = new Float64Array(bins)
  const power = new Float64Array(bins)
  const bandDb = new Float32Array(DENOISE_DISPLAY_BANDS)
  const rows = []
  for (let o = 0; o + fftSize <= n; o += hop) {
    let acc = 0
    for (let i = 0; i < fftSize; i++) acc += mono[o + i] * mono[o + i]
    if (10 * Math.log10(acc / fftSize + 1e-30) < VOICE_SILENCE_DB) continue
    for (let i = 0; i < fftSize; i++) frame[i] = mono[o + i] * win[i]
    fft.rfft(frame, re, im)
    for (let k = 0; k < bins; k++) power[k] = re[k] * re[k] + im[k] * im[k]
    powerToBandsDb(power, map, bandDb, fftSize)
    rows.push(Float32Array.from(bandDb))
  }
  if (rows.length < 4) return null
  const out = new Float32Array(DENOISE_DISPLAY_BANDS)
  const col = new Float32Array(rows.length)
  const at = Math.min(rows.length - 1, Math.floor(SPEECH_BAND_PERCENTILE * rows.length))
  for (let b = 0; b < DENOISE_DISPLAY_BANDS; b++) {
    for (let j = 0; j < rows.length; j++) col[j] = rows[j][b]
    col.sort()
    out[b] = col[at]
  }
  // ±1 band in power: below ~500 Hz a band is narrower than a voice's harmonic
  // spacing and the curve combed between harmonics.
  const smooth = new Float32Array(DENOISE_DISPLAY_BANDS)
  for (let b = 0; b < DENOISE_DISPLAY_BANDS; b++) {
    let acc = 0
    let c = 0
    for (let j = Math.max(0, b - 1); j <= Math.min(DENOISE_DISPLAY_BANDS - 1, b + 1); j++) { acc += 10 ** (out[j] / 10); c++ }
    smooth[b] = 10 * Math.log10(acc / c)
  }
  return smooth
}
