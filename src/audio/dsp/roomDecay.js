/**
 * Blind room-decay (T60) estimate from a recording, for Spectral Denoise's
 * REVERB control (the late-reverb term in denoiserProcessor.js).
 *
 * There is no impulse response to measure, so it reads the room off the
 * recording itself: wherever the voice stops abruptly, what is left is the
 * room ringing out, and its level falls along a straight line in dB whose
 * slope is −60 / T60. Per octave band (250 Hz – 4 kHz; 512-sample frames every
 * 5 ms, power averaged over 3 frames), it finds runs that start within
 * START_DB of the band's loudest frame and only fall (TOLERANCE_DB of give),
 * last ≥ 80 ms and drop ≥ MIN_DROP_DB, fits a line to the part still 5 dB over
 * the band's floor, and takes the MEDIAN slope over every band. Tighter (0.5 dB,
 * no averaging) found no decays at all on synthetic rooms; looser, or a slower
 * percentile, read 0.1–0.35 s long.
 *
 * Each decay is fitted from where its run has fallen FALL_START_DB (3 dB):
 * fitted from the run's start, a held vowel's flat end (flat within the 1 dB
 * of give) was taken for decay — a 0.25 s steady tone read a 0.4 s room as
 * 0.64 s, a 0.7 s room as 1.06.
 *
 * ⚠ A voice's own decay (a syllable fading out) reads as a FAST room, so the
 * pooled figure leans short, worst with the mic close in a long room (where
 * the room is quiet under the voice), and a dry voice reads ~0.15 s. Measured
 * (December 2026), true → read: held-tone syllables in 0.4 / 0.7 s rooms
 * 0.40 / 0.69 (far and close alike); synthetic narration, far mic 0.44 / 0.66,
 * close (direct sound 8 dB over the room) 0.34 / 0.44; the owner's echoey clip
 * 0.34, where a band-by-band fit read 0.3–0.4. It feeds a
 * model whose result moved under 1 dB for a T60 0.1 s short or 0.15 s long,
 * so this accuracy is enough; it is not an acoustic measurement.
 *
 * Pure and dependency-light (fft.js only), so a worker or the main thread can
 * run it.
 */

import { getFFT } from './fft.js'

const FRAME = 512
const SMOOTH_FRAMES = 3
const TOLERANCE_DB = 1
const START_DB = 25
const MIN_DROP_DB = 10
/** A decay is fitted from where its run has fallen this far. */
const FALL_START_DB = 3
const BAND_CENTRES = [250, 500, 1000, 2000, 4000]
/** Below this many decays the estimate is not trusted (null). */
export const ROOM_DECAY_MIN_DECAYS = 4
export const ROOM_DECAY_RANGE_S = [0.15, 1.5]

/**
 * @param {Float32Array} samples  mono
 * @param {number} sampleRate
 * @returns {{ decayS: number, decays: number } | null}
 */
export function estimateRoomDecay(samples, sampleRate) {
  const hop = Math.max(1, Math.round(sampleRate * 0.005))
  const hopS = hop / sampleRate
  const frames = samples.length >= FRAME ? Math.floor((samples.length - FRAME) / hop) + 1 : 0
  if (frames < 40) return null

  const fft = getFFT(FRAME)
  const win = new Float64Array(FRAME)
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME)
  const buf = new Float64Array(FRAME)
  const re = new Float64Array(FRAME / 2 + 1)
  const im = new Float64Array(FRAME / 2 + 1)
  const hzPerBin = sampleRate / FRAME
  const bands = BAND_CENTRES
    .filter(fc => fc * Math.SQRT2 < sampleRate / 2)
    .map(fc => [Math.max(1, Math.round(fc / Math.SQRT2 / hzPerBin)), Math.round(fc * Math.SQRT2 / hzPerBin)])
  const env = bands.map(() => new Float64Array(frames))

  for (let f = 0; f < frames; f++) {
    const o = f * hop
    for (let i = 0; i < FRAME; i++) buf[i] = samples[o + i] * win[i]
    fft.rfft(buf, re, im)
    for (let b = 0; b < bands.length; b++) {
      const [lo, hi] = bands[b]
      let acc = 0
      for (let k = lo; k <= hi; k++) acc += re[k] * re[k] + im[k] * im[k]
      env[b][f] = acc / (hi - lo + 1)
    }
  }
  // A short moving average in power, then dB: one frame's estimate over a
  // handful of bins is too rough for a run that must only fall.
  for (const e of env) {
    const c = Float64Array.from(e)
    const h = SMOOTH_FRAMES >> 1
    for (let f = 0; f < frames; f++) {
      let acc = 0, n = 0
      for (let d = -h; d <= h; d++) if (f + d >= 0 && f + d < frames) { acc += c[f + d]; n++ }
      e[f] = 10 * Math.log10(acc / n + 1e-30)
    }
  }

  const slopes = []
  for (const e of env) {
    let top = -Infinity
    for (let i = 0; i < e.length; i++) if (e[i] > top) top = e[i]
    const floor = percentile(e, 0.05)
    let i = 0
    while (i < e.length - 10) {
      if (e[i] <= top - START_DB) { i++; continue }
      let j = i
      while (j + 1 < e.length && e[j + 1] <= e[j] + TOLERANCE_DB) j++
      if ((j - i) * hopS >= 0.08 && e[i] - e[j] >= MIN_DROP_DB) {
        // Fit dB against time from where the run has begun to fall (a held
        // vowel is flat within TOLERANCE_DB, and fitted from its start a
        // steady 0.25 s tone read a 0.4 s room as 0.64 s) over the part still
        // clear of the floor.
        let i0 = i
        while (i0 < j && e[i0] > e[i] - FALL_START_DB) i0++
        let n = 0, st = 0, sy = 0, stt = 0, sty = 0
        for (let k = i0; k <= j; k++) {
          if (e[k] <= floor + 5) continue
          const t = (k - i0) * hopS
          n++; st += t; sy += e[k]; stt += t * t; sty += t * e[k]
        }
        if (n >= 12) {
          const slope = (n * sty - st * sy) / (n * stt - st * st)
          if (slope < 0) slopes.push(-slope)
        }
      }
      i = j + 1
    }
  }
  if (slopes.length < ROOM_DECAY_MIN_DECAYS) return null
  const decayS = 60 / percentile(slopes, 0.5)
  const [lo, hi] = ROOM_DECAY_RANGE_S
  return { decayS: Math.min(hi, Math.max(lo, decayS)), decays: slopes.length }
}

function percentile(a, p) {
  const s = Float64Array.from(a).sort()
  return s[Math.floor(p * (s.length - 1))]
}
