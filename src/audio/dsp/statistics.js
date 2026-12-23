/**
 * Audio statistics — the measurements behind the Statistics window.
 *
 * Every figure is taken over the WHOLE region, never a capped window: a clip
 * count or a noise floor is a statement about all of it.
 *
 * ── THE NOISE FLOOR ─────────────────────────────────────────────────────────
 * The RMS of the quietest NOISE_WINDOW_S (0.5 s) in the region — long enough
 * that a gap between two words is not mistaken for a pause. Two things would
 * make that figure a lie, and both are reported rather than hidden:
 *
 *  - DIGITAL SILENCE. A muted or gated pause is quieter than any room, so one
 *    silenced second would read as a perfect recording. A block holding a run
 *    of ZERO_RUN_SAMPLES exact zeros in every channel is left out, and how much
 *    was left out is returned (`digitalSilenceS`).
 *  - NO PAUSE AT ALL. The quietest half second is then the voice. It is flagged
 *    `noiseFloorUnclear` when it lies within NOISE_CLEAR_GAP_DB of the region's
 *    own RMS, and nobody should judge a recording by it.
 *
 * ⚠ The server's ACX check averages VAD-chosen silence frames instead, so the
 * two can differ by a dB or so on the same file.
 *
 * Pure functions on Float32Array channels — no Web Audio, so they test in Node.
 */
import {
  measureIntegratedLufs, measureRmsDb, measureSamplePeakDb, measureTruePeakDb,
} from './loudness.js'

/** The short window of the loudest / quietest RMS readings, seconds. */
export const BLOCK_S = 0.05
/** The quietest stretch this long is the noise floor, seconds. */
export const NOISE_WINDOW_S = 0.5
/** This many exact zeros in a row, in every channel, is digital silence. */
export const ZERO_RUN_SAMPLES = 32
/** A noise floor closer than this to the region's RMS may be the voice (reasoned). */
export const NOISE_CLEAR_GAP_DB = 12
/**
 * A sample this high may be clipped: 16-bit full scale (32767 / 32768), with a
 * hair of room for float rounding. Audio clipped BEFORE it was turned down, or
 * by an analog input that never reached full scale, is not found by this.
 */
export const CLIP_LEVEL = 32767 / 32768 - 1e-6

const powerDb = p => (p > 0 ? 10 * Math.log10(p) : -Infinity)

/**
 * @typedef {Object} ChannelStatistics
 * @property {number} peakDb        loudest sample, dBFS
 * @property {number} truePeakDb    dBTP
 * @property {number} rmsDb         ungated RMS, dBFS
 * @property {number} loudestDb     loudest 50 ms RMS
 * @property {number} quietestDb    quietest 50 ms RMS that is not digital silence
 * @property {number} dcOffset      mean, as a fraction of full scale (signed)
 * @property {number} clipped       samples at or over CLIP_LEVEL
 */

/** One channel's figures; `silent[b]` marks the digitally silent blocks, `tailSilent` the last blockN samples. */
function channelStatistics(ch, blockN, silent, tailSilent) {
  let sum = 0
  let clipped = 0
  let loudest = 0
  let quietest = Infinity
  const blocks = silent.length
  for (let b = 0; b < blocks; b++) {
    const from = b * blockN
    const to = Math.min(ch.length, from + blockN)
    let sq = 0
    for (let i = from; i < to; i++) {
      const x = ch[i]
      sum += x
      sq += x * x
      if (x >= CLIP_LEVEL || x <= -CLIP_LEVEL) clipped++
    }
    // A short last block is not a 50 ms reading, unless it is all there is;
    // its samples are read by the full window on the region's end, below.
    if (to - from < blockN && blocks > 1) continue
    const p = sq / (to - from)
    if (p > loudest) loudest = p
    if (!silent[b] && p < quietest) quietest = p
  }
  if (blocks > 1 && ch.length % blockN) {
    let sq = 0
    for (let i = ch.length - blockN; i < ch.length; i++) sq += ch[i] * ch[i]
    const p = sq / blockN
    if (p > loudest) loudest = p
    if (!tailSilent && p < quietest) quietest = p
  }
  return {
    peakDb: measureSamplePeakDb([ch]),
    truePeakDb: measureTruePeakDb([ch]),
    rmsDb: measureRmsDb([ch]),
    loudestDb: powerDb(loudest),
    quietestDb: quietest === Infinity ? -Infinity : powerDb(quietest),
    dcOffset: ch.length ? sum / ch.length : 0,
    clipped,
  }
}

/** Whether a run of exact zeros in every channel reaches into the last blockN samples. */
function silentTail(channelData, n, blockN) {
  let run = 0
  for (let i = Math.max(0, n - blockN - ZERO_RUN_SAMPLES + 1); i < n; i++) {
    run = channelData.every(ch => ch[i] === 0) ? run + 1 : 0
    if (run >= ZERO_RUN_SAMPLES) return true
  }
  return false
}

/** Which blocks hold a run of exact zeros in every channel at once. */
function silentBlocks(channelData, n, blockN) {
  const silent = new Uint8Array(Math.ceil(n / blockN))
  let run = 0
  for (let i = 0; i < n; i++) {
    let zero = true
    for (const ch of channelData) if (ch[i] !== 0) { zero = false; break }
    run = zero ? run + 1 : 0
    // Marked at the block the run has reached, and the one it started in.
    if (run >= ZERO_RUN_SAMPLES) {
      silent[(i / blockN) | 0] = 1
      if (run === ZERO_RUN_SAMPLES) silent[((i - run + 1) / blockN) | 0] = 1
    }
  }
  return silent
}

/** The quietest NOISE_WINDOW_S clear of digital silence: `{ power, block }` or null. */
function quietestWindow(channelData, n, blockN, silent) {
  const span = Math.round(NOISE_WINDOW_S / BLOCK_S)
  const whole = Math.floor(n / blockN)
  if (whole < span) return null
  const power = new Float64Array(whole)
  for (let b = 0; b < whole; b++) {
    let s = 0
    for (const ch of channelData) {
      for (let i = b * blockN, to = i + blockN; i < to; i++) s += ch[i] * ch[i]
    }
    power[b] = s / (blockN * channelData.length)
  }
  let best = null
  for (let b = 0; b + span <= whole; b++) {
    let s = 0
    let clean = true
    for (let k = b; k < b + span; k++) {
      if (silent[k]) { clean = false; break }
      s += power[k]
    }
    if (clean && (!best || s / span < best.power)) best = { power: s / span, block: b }
  }
  return best
}

/** Index of the loudest sample, and of the first possibly clipped one (−1 for none). */
function peakPositions(channelData, n) {
  let peak = 0
  let peakAt = -1
  let clipAt = -1
  for (let i = 0; i < n; i++) {
    for (const ch of channelData) {
      const a = ch[i] < 0 ? -ch[i] : ch[i]
      if (a > peak) { peak = a; peakAt = i }
      if (clipAt < 0 && a >= CLIP_LEVEL) clipAt = i
    }
  }
  return { peakAt, clipAt }
}

/**
 * Every statistic of a region. Times are seconds from its start, null when
 * there is nothing to point at.
 *
 * @param {Float32Array[]} channelData
 * @param {number} sampleRate
 */
export function measureStatistics(channelData, sampleRate) {
  const n = channelData?.[0]?.length ?? 0
  if (!n || !(sampleRate > 0)) return null

  const blockN = Math.max(1, Math.round(BLOCK_S * sampleRate))
  const silent = silentBlocks(channelData, n, blockN)
  const tailSilent = silentTail(channelData, n, blockN)
  const channels = channelData.map(ch => channelStatistics(ch, blockN, silent, tailSilent))
  const { peakAt, clipAt } = peakPositions(channelData, n)
  const rmsDb = measureRmsDb(channelData)

  const quiet = quietestWindow(channelData, n, blockN, silent)
  const noiseFloorDb = quiet ? powerDb(quiet.power) : null
  let silentSamples = 0
  for (let b = 0; b < silent.length; b++) {
    if (silent[b]) silentSamples += Math.min(blockN, n - b * blockN)
  }

  return {
    durationS: n / sampleRate,
    channels,
    peakDb: Math.max(...channels.map(c => c.peakDb)),
    peakAtS: peakAt < 0 ? null : peakAt / sampleRate,
    truePeakDb: Math.max(...channels.map(c => c.truePeakDb)),
    rmsDb,
    lufs: measureIntegratedLufs(channelData, sampleRate),
    noiseFloorDb,
    noiseFloorAtS: quiet ? (quiet.block * blockN) / sampleRate : null,
    noiseFloorUnclear: noiseFloorDb !== null && noiseFloorDb > rmsDb - NOISE_CLEAR_GAP_DB,
    digitalSilenceS: silentSamples / sampleRate,
    clipped: channels.reduce((s, c) => s + c.clipped, 0),
    clipAtS: clipAt < 0 ? null : clipAt / sampleRate,
  }
}
