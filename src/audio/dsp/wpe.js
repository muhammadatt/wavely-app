/**
 * WPE dereverberation (weighted prediction error; Nakatani et al. 2010,
 * Yoshioka & Nakatani 2012), single channel, batch — a port of nara_wpe's
 * `wpe_v8` with `statistics_mode='full'` and `psd_context=0`.
 *
 * WHAT IT DOES. In the STFT domain the late reverb in bin f at frame t is, to a
 * good approximation, a linear combination of that bin's own past frames
 * (t − delay … t − delay − taps + 1): the room is a fixed convolution. WPE
 * finds the per-bin complex prediction filter G and subtracts the predicted
 * part, Z_t = Y_t − Gᴴ Ỹ_t. The `delay` frames nearest the present are left
 * out of the prediction, so the direct sound and the early reflections (which
 * the voice's own short-term correlation would otherwise cancel) are kept.
 * The filter is the weighted least-squares solution, the weight being the
 * inverse of the estimated clean power |Z_t|² (the first pass uses |Y_t|²) —
 * which is what keeps it from whitening the voice: loud frames count less.
 *
 * WHY THIS AND NOT A SPECTRAL ESTIMATE. Spectral Denoise's ROOM subtracts a
 * statistical estimate of the tail's POWER, so it cannot tell late reverb from
 * the voice's own sustain and must be shy under continuing speech. WPE
 * subtracts a PREDICTION with phase, so it takes the tail out from under the
 * next word as well. Measured on the owner's 9.6 s echo clip (dB re the word,
 * 50 / 150 ms after word ends): input −4.4 / −14.5, ROOM (speech-aware)
 * −4.5 / −17.8, WPE (STRONG) −4.9 / −16.0, with the speech level −0.4 dB and
 * the top end untouched. It must run on the whole region at once (the
 * statistics are sums over every frame).
 *
 * ⚠ ORDER: BEFORE A DENOISER. WPE assumes a fixed linear room; a denoiser's
 * time-varying gains break that, and its ADAPTIVE tracker reads cleaner pauses
 * once the tail is gone (WPE → denoise −8.1 dB in the true gaps against
 * denoise → WPE −7.3, the same cost to the speech).
 *
 * ⚠ THE PLUGIN NO LONGER USES THIS MODULE: Dereverb runs ONLINE WPE
 * (wpeOnline.js), live, which took as much tail off the echo clip at the MEDIUM
 * configuration (−16.2 dB) as this batch solve does at STRONG (−16.0). It is
 * kept as the reference the online filter is checked against (and the one
 * checked against nara_wpe itself), in test/dsp/wpe.test.js. Its block /
 * worker apply path was removed with the switch (recoverable from git).
 */

import { getFFT, rfftBinCount } from './fft.js'

/**
 * The strengths, each a whole STFT / filter configuration. Costs are for
 * 30 s of mono on one thread (the panel spreads the bins over workers).
 *
 *   LIGHT   2048 / 512, 10 taps (≈ 116 ms of tail), 3 passes
 *   MEDIUM  2048 / 512, 15 taps (≈ 174 ms), 5 passes — nara's config C
 *   STRONG  1024 / 256, 40 taps (≈ 232 ms at twice the time resolution),
 *           5 passes — config B, the one auditioned ("an appreciable
 *           improvement"), about 7× MEDIUM's cost
 *
 * `delay` 2 frames keeps the first ~23 ms (2048 / 512) or ~12 ms (1024 / 256)
 * of the reflections, which arrive with the voice.
 */
export const WPE_STRENGTHS = Object.freeze({
  light: Object.freeze({ size: 2048, shift: 512, taps: 10, delay: 2, iterations: 3 }),
  medium: Object.freeze({ size: 2048, shift: 512, taps: 15, delay: 2, iterations: 5 }),
  strong: Object.freeze({ size: 1024, shift: 256, taps: 40, delay: 2, iterations: 5 }),
})

/** nara's stft default: a periodic Blackman window. */
export function blackmanPeriodic(size) {
  const w = new Float64Array(size)
  for (let n = 0; n < size; n++) {
    const a = (2 * Math.PI * n) / size
    w[n] = 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a)
  }
  return w
}

/**
 * Frames for a signal of `length` samples: `size − shift` samples of zeros in
 * front (so the first sample sits under as many frames as every other) and
 * enough at the end for the last.
 */
export function frameCount(length, size, shift) {
  const padded = length + 2 * (size - shift)
  return Math.max(1, Math.ceil((padded - size) / shift) + 1)
}

/**
 * Bins [f0, f1) of the STFT of `x`, BIN-MAJOR: re[(f − f0)·T + t]. A worker
 * computes only the bins it will process (the FFTs are the cheap part).
 */
export function stftBins(x, { size, shift }, f0 = 0, f1 = rfftBinCount(size)) {
  const T = frameCount(x.length, size, shift)
  const nb = f1 - f0
  const re = new Float32Array(nb * T)
  const im = new Float32Array(nb * T)
  const fft = getFFT(size)
  const win = blackmanPeriodic(size)
  const frame = new Float64Array(size)
  const fr = new Float64Array(size / 2 + 1)
  const fi = new Float64Array(size / 2 + 1)
  const lead = size - shift
  for (let t = 0; t < T; t++) {
    const s0 = t * shift - lead
    for (let n = 0; n < size; n++) {
      const i = s0 + n
      frame[n] = i >= 0 && i < x.length ? x[i] * win[n] : 0
    }
    fft.rfft(frame, fr, fi)
    for (let f = f0; f < f1; f++) {
      re[(f - f0) * T + t] = fr[f]
      im[(f - f0) * T + t] = fi[f]
    }
  }
  return { re, im, frames: T }
}

/**
 * The inverse of stftBins (all bins, bin-major), weighted overlap-add with the
 * same window: y = Σ w·frame / Σ w². Exact reconstruction of an untouched STFT.
 */
export function istftBins(re, im, frames, length, { size, shift }) {
  const F = rfftBinCount(size)
  const fft = getFFT(size)
  const win = blackmanPeriodic(size)
  const lead = size - shift
  const acc = new Float64Array(length)
  const norm = new Float64Array(length)
  const fr = new Float64Array(F)
  const fi = new Float64Array(F)
  const out = new Float64Array(size)
  for (let t = 0; t < frames; t++) {
    for (let f = 0; f < F; f++) {
      fr[f] = re[f * frames + t]
      fi[f] = im[f * frames + t]
    }
    fft.irfft(fr, fi, out)
    const s0 = t * shift - lead
    for (let n = 0; n < size; n++) {
      const i = s0 + n
      if (i < 0 || i >= length) continue
      acc[i] += out[n] * win[n]
      norm[i] += win[n] * win[n]
    }
  }
  const y = new Float32Array(length)
  for (let i = 0; i < length; i++) y[i] = norm[i] > 1e-12 ? acc[i] / norm[i] : 0
  return y
}

/**
 * WPE on one bin, in place: (re, im)[off … off + T) are Y on entry and Z on
 * return. `work` is scratch from `wpeWork(taps, T)` (reused across bins).
 */
export function wpeBin(re, im, off, T, { taps, delay, iterations }, work = wpeWork(taps, T)) {
  const K = taps
  const { yr, yi, zr, zi, w, Rr, Ri, Pr, Pi, Gr, Gi, Lr, Li, vr, vi } = work
  for (let t = 0; t < T; t++) {
    yr[t] = zr[t] = re[off + t]
    yi[t] = zi[t] = im[off + t]
  }
  for (let it = 0; it < iterations; it++) {
    // Weights: 1 / max(|Z|², 1e-10 · max |Z|²), nara's _stable_positive_inverse.
    let pmax = 0
    for (let t = 0; t < T; t++) {
      const p = zr[t] * zr[t] + zi[t] * zi[t]
      w[t] = p
      if (p > pmax) pmax = p
    }
    if (pmax === 0) return
    const eps = 1e-10 * pmax
    for (let t = 0; t < T; t++) w[t] = 1 / (w[t] > eps ? w[t] : eps)

    // R = Σ w ỹ ỹᴴ (lower triangle), P = Σ w ỹ y*, ỹ_t[i] = y[t − delay − i].
    Rr.fill(0); Ri.fill(0); Pr.fill(0); Pi.fill(0)
    for (let t = delay; t < T; t++) {
      const wt = w[t]
      const n = Math.min(K, t - delay + 1) // taps reaching back to frame 0
      const base = t - delay
      const ytr = yr[t], yti = yi[t]
      for (let i = 0; i < n; i++) {
        const ar = wt * yr[base - i], ai = wt * yi[base - i]
        // P_i += a_i · conj(y_t)
        Pr[i] += ar * ytr + ai * yti
        Pi[i] += ai * ytr - ar * yti
        const row = i * K
        for (let j = 0; j <= i; j++) {
          const br = yr[base - j], bi = yi[base - j]
          // R_ij += a_i · conj(ỹ_j)
          Rr[row + j] += ar * br + ai * bi
          Ri[row + j] += ai * br - ar * bi
        }
      }
    }
    if (!solveHermitian(K, Rr, Ri, Pr, Pi, Gr, Gi, Lr, Li, vr, vi)) return

    // Z_t = Y_t − Σ conj(G_i) ỹ_t[i]
    for (let t = 0; t < T; t++) {
      let sr = 0, si = 0
      const base = t - delay
      const n = base < 0 ? 0 : Math.min(K, base + 1)
      for (let i = 0; i < n; i++) {
        const br = yr[base - i], bi = yi[base - i]
        sr += Gr[i] * br + Gi[i] * bi
        si += Gr[i] * bi - Gi[i] * br
      }
      zr[t] = yr[t] - sr
      zi[t] = yi[t] - si
    }
  }
  for (let t = 0; t < T; t++) {
    re[off + t] = zr[t]
    im[off + t] = zi[t]
  }
}

/** Scratch for wpeBin. */
export function wpeWork(taps, T) {
  const K = taps
  return {
    yr: new Float64Array(T), yi: new Float64Array(T),
    zr: new Float64Array(T), zi: new Float64Array(T),
    w: new Float64Array(T),
    Rr: new Float64Array(K * K), Ri: new Float64Array(K * K),
    Pr: new Float64Array(K), Pi: new Float64Array(K),
    Gr: new Float64Array(K), Gi: new Float64Array(K),
    Lr: new Float64Array(K * K), Li: new Float64Array(K * K),
    vr: new Float64Array(K), vi: new Float64Array(K),
  }
}

/**
 * Solve R G = P for Hermitian positive (semi)definite R, given its lower
 * triangle, by complex Cholesky with a whisper of diagonal loading (1e-9 of the
 * mean diagonal — a silent stretch makes R singular). False if R is empty.
 */
function solveHermitian(K, Rr, Ri, Pr, Pi, Gr, Gi, Lr, Li, vr, vi) {
  let tr = 0
  for (let i = 0; i < K; i++) tr += Rr[i * K + i]
  if (!(tr > 0)) return false
  const load = 1e-9 * (tr / K)
  for (let i = 0; i < K; i++) {
    for (let j = 0; j <= i; j++) {
      let sr = Rr[i * K + j] + (i === j ? load : 0)
      let si = Ri[i * K + j]
      // s −= Σ_k L_ik · conj(L_jk)
      for (let k = 0; k < j; k++) {
        const ar = Lr[i * K + k], ai = Li[i * K + k]
        const br = Lr[j * K + k], bi = Li[j * K + k]
        sr -= ar * br + ai * bi
        si -= ai * br - ar * bi
      }
      if (i === j) {
        const d = sr > load * 1e-3 ? Math.sqrt(sr) : Math.sqrt(load * 1e-3)
        Lr[i * K + i] = d
        Li[i * K + i] = 0
      } else {
        const d = Lr[j * K + j]
        Lr[i * K + j] = sr / d
        Li[i * K + j] = si / d
      }
    }
  }
  // L v = P
  for (let i = 0; i < K; i++) {
    let sr = Pr[i], si = Pi[i]
    for (let k = 0; k < i; k++) {
      const ar = Lr[i * K + k], ai = Li[i * K + k]
      sr -= ar * vr[k] - ai * vi[k]
      si -= ar * vi[k] + ai * vr[k]
    }
    const d = Lr[i * K + i]
    vr[i] = sr / d
    vi[i] = si / d
  }
  // Lᴴ G = v
  for (let i = K - 1; i >= 0; i--) {
    let sr = vr[i], si = vi[i]
    for (let k = i + 1; k < K; k++) {
      // (Lᴴ)_ik = conj(L_ki)
      const ar = Lr[k * K + i], ai = -Li[k * K + i]
      sr -= ar * Gr[k] - ai * Gi[k]
      si -= ar * Gi[k] + ai * Gr[k]
    }
    const d = Lr[i * K + i]
    Gr[i] = sr / d
    Gi[i] = si / d
  }
  return true
}

/**
 * WPE on bins [f0, f1) of `x` (one channel, one block): the STFT of those bins,
 * dereverberated, bin-major. `onBin(done)` reports progress.
 */
export function wpeBins(x, cfg, f0, f1, onBin) {
  const { re, im, frames } = stftBins(x, cfg, f0, f1)
  const work = wpeWork(cfg.taps, frames)
  for (let f = f0; f < f1; f++) {
    wpeBin(re, im, (f - f0) * frames, frames, cfg, work)
    onBin?.(f - f0 + 1)
  }
  return { re, im, frames }
}

/** WPE on a whole channel, on this thread (tests, and short regions). */
export function wpeChannel(x, cfg) {
  const F = rfftBinCount(cfg.size)
  const { re, im, frames } = wpeBins(x, cfg, 0, F)
  return istftBins(re, im, frames, x.length, cfg)
}
