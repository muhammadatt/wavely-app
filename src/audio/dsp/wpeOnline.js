/**
 * Online (recursive) WPE dereverberation — one channel, one STFT frame at a
 * time, so it runs live in an AudioWorklet and in the Plugin Chain.
 *
 * WHAT IT DOES. The same model as the batch port (dsp/wpe.js): in bin f the
 * late reverb at frame t is predicted from that bin's own past frames,
 * w = [Y(t − delay), …, Y(t − delay − taps + 1)], and subtracted with phase:
 *
 *   Z(t) = Y(t) − Gᴴ w
 *
 * Batch WPE solves G once from the statistics of the WHOLE selection. Here G is
 * a recursive least-squares estimate (Yoshioka & Nakatani 2013, "Dereverberation
 * for reverberation-robust microphone arrays", and nara_wpe's OnlineWPE), with
 * the batch method's weight — the inverse of the clean power, estimated as the
 * a priori |Z(t)|² — and a forgetting factor α, so the room is "remembered" over
 * about 1 / (1 − α) frames (α 0.99 at a 512 hop: ~1.2 s):
 *
 *   λ   = max(|Z|², floor)
 *   k   = P w / (α λ + wᴴ P w)
 *   P  ← (P − k (P w)ᴴ) / α          (P is Hermitian, so wᴴP = (Pw)ᴴ)
 *   G  ← G + k conj(Z)
 *
 * WHY ONLINE. Measured on the owner's 9.6 s echo clip (dB re the word, 150 ms
 * after word ends; input −14.5): batch LIGHT / MEDIUM / STRONG −14.9 / −15.6 /
 * −16.0, online at the MEDIUM configuration −16.2, the speech level −0.3 dB in
 * both. Online at STRONG's configuration (40 taps, 256 hop) was WORSE (−15.6),
 * strong in the first half and drifting later — so the MEDIUM configuration
 * is the one that ships, and it costs about a sixth of STRONG.
 *
 * SCALE-FREE. Both the weight (1/λ) and the regressor (w) scale with the input,
 * so P, k and G do not: a −40 dBFS recording converges exactly as a −10 dBFS
 * one does, and `p0` needs no calibration.
 *
 * TWO GUARDS, neither in the papers (both in the tests):
 *  - a frame whose loudest bin is below SILENT_POWER is not learned from
 *    (digital silence: a stopped transport feeds the worklet zeros, and the
 *    weight's floor would make it a heavily weighted "observation" of nothing);
 *  - the forgetting division is skipped in a bin whose P has grown past
 *    P_MAX. With α < 1, P grows by 1/α every frame the regressor carries no
 *    information — classic RLS wind-up — and an enormous P turns the next real
 *    frame into a violent jump of G.
 *
 * SPEED (December 2026). The update is K² complex multiply-adds per bin per
 * frame and was 77 % of the Dereverb kernel's time. Two things, neither of
 * which changes a bit of the output (test/dsp/wpe.test.js compares all three
 * against a copy of the first loop):
 *  - P is stored as its UPPER TRIANGLE only, packed, and every complex value
 *    is interleaved [re, im], a bin's state contiguous — 1.33× in JS;
 *  - where WebAssembly SIMD is available the update runs there (wpeUpdate.wat,
 *    a complex number per 128-bit lane pair) — 2.1× in all. The JS loop below
 *    is the reference and the fallback; `opts.wasm: false` forces it.
 */

import { WPE_UPDATE_WASM } from './wpeUpdateWasm.js'

/** Shipping configuration: 2048 / 512 STFT, 15 taps (≈ 174 ms), delay 2. */
export const WPE_ONLINE = Object.freeze({
  size: 2048,
  shift: 512,
  taps: 15,
  delay: 2,
  alpha: 0.99,
  p0: 0.01,
  // Bins this far under the frame's loudest skip the update (null = none).
  quietDb: -50,
})

/** A frame quieter than this (|X|² of the loudest bin) is not learned from. */
export const SILENT_POWER = 1e-14
/** Per-bin cap on P's diagonal before the forgetting division is suspended. */
export const P_MAX = 1e4

/**
 * The assembled update, compiled once per global scope (a worklet, a worker
 * and the page each have their own). Null where WebAssembly or its SIMD is
 * missing (Safari before 16.4): the JS loop runs instead, same output.
 */
let wasmModule
function updateModule() {
  if (wasmModule !== undefined) return wasmModule
  wasmModule = null
  try {
    if (typeof WebAssembly === 'object' && WebAssembly.validate(WPE_UPDATE_WASM)) {
      wasmModule = new WebAssembly.Module(WPE_UPDATE_WASM)
    }
  } catch {
    wasmModule = null
  }
  return wasmModule
}

/** True when filters built in this scope run their update in WebAssembly. */
export function wpeUsesWasm() {
  return updateModule() !== null
}

export class OnlineWpe {
  /**
   * @param {number} bins rfft bin count (size / 2 + 1)
   * @param {object} [opts] taps, delay, alpha, p0 — WPE_ONLINE by default;
   *   wasm: false keeps the update in JS
   */
  constructor(bins, opts = {}) {
    const { taps, delay, alpha, p0, quietDb } = { ...WPE_ONLINE, ...opts }
    this.quietLin = quietDb == null ? 0 : 10 ** (quietDb / 10)
    this.peak = 0
    this.F = bins
    this.K = taps
    this.D = delay
    this.alpha = alpha
    this.p0 = p0
    if (!(delay >= 1)) throw new Error('delay must be at least one frame')
    const K = taps
    const hist = taps + delay
    this.hist = hist
    /** Complex values in a bin's packed upper triangle of P. */
    this.T = (K * (K + 1)) / 2
    const T = this.T
    // Past frames, per bin a ring of `hist` complex values: slot `cursor` is
    // the frame being processed, slot (cursor − 1) is t − 1.
    this.h = new Float64Array(bins * hist * 2)
    this.cursor = 0
    // Per bin: G (K) and P's upper triangle (T, row by row: row i holds
    // columns i … K − 1), complex, [re, im]. The lower triangle is the
    // conjugate and is never stored, so P is Hermitian by construction.
    const doubles = K * 2 * 3 + bins * K * 2 + bins * T * 2
    const mod = opts.wasm === false ? null : updateModule()
    let buffer
    let at = 0
    this.wasmUpdate = null
    if (mod) {
      // A refused memory or a failed instantiation falls back to the JS loop.
      try {
        const mem = new WebAssembly.Memory({ initial: Math.ceil((16 + doubles * 8) / 65536) })
        this.wasmUpdate = new WebAssembly.Instance(mod, { env: { mem } }).exports.update
        buffer = mem.buffer
        at = 16
      } catch {
        this.wasmUpdate = null
        buffer = undefined
      }
    }
    if (!buffer) buffer = new ArrayBuffer(doubles * 8)
    const take = (n) => {
      const a = new Float64Array(buffer, at, n)
      at += n * 8
      return a
    }
    // Scratch: the regressor, the regressor turned ([−im, re], for the SIMD
    // loop) and P·w.
    this.w = take(K * 2)
    this.ws = take(K * 2)
    this.pw = take(K * 2)
    this.g = take(bins * K * 2)
    this.p = take(bins * T * 2)
    this.update = false
    this.floor = 1e-20
    this.reset()
  }

  /** Forget the room (a new file). */
  reset() {
    this.h.fill(0)
    this.cursor = 0
    this.g.fill(0)
    this.p.fill(0)
    for (let f = 0; f < this.F; f++) this._identity(f)
  }

  /** P = p0·I in bin f (its triangle already zeroed). */
  _identity(f) {
    const { K, T, p } = this
    let o = f * T * 2
    for (let i = 0; i < K; i++) {
      p[o] = this.p0
      o += (K - i) * 2
    }
  }

  /** Start bin f over: no filter, P = p0·I. */
  resetBin(f) {
    const { K, T } = this
    this.g.fill(0, f * K * 2, (f + 1) * K * 2)
    this.p.fill(0, f * T * 2, (f + 1) * T * 2)
    this._identity(f)
  }

  /**
   * One frame, in place: re / im hold Y(t) on entry and Z(t) on exit.
   * `learn` false runs the current filter without updating it.
   */
  process(re, im, learn = true) {
    this.beginFrame(re, im, learn)
    this.processBins(re, im, 0, this.F)
    this.endFrame()
  }

  /**
   * The same frame in pieces — beginFrame (the whole spectrum, before any bin
   * is touched), processBins over consecutive ranges, endFrame — so a worklet
   * can spread a frame over several render quanta. Bins are independent, so
   * the result does not depend on the ranges.
   */
  beginFrame(re, im, learn = true) {
    let peak = 0
    for (let f = 0; f < this.F; f++) {
      const p = re[f] * re[f] + im[f] * im[f]
      if (p > peak) peak = p
    }
    this.update = learn && peak >= SILENT_POWER
    this.floor = 1e-10 * peak + 1e-20
    this.peak = peak
  }

  /** Bins [f0, f1) of the frame begun last. */
  processBins(re, im, f0, f1, order = null) {
    const { K, D, hist, h, g, w, ws, alpha, update, floor, T, wasmUpdate } = this
    const inv = 1 / alpha
    const cursor = this.cursor
    const K2 = K * 2
    const quiet = this.quietLin * this.peak
    const pMax = P_MAX * K
    const gPtr = g.byteOffset
    const pPtr = this.p.byteOffset
    const wPtr = w.byteOffset
    const wsPtr = ws.byteOffset
    const pwPtr = this.pw.byteOffset

    for (let n = f0; n < f1; n++) {
      const f = order ? order[n] : n
      // Regressor: w_k = Y(t − D − k). Slot `cursor` is t (written below).
      const hb = f * hist * 2
      let row = cursor - D
      if (row < 0) row += hist
      for (let k = 0; k < K2; k += 2) {
        const o = hb + row * 2
        w[k] = h[o]
        w[k + 1] = h[o + 1]
        row = row === 0 ? hist - 1 : row - 1
      }
      const yRe = re[f]
      const yIm = im[f]
      // Y(t) becomes the newest past frame (slot `cursor`, which held t − hist
      // and is no longer read: the oldest tap is t − hist + 1). The prediction
      // is made from the reverberant past, as in batch WPE — never from Z.
      h[hb + cursor * 2] = yRe
      h[hb + cursor * 2 + 1] = yIm
      // z = y − Gᴴ w   (conj(g)·w)
      const g0 = f * K2
      let zRe = yRe
      let zIm = yIm
      for (let k = 0; k < K2; k += 2) {
        const gr = g[g0 + k]
        const gi = g[g0 + k + 1]
        const wr = w[k]
        const wi = w[k + 1]
        zRe -= gr * wr + gi * wi
        zIm -= gr * wi - gi * wr
      }
      re[f] = zRe
      im[f] = zIm
      if (!update) continue
      // A bin far under the frame's loudest is not learned from: it carries
      // nothing audible to predict, and skipping it halves the RLS work on
      // speech (echo clip 0.64 → 0.24 ms per quantum per channel at −50 dB,
      // tail and speech unchanged to 0.1 dB). Its filter still runs.
      if (yRe * yRe + yIm * yIm < quiet) continue

      let bad
      if (wasmUpdate) {
        for (let k = 0; k < K2; k += 2) {
          ws[k] = -w[k + 1]
          ws[k + 1] = w[k]
        }
        bad = wasmUpdate(K, wPtr, wsPtr, pwPtr, pPtr + f * T * 16, gPtr + g0 * 8, zRe, zIm, alpha, floor, pMax, inv) !== 0
      } else {
        bad = this.updateBin(f * T * 2, g0, zRe, zIm, alpha, floor, pMax, inv)
      }
      // A last line of defence: a bin whose P is no longer positive (or whose
      // filter has gone non-finite) starts that bin over rather than ring on.
      if (bad || !Number.isFinite(g[g0] + g[g0 + 1])) this.resetBin(f)
    }
  }

  /**
   * The RLS update of one bin, from the regressor in `w`: P at `p0`, G at `g0`.
   * ⚠ wpeUpdate.wat IS THIS LOOP, operation for operation — change one, change
   * the other (the test compares their output exactly).
   *
   *   k = P w / (α λ + wᴴ P w);  P ← (P − k (Pw)ᴴ) / α;  G ← G + k conj(z)
   *
   * ⚠ ONLY THE UPPER TRIANGLE EXISTS. The update preserves Hermitian symmetry
   * in exact arithmetic only: rounding leaves an anti-Hermitian part that
   * nothing deflates and the 1/α multiplies every frame (×5.6 per 2 s at
   * α 0.99). Computed in full, P lost its positive definiteness ~35 s into a
   * file and the filter blew up — feedback and distortion growing without
   * bound. The lower triangle is read as the conjugate of the upper.
   */
  updateBin(p0, g0, zRe, zIm, alpha, floor, pMax, inv) {
    const { K, p, g, w, pw } = this
    const K2 = K * 2
    // Pw: each stored element P_ij (j > i) serves row i and, conjugated, row j.
    for (let i = 0; i < K2; i++) pw[i] = 0
    let o = p0
    let diag = 0
    for (let i = 0; i < K2; i += 2) {
      const wir = w[i]
      const wii = w[i + 1]
      const d = p[o]
      diag += d
      let sr = pw[i] + d * wir
      let si = pw[i + 1] + d * wii
      o += 2
      for (let j = i + 2; j < K2; j += 2) {
        const ar = p[o]
        const ai = p[o + 1]
        const wjr = w[j]
        const wji = w[j + 1]
        sr += ar * wjr - ai * wji
        si += ar * wji + ai * wjr
        pw[j] += ar * wir + ai * wii
        pw[j + 1] += ar * wii - ai * wir
        o += 2
      }
      pw[i] = sr
      pw[i + 1] = si
    }
    // wᴴPw (real), then the gain's denominator.
    let den = 0
    for (let i = 0; i < K2; i += 2) den += w[i] * pw[i] + w[i + 1] * pw[i + 1]
    const lam = Math.max(zRe * zRe + zIm * zIm, floor)
    den += alpha * lam
    const s = 1 / den
    // Forgetting, unless this bin's P has wound up.
    const scale = diag > pMax ? 1 : inv
    let bad = false
    o = p0
    for (let i = 0; i < K2; i += 2) {
      const kr = pw[i] * s
      const ki = pw[i + 1] * s
      const vd = (p[o] - (kr * pw[i] + ki * pw[i + 1])) * scale
      p[o] = vd
      p[o + 1] = 0
      if (!(vd > 0)) bad = true
      o += 2
      for (let j = i + 2; j < K2; j += 2) {
        // k_i · conj(Pw_j)
        const br = pw[j]
        const bi = pw[j + 1]
        p[o] = (p[o] - (kr * br + ki * bi)) * scale
        p[o + 1] = (p[o + 1] - (ki * br - kr * bi)) * scale
        o += 2
      }
      g[g0 + i] += kr * zRe + ki * zIm
      g[g0 + i + 1] += ki * zRe - kr * zIm
    }
    return bad
  }

  /** Close the frame: it becomes t − 1. */
  endFrame() {
    this.cursor = (this.cursor + 1) % this.hist
  }
}
