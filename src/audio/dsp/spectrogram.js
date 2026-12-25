/**
 * The spectral view's picture: short-time spectra as rows of bytes.
 *
 * Dependency-free apart from the FFT; runs in a worker. A tile is `cols`
 * columns by `rows` frequency rows, one byte each (0 = the floor or quieter,
 * 255 = the top or louder), laid out as an image: row 0 is the HIGHEST
 * frequency, index = row * cols + col.
 *
 * Levels are |X| / N through a Hann window, so a full-scale sine reads −12 dB.
 * The dB window is fixed, as the Spectrum Analyzer's is: a view that rescaled
 * itself would make a quiet file look as busy as a loud one.
 */
import { getFFT } from './fft.js'
import { hannPeriodic } from './stft.js'

export const SPEC_ROWS = 256
export const SPEC_TOP_DB = -20
export const SPEC_FLOOR_DB = -110
/** The bottom of the LOG axis. Mains hum's fundamental sits above it. */
export const SPEC_LOG_MIN_HZ = 30
export const SPEC_SCALES = ['log', 'linear']

/** 46 ms at 44.1 kHz: 21 Hz bins, enough to tell hum's harmonics apart. */
export function specFftSize(sampleRate) {
  return sampleRate > 50000 ? 4096 : 2048
}

/** The top of the axis: Nyquist, or 20 kHz on the log axis when Nyquist is past it. */
export function specMaxHz(scale, sampleRate) {
  const nyquist = sampleRate / 2
  return scale === 'log' ? Math.min(20000, nyquist) : nyquist
}

/** Frequency at `frac` of the axis (0 = bottom, 1 = top). */
export function fracToHz(scale, sampleRate, frac) {
  const top = specMaxHz(scale, sampleRate)
  if (scale !== 'log') return frac * top
  return SPEC_LOG_MIN_HZ * (top / SPEC_LOG_MIN_HZ) ** frac
}

/** Where `hz` sits on the axis (0 = bottom, 1 = top); outside 0–1 when off it. */
export function hzToFrac(scale, sampleRate, hz) {
  const top = specMaxHz(scale, sampleRate)
  if (scale !== 'log') return hz / top
  return Math.log(Math.max(hz, 1e-6) / SPEC_LOG_MIN_HZ) / Math.log(top / SPEC_LOG_MIN_HZ)
}

/**
 * Which bins each row reads. A row wider than a bin takes its LOUDEST bin (a
 * whistle must not average away); a row narrower than one reads between its
 * two neighbours (`first` −1, position in `at`).
 */
export function rowBins({ fftSize, sampleRate, scale, rows = SPEC_ROWS }) {
  const binHz = sampleRate / fftSize
  const maxBin = fftSize / 2
  const first = new Int32Array(rows)
  const last = new Int32Array(rows)
  const at = new Float32Array(rows)
  for (let r = 0; r < rows; r++) {
    const lo = fracToHz(scale, sampleRate, (rows - 1 - r) / rows)
    const hi = fracToHz(scale, sampleRate, (rows - r) / rows)
    const f = Math.ceil(lo / binHz)
    const l = Math.min(maxBin, Math.ceil(hi / binHz) - 1)
    at[r] = Math.min(maxBin, (lo + hi) / 2 / binHz)
    if (l < f) { first[r] = -1; last[r] = -1 } else { first[r] = f; last[r] = l }
  }
  return { first, last, at }
}

/**
 * @param {Float32Array} frames `cols * framesPerCol` frames of `fftSize`
 *   samples, a column's frames together. A column shows the loudest of its
 *   frames in each bin, so a click between two sampled moments of a zoomed-out
 *   view is less likely to be missed.
 * @returns {Uint8Array} `rows * cols` bytes
 */
export function spectrogramTile(frames, { cols, framesPerCol = 1, fftSize, sampleRate, scale = 'log', rows = SPEC_ROWS }) {
  const fft = getFFT(fftSize)
  const win = hannPeriodic(fftSize)
  const bins = fftSize / 2 + 1
  const { first, last, at } = rowBins({ fftSize, sampleRate, scale, rows })
  const frame = new Float64Array(fftSize)
  const re = new Float64Array(bins)
  const im = new Float64Array(bins)
  const power = new Float64Array(bins)
  const out = new Uint8Array(rows * cols)
  const norm = 1 / (fftSize * fftSize)
  const span = SPEC_TOP_DB - SPEC_FLOOR_DB

  for (let c = 0; c < cols; c++) {
    power.fill(0)
    let any = false
    for (let j = 0; j < framesPerCol; j++) {
      const base = (c * framesPerCol + j) * fftSize
      let energy = 0
      for (let i = 0; i < fftSize; i++) {
        const v = frames[base + i]
        energy += v * v
        frame[i] = v * win[i]
      }
      if (energy === 0) continue
      any = true
      fft.rfft(frame, re, im)
      for (let k = 0; k < bins; k++) {
        const p = (re[k] * re[k] + im[k] * im[k]) * norm
        if (p > power[k]) power[k] = p
      }
    }
    if (!any) continue
    for (let r = 0; r < rows; r++) {
      let p
      if (first[r] === -1) {
        const k = Math.floor(at[r])
        const a = power[k]
        const b = power[Math.min(bins - 1, k + 1)]
        p = a + (b - a) * (at[r] - k)
      } else {
        p = 0
        for (let k = first[r]; k <= last[r]; k++) if (power[k] > p) p = power[k]
      }
      if (p <= 0) continue
      const t = (10 * Math.log10(p) - SPEC_FLOOR_DB) / span
      out[r * cols + c] = t <= 0 ? 0 : t >= 1 ? 255 : Math.round(t * 255)
    }
  }
  return out
}
