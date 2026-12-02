/**
 * Spectral denoise — the pure-DSP pieces (no Web Audio, no worklet).
 *
 * A noise-PROFILE denoiser in the STFT domain: the noise's power spectrum is
 * learned once from room tone, and every frame each bin is turned down by the
 * Ephraim–Malah MMSE log-spectral-amplitude gain (MMSE-LSA, 1985), with the
 * a priori SNR from the "decision-directed" estimate. That pairing is what
 * keeps the residual from twinkling ("musical noise") the way plain spectral
 * subtraction does; a gain floor (Reduction) and gain smoothing finish it.
 *
 * It removes STATIONARY noise — hiss, fans, HVAC, preamp noise, steady room
 * tone. Noise that changes from moment to moment (traffic, keyboards, babble)
 * is not in a fixed profile and passes through; that is the server's DF3.
 *
 * Framing is StftProcessor's (dsp/stft.js): periodic Hann, 2048 / 512, rfft
 * unscaled. The profile is learned with the same window and transform, so its
 * units are the kernel's |X|² exactly and no scaling ever crosses the two.
 */

import { getFFT, rfftBinCount } from './fft.js'
import { hannPeriodic } from './stft.js'

export const DENOISE_FFT_SIZE = 2048
export const DENOISE_HOP_SIZE = 512

/** Decision-directed smoothing (Ephraim–Malah's 0.98). */
export const DD_ALPHA = 0.98
/** Floor on the a priori SNR, −25 dB: below it the gain rule is all floor anyway. */
export const XI_MIN = 10 ** (-25 / 10)

// ── Exponential integral E1(x), x > 0 ──────────────────────────────────────
//
// Abramowitz & Stegun 5.1.53 (x ≤ 1, |ε| < 2e-7) and 5.1.56 (x ≥ 1,
// |ε| < 5e-5). The gain uses exp(E1/2), so an absolute error of 5e-5 in E1 is
// a relative gain error of 2.5e-5 — 0.0002 dB.
export function expint1(x) {
  if (!(x > 0)) return Infinity
  if (x <= 1) {
    return -Math.log(x) - 0.57721566
      + x * (0.99999193 + x * (-0.24991055 + x * (0.05519968 + x * (-0.00976004 + x * 0.00107857))))
  }
  const num = x * x + 2.334733 * x + 0.250621
  const den = x * x + 3.330657 * x + 1.681534
  return (num / den) * Math.exp(-x) / x
}

/**
 * MMSE-LSA gain for one bin from the a priori SNR ξ and a posteriori SNR γ,
 * capped at 1 (the rule can exceed unity at very low γ, which would ADD noise).
 */
export function lsaGain(xi, gamma) {
  const r = xi / (1 + xi)
  const v = Math.max(r * gamma, 1e-8)
  // Past v ≈ 20, E1 < 1e-10: the exp is 1 to double precision.
  const g = v > 20 ? r : r * Math.exp(0.5 * expint1(v))
  return g > 1 ? 1 : g
}

// ── Noise profile ───────────────────────────────────────────────────────────

/** Frames under this RMS are digital silence (edits, padding, a stopped transport), never room tone. */
export const SILENCE_FLOOR_DB = -100

/**
 * Learn a noise profile from mono samples.
 *
 * `mode`:
 *   'auto' — the quietest `quietFraction` of frames by RMS, which on speech are
 *            the pauses. Biased a little LOW (a minimum of noisy frames sits
 *            under their mean), which the kernel's Threshold default offsets.
 *   'all'  — every non-silent frame: the caller says the samples ARE room tone.
 *
 * Two passes so memory stays flat on long material: frame RMS first (no FFT),
 * then the spectra of the chosen frames only.
 *
 * Returns { ok, reason?, profile (Float32Array, |X|² per bin), frames,
 *           noiseDb, speechDb, gapDb } — levels are frame RMS, dBFS.
 */
export function learnNoiseProfile(samples, {
  mode = 'auto',
  quietFraction = 0.1,
  fftSize = DENOISE_FFT_SIZE,
  hopSize = DENOISE_HOP_SIZE,
  minFrames = 16,
  withFrames = false,
} = {}) {
  const bins = rfftBinCount(fftSize)
  const n = samples.length
  const frameCount = n >= fftSize ? Math.floor((n - fftSize) / hopSize) + 1 : 0
  if (frameCount < minFrames) return { ok: false, reason: 'too-short', frames: 0 }

  // Pass 1: frame RMS in dB, digital silence excluded.
  const levels = []
  for (let f = 0; f < frameCount; f++) {
    const o = f * hopSize
    let acc = 0
    for (let i = 0; i < fftSize; i++) acc += samples[o + i] * samples[o + i]
    const db = 10 * Math.log10(acc / fftSize + 1e-30)
    if (db > SILENCE_FLOOR_DB) levels.push({ f, db })
  }
  if (levels.length < minFrames) return { ok: false, reason: 'silent', frames: 0 }

  const sorted = levels.map(l => l.db).sort((a, b) => a - b)
  const quantile = q => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  const speechDb = quantile(0.9)

  let chosen
  let cutDb = Infinity
  if (mode === 'all') {
    chosen = levels
  } else {
    const take = Math.max(minFrames, Math.floor(levels.length * quietFraction))
    cutDb = sorted[Math.min(sorted.length - 1, take - 1)]
    chosen = levels.filter(l => l.db <= cutDb).slice(0, take)
  }

  // Pass 2: mean power spectrum of the chosen frames.
  const fft = getFFT(fftSize)
  const win = hannPeriodic(fftSize)
  const frame = new Float64Array(fftSize)
  const re = new Float64Array(bins)
  const im = new Float64Array(bins)
  const acc = new Float64Array(bins)
  let levelAcc = 0
  for (const { f, db } of chosen) {
    const o = f * hopSize
    for (let i = 0; i < fftSize; i++) frame[i] = samples[o + i] * win[i]
    fft.rfft(frame, re, im)
    for (let k = 0; k < bins; k++) acc[k] += re[k] * re[k] + im[k] * im[k]
    levelAcc += 10 ** (db / 10)
  }
  const profile = new Float32Array(bins)
  for (let k = 0; k < bins; k++) profile[k] = acc[k] / chosen.length
  const noiseDb = 10 * Math.log10(levelAcc / chosen.length)

  return {
    ok: true,
    profile,
    frames: chosen.length,
    noiseDb,
    speechDb,
    gapDb: speechDb - noiseDb,
    // Which frames were heard as noise, for the panel's timeline: chosen[] in
    // frame order, as frame indices (hop `hopSize`, `fftSize` long).
    ...(withFrames ? { chosenFrames: Int32Array.from(chosen, c => c.f), frameCount, cutDb } : {}),
  }
}

/**
 * A power value from the kernel's spectrum as a sine-equivalent level, dBFS:
 * a full-scale sine's peak bin reads 0. For display only.
 */
export function binPowerToDb(power, fftSize = DENOISE_FFT_SIZE) {
  const half = fftSize / 4 // Σ hann / 2 = N/4
  return 10 * Math.log10(power / (half * half) + 1e-30)
}

// ── Display bands ───────────────────────────────────────────────────────────

export const DENOISE_DISPLAY_BANDS = 72
export const DENOISE_DISPLAY_MIN_HZ = 40

/**
 * bin → display band (log spaced, 40 Hz to Nyquist), −1 for bins below the
 * first band. Shared by the kernel (live spectra) and the panel (the profile),
 * so the two curves are drawn on one grid.
 */
export function displayBandMap(sampleRate, fftSize = DENOISE_FFT_SIZE, bands = DENOISE_DISPLAY_BANDS) {
  const bins = rfftBinCount(fftSize)
  const map = new Int16Array(bins)
  const lo = Math.log(DENOISE_DISPLAY_MIN_HZ)
  const hi = Math.log(sampleRate / 2)
  for (let k = 0; k < bins; k++) {
    const hz = (k * sampleRate) / fftSize
    if (hz < DENOISE_DISPLAY_MIN_HZ) { map[k] = -1; continue }
    map[k] = Math.min(bands - 1, Math.floor(((Math.log(hz) - lo) / (hi - lo)) * bands))
  }
  return map
}

/** Mean of `power` per display band, in dB (binPowerToDb). Empty bands borrow a neighbour. */
export function powerToBandsDb(power, map, out, fftSize = DENOISE_FFT_SIZE) {
  const bands = out.length
  const sum = new Float64Array(bands)
  const count = new Uint16Array(bands)
  for (let k = 0; k < map.length; k++) {
    const b = map[k]
    if (b < 0) continue
    sum[b] += power[k]
    count[b]++
  }
  let last = -120
  for (let b = 0; b < bands; b++) {
    if (count[b] > 0) last = binPowerToDb(sum[b] / count[b], fftSize)
    out[b] = last
  }
  return out
}

// ── Adaptive noise tracking ─────────────────────────────────────────────────

/**
 * Per-bin noise power tracker for ADAPTIVE mode — MCRA-2 (Rangachari &
 * Loizou, 2006), with Doblinger's continuous minimum tracking:
 *
 *   S   = |Y|² smoothed over ±1 bin, then in time (η)
 *   Smin follows S down at once and up slowly (γ, β)
 *   I   = S / Smin > δ(f)            speech present in this bin, this frame
 *   p   = αp·p + (1 − αp)·I          smoothed speech-presence probability
 *   N   = αs·N + (1 − αs)·|Y|²,  αs = αd + (1 − αd)·p
 *
 * N is a recursive AVERAGE of |Y|² over frames judged noise-only, so on steady
 * noise it converges on the same mean power a learned profile measures — the
 * minimum only gates the update, it is never the estimate. The constants are
 * the paper's (8 kHz, 10 ms frames) but for αd; at a 512-sample hop the frame
 * is 11.6 ms at 44.1 kHz, close enough that they carry over (pinned by the
 * tests rather than assumed).
 *
 * ⚠ A SOUND HELD LONGER THAN ~4 s IN ONE BIN BECOMES NOISE: the minimum rises
 * under it (γ) until it no longer reads as present. Speech never holds a pitch
 * that long; singing and music can.
 *
 * `seed(profile)` starts N (and the minimum) from a learned profile, so a
 * render does not spend its first seconds under-reducing.
 */
export const TRACKER = {
  eta: 0.7, // power smoothing in time
  gamma: 0.998, // minimum: rise rate
  beta: 0.96, // minimum: look-back
  alphaP: 0.2, // speech-presence smoothing
  // Noise update when speech is absent. The paper's 0.85 leaves each bin's
  // estimate wobbling 1.8 dB (std across bins, steady white noise) — the
  // twinkle adaptive mode pays for; 0.95 takes it to 1.3 and still follows a
  // 10 dB rise to within 1 dB in 2 s (0.85: 0.8 dB). Measured, synthetic.
  alphaD: 0.95,
  deltaLowHz: 1000, // δ = 2 (3 dB) below, 2 to 3 kHz, 5 (7 dB) above
  deltaHighHz: 3000,
}

export class NoiseTracker {
  constructor(bins, sampleRate, fftSize = DENOISE_FFT_SIZE, constants = TRACKER) {
    this.bins = bins
    this.c = constants
    this.S = new Float64Array(bins)
    this.Sprev = new Float64Array(bins)
    this.Smin = new Float64Array(bins)
    this.p = new Float64Array(bins)
    this.noise = new Float64Array(bins)
    this.delta = new Float64Array(bins)
    this.smoothed = new Float64Array(bins)
    const hzPerBin = sampleRate / fftSize
    for (let k = 0; k < bins; k++) {
      const hz = k * hzPerBin
      this.delta[k] = hz < constants.deltaLowHz ? 2 : hz < constants.deltaHighHz ? 2 : 5
    }
    this.started = false
  }

  reset() {
    this.started = false
    this.p.fill(0)
  }

  /** Start from a learned profile (|X|² per bin) instead of from the first frame. */
  seed(profile) {
    if (!profile || profile.length !== this.bins) return
    for (let k = 0; k < this.bins; k++) {
      const v = Math.max(profile[k], 1e-20)
      this.noise[k] = v
      this.S[k] = v
      this.Sprev[k] = v
      this.Smin[k] = v
    }
    this.p.fill(0)
    this.started = true
  }

  /** One frame of |Y|² per bin. Returns the updated noise estimate (a live view). */
  update(power) {
    const { bins, c, S, Sprev, Smin, p, noise, delta, smoothed } = this
    for (let k = 0; k < bins; k++) {
      const a = power[k > 0 ? k - 1 : k]
      const b = power[k < bins - 1 ? k + 1 : k]
      smoothed[k] = 0.25 * a + 0.5 * power[k] + 0.25 * b
    }
    if (!this.started) {
      for (let k = 0; k < bins; k++) {
        const v = Math.max(smoothed[k], 1e-20)
        S[k] = v; Sprev[k] = v; Smin[k] = v; noise[k] = v
      }
      this.started = true
      return noise
    }
    const { eta, gamma, beta, alphaP, alphaD } = c
    const riseK = (1 - gamma) / (1 - beta)
    for (let k = 0; k < bins; k++) {
      Sprev[k] = S[k]
      const s = eta * S[k] + (1 - eta) * smoothed[k]
      S[k] = s
      Smin[k] = Smin[k] < s
        ? gamma * Smin[k] + riseK * (s - beta * Sprev[k])
        : s
      if (Smin[k] < 1e-20) Smin[k] = 1e-20
      const present = s / Smin[k] > delta[k] ? 1 : 0
      p[k] = alphaP * p[k] + (1 - alphaP) * present
      // ⚠ GATED ON THIS FRAME'S DETECTION TOO, not on p alone: p lags a frame,
      // so with the paper's update the FIRST frame of a voiced onset leaked
      // 3 % of a sound 40 dB over the noise into N — measured +14 to +24 dB in
      // a held tone's harmonic bins, which then stayed (p ≈ 1 freezes N).
      const as = alphaD + (1 - alphaD) * (present ? 1 : p[k])
      noise[k] = Math.max(as * noise[k] + (1 - as) * power[k], 1e-20)
    }
    return noise
  }
}

/** Frame RMS (dBFS) equivalent of a per-bin power spectrum (Hann, rfft unscaled) — Parseval. */
export function powerToRmsDb(power, fftSize = DENOISE_FFT_SIZE) {
  let sum = 0
  const n = power.length
  for (let k = 0; k < n; k++) sum += (k === 0 || k === n - 1 ? 1 : 2) * power[k]
  // Σ|X|² over the full spectrum = N·Σ(x·w)², and Σw² = 3N/8 for a periodic Hann.
  return 10 * Math.log10(sum / (fftSize * (3 * fftSize) / 8) + 1e-30)
}
