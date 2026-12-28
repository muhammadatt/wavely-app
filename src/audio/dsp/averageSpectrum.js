/**
 * The average spectrum of a stretch of audio, without playing it.
 *
 * Read on the SAME SCALE as the live Spectrum Analyzer, so the two can be
 * compared: an AnalyserNode mixes its input to mono, applies a Blackman window
 * and reports |X[k]| / N in dB, with no correction for the window. This does
 * the same per frame (a full-scale sine reads −13.6 dB on both), then averages
 * POWER over half-overlapping frames (Welch's method), where the live display
 * smooths magnitude from frame to frame.
 *
 * `peakDb` is the loudest any frame reached in each bin: a brief whistle or
 * click that the average buries is still on it.
 *
 * Dependency-free apart from the FFT; runs in a worker.
 */
import { getFFT } from './fft.js'

/** The Web Audio spec's Blackman window (alpha 0.16). */
export function blackman(size) {
  const w = new Float64Array(size)
  for (let i = 0; i < size; i++) {
    const p = (2 * Math.PI * i) / size
    w[i] = 0.42 - 0.5 * Math.cos(p) + 0.08 * Math.cos(2 * p)
  }
  return w
}

const FLOOR_POWER = 1e-20 // −200 dB

/**
 * @param {Float32Array[]} channelData the region, one array per channel
 * @param {number} sampleRate
 * @param {number} fftSize a power of two
 * @returns {{ db: Float32Array, peakDb: Float32Array, binWidthHz: number, frames: number }}
 *   `fftSize / 2` bins each, as `getFloatFrequencyData` gives.
 */
export function averageSpectrum(channelData, sampleRate, fftSize) {
  const bins = fftSize >>> 1
  const fft = getFFT(fftSize)
  const win = blackman(fftSize)
  const length = channelData[0]?.length ?? 0
  const hop = fftSize >>> 1
  // A region shorter than a frame is one zero-padded frame.
  const whole = length <= fftSize ? (length > 0 ? 1 : 0) : 1 + Math.floor((length - fftSize) / hop)
  // What the hop grid leaves over at the end gets a frame of its own, aligned
  // to the region's end: dropped, a sound in the last samples read as silence.
  const tail = length > fftSize && (length - fftSize) % hop !== 0
  const frames = whole + (tail ? 1 : 0)

  const frame = new Float64Array(fftSize)
  const re = new Float64Array(bins + 1)
  const im = new Float64Array(bins + 1)
  const sum = new Float64Array(bins)
  const max = new Float64Array(bins)
  const chans = channelData.length
  const scale = 1 / (fftSize * fftSize)

  for (let f = 0; f < frames; f++) {
    const at = tail && f === frames - 1 ? length - fftSize : f * hop
    const n = Math.min(fftSize, length - at)
    for (let i = 0; i < n; i++) {
      let s = 0
      for (let c = 0; c < chans; c++) s += channelData[c][at + i]
      frame[i] = (s / chans) * win[i]
    }
    for (let i = n; i < fftSize; i++) frame[i] = 0
    fft.rfft(frame, re, im)
    for (let k = 0; k < bins; k++) {
      const p = (re[k] * re[k] + im[k] * im[k]) * scale
      sum[k] += p
      if (p > max[k]) max[k] = p
    }
  }

  const db = new Float32Array(bins)
  const peakDb = new Float32Array(bins)
  for (let k = 0; k < bins; k++) {
    db[k] = 10 * Math.log10(Math.max(FLOOR_POWER, frames ? sum[k] / frames : 0))
    peakDb[k] = 10 * Math.log10(Math.max(FLOOR_POWER, max[k]))
  }
  return { db, peakDb, binWidthHz: sampleRate / fftSize, frames }
}

/**
 * `averageSpectrum` for audio that arrives a window at a time (a region too
 * long to hold): `push` each window's channels in order, `finish()` for the
 * same result, the same frames in the same order.
 */
export function createAverageSpectrum(sampleRate, channelCount, fftSize) {
  const chans = Math.max(1, channelCount | 0)
  const bins = fftSize >>> 1
  const fft = getFFT(fftSize)
  const win = blackman(fftSize)
  const hop = fftSize >>> 1
  const frame = new Float64Array(fftSize)
  const re = new Float64Array(bins + 1)
  const im = new Float64Array(bins + 1)
  const sum = new Float64Array(bins)
  const max = new Float64Array(bins)
  const scale = 1 / (fftSize * fftSize)
  let carry = new Float64Array(0)   // the mono mix from the next frame's start
  let last = new Float64Array(0)    // the region's last fftSize frames of it
  let length = 0
  let frames = 0

  function add(mono, at, n) {
    for (let i = 0; i < n; i++) frame[i] = mono[at + i] * win[i]
    for (let i = n; i < fftSize; i++) frame[i] = 0
    fft.rfft(frame, re, im)
    for (let k = 0; k < bins; k++) {
      const p = (re[k] * re[k] + im[k] * im[k]) * scale
      sum[k] += p
      if (p > max[k]) max[k] = p
    }
    frames++
  }

  function push(channelData) {
    const len = channelData?.[0]?.length ?? 0
    if (!len) return
    const mono = new Float64Array(carry.length + len)
    mono.set(carry, 0)
    for (let i = 0; i < len; i++) {
      let s = 0
      for (let c = 0; c < chans; c++) s += (channelData[c] ?? channelData[channelData.length - 1])[i]
      mono[carry.length + i] = s / chans
    }
    length += len
    let at = 0
    for (; at + fftSize <= mono.length; at += hop) add(mono, at, fftSize)
    const fresh = mono.subarray(carry.length)
    const keep = Math.min(fftSize, last.length + fresh.length)
    const tail = new Float64Array(keep)
    const fromOld = keep - Math.min(fresh.length, keep)
    tail.set(last.subarray(last.length - fromOld), 0)
    tail.set(fresh.subarray(fresh.length - (keep - fromOld)), fromOld)
    last = tail
    carry = mono.slice(at)
  }

  function finish() {
    if (length > 0 && length <= fftSize && !frames) add(carry, 0, length)
    else if (length > fftSize && (length - fftSize) % hop !== 0) add(last, 0, fftSize)
    const db = new Float32Array(bins)
    const peakDb = new Float32Array(bins)
    for (let k = 0; k < bins; k++) {
      db[k] = 10 * Math.log10(Math.max(FLOOR_POWER, frames ? sum[k] / frames : 0))
      peakDb[k] = 10 * Math.log10(Math.max(FLOOR_POWER, max[k]))
    }
    return { db, peakDb, binWidthHz: sampleRate / fftSize, frames }
  }

  return { push, finish }
}
