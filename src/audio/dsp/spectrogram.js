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
/** Below anything drawn; keeps the between-bin curve away from −Infinity. */
const DB_MIN = SPEC_FLOOR_DB - 30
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
  const db = new Float64Array(bins)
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
    for (let k = 0; k < bins; k++) db[k] = power[k] > 0 ? Math.max(DB_MIN, 10 * Math.log10(power[k])) : DB_MIN
    for (let r = 0; r < rows; r++) {
      let level
      if (first[r] === -1) {
        // Between bins: a curve through the four nearest, in dB. A windowed
        // tone's peak is close to a parabola there, which this curve follows
        // exactly, so a tone between two bins is drawn where it is rather
        // than snapped to the nearer bin (stair-steps on a gliding voice).
        const k = Math.min(bins - 2, Math.floor(at[r]))
        const u = at[r] - k
        const p0 = db[Math.max(0, k - 1)]
        const p1 = db[k]
        const p2 = db[k + 1]
        const p3 = db[Math.min(bins - 1, k + 2)]
        level = p1 + 0.5 * u * (p2 - p0 + u * (2 * p0 - 5 * p1 + 4 * p2 - p3 + u * (3 * (p1 - p2) + p3 - p0)))
      } else {
        level = DB_MIN
        for (let k = first[r]; k <= last[r]; k++) if (db[k] > level) level = db[k]
      }
      const t = (level - SPEC_FLOOR_DB) / span
      out[r * cols + c] = t <= 0 ? 0 : t >= 1 ? 255 : Math.round(t * 255)
    }
  }
  return out
}

/** The level a tile byte stands for, in dB; null at the floor (that or quieter). */
export function byteToDb(byte) {
  return byte > 0 ? SPEC_FLOOR_DB + (byte / 255) * (SPEC_TOP_DB - SPEC_FLOOR_DB) : null
}

/** Brightness: dB added to every level before it is coloured. Display only. */
export const SPEC_BOOST_MAX_DB = 36
export const SPEC_BOOST_STEP_DB = 6
export function clampBoost(db) {
  const v = Math.round((Number(db) || 0) / SPEC_BOOST_STEP_DB) * SPEC_BOOST_STEP_DB
  return Math.max(0, Math.min(SPEC_BOOST_MAX_DB, v))
}
/** Tile bytes a boost adds. */
export function boostBytes(db) {
  return Math.round((db / (SPEC_TOP_DB - SPEC_FLOOR_DB)) * 255)
}
