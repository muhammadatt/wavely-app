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
 */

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

export class OnlineWpe {
  /**
   * @param {number} bins rfft bin count (size / 2 + 1)
   * @param {object} [opts] taps, delay, alpha, p0 — WPE_ONLINE by default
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
    // Past frames, ring of `hist` rows of F bins; row `cursor` is the frame
    // being processed, row (cursor − 1) is t − 1.
    this.hRe = new Float64Array(hist * bins)
    this.hIm = new Float64Array(hist * bins)
    this.cursor = 0
    // Per bin: G (K), P (K × K, row-major), all complex.
    this.gRe = new Float64Array(bins * K)
    this.gIm = new Float64Array(bins * K)
    this.pRe = new Float64Array(bins * K * K)
    this.pIm = new Float64Array(bins * K * K)
    // Scratch.
    this.wRe = new Float64Array(K)
    this.wIm = new Float64Array(K)
    this.pwRe = new Float64Array(K)
    this.pwIm = new Float64Array(K)
    this.update = false
    this.floor = 1e-20
    this.reset()
  }

  /** Forget the room (a new file). */
  reset() {
    const { F, K } = this
    this.hRe.fill(0)
    this.hIm.fill(0)
    this.cursor = 0
    this.gRe.fill(0)
    this.gIm.fill(0)
    this.pRe.fill(0)
    this.pIm.fill(0)
    for (let f = 0; f < F; f++) {
      const base = f * K * K
      for (let i = 0; i < K; i++) this.pRe[base + i * K + i] = this.p0
    }
  }

  /** Start bin f over: no filter, P = p0·I. */
  resetBin(f) {
    const { K } = this
    this.gRe.fill(0, f * K, f * K + K)
    this.gIm.fill(0, f * K, f * K + K)
    const base = f * K * K
    this.pRe.fill(0, base, base + K * K)
    this.pIm.fill(0, base, base + K * K)
    for (let i = 0; i < K; i++) this.pRe[base + i * K + i] = this.p0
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
    const { F, K, D, hist, hRe, hIm, gRe, gIm, pRe, pIm, wRe, wIm, pwRe, pwIm, alpha, update, floor } = this
    const inv = 1 / alpha

    for (let n = f0; n < f1; n++) {
      const f = order ? order[n] : n
      // Regressor: w_k = Y(t − D − k). Row `cursor` is t (written below).
      for (let k = 0; k < K; k++) {
        let row = this.cursor - D - k
        if (row < 0) row += hist
        wRe[k] = hRe[row * F + f]
        wIm[k] = hIm[row * F + f]
      }
      const yRe = re[f]
      const yIm = im[f]
      // Y(t) becomes the newest past frame (row `cursor`, which held t − hist
      // and is no longer read: the oldest tap is t − hist + 1). The prediction
      // is made from the reverberant past, as in batch WPE — never from Z.
      hRe[this.cursor * F + f] = yRe
      hIm[this.cursor * F + f] = yIm
      // z = y − Gᴴ w   (conj(g)·w)
      const g0 = f * K
      let zRe = yRe
      let zIm = yIm
      for (let k = 0; k < K; k++) {
        const gr = gRe[g0 + k]
        const gi = gIm[g0 + k]
        zRe -= gr * wRe[k] + gi * wIm[k]
        zIm -= gr * wIm[k] - gi * wRe[k]
      }
      re[f] = zRe
      im[f] = zIm
      if (!update) continue
      // A bin far under the frame's loudest is not learned from: it carries
      // nothing audible to predict, and skipping it halves the RLS work on
      // speech (echo clip 0.64 → 0.24 ms per quantum per channel at −50 dB,
      // tail and speech unchanged to 0.1 dB). Its filter still runs.
      if (yRe * yRe + yIm * yIm < this.quietLin * this.peak) continue

      // Pw and wᴴPw.
      const p0 = f * K * K
      let den = 0
      for (let i = 0; i < K; i++) {
        let sr = 0
        let si = 0
        const r0 = p0 + i * K
        for (let j = 0; j < K; j++) {
          const ar = pRe[r0 + j]
          const ai = pIm[r0 + j]
          sr += ar * wRe[j] - ai * wIm[j]
          si += ar * wIm[j] + ai * wRe[j]
        }
        pwRe[i] = sr
        pwIm[i] = si
        den += wRe[i] * sr + wIm[i] * si // Re(conj(w_i)·Pw_i)
      }
      const lam = Math.max(zRe * zRe + zIm * zIm, floor)
      den += alpha * lam
      const s = 1 / den
      // Forgetting, unless this bin's P has wound up.
      let diag = 0
      for (let i = 0; i < K; i++) diag += pRe[p0 + i * K + i]
      const scale = diag > P_MAX * K ? 1 : inv
      // P ← (P − k (Pw)ᴴ) / α, k = Pw·s;  G ← G + k conj(z).
      // ⚠ ONLY THE UPPER TRIANGLE IS COMPUTED, THE LOWER MIRRORED. The update
      // preserves Hermitian symmetry in exact arithmetic only: rounding leaves
      // an anti-Hermitian part that nothing deflates and the 1/α multiplies
      // every frame (×5.6 per 2 s at α 0.99). Computed in full, P lost its
      // positive definiteness ~35 s into a file and the filter blew up —
      // feedback and distortion growing without bound.
      let bad = false
      for (let i = 0; i < K; i++) {
        const kr = pwRe[i] * s
        const ki = pwIm[i] * s
        const r0 = p0 + i * K
        for (let j = i; j < K; j++) {
          // k_i · conj(Pw_j)
          const br = pwRe[j]
          const bi = -pwIm[j]
          const vr = (pRe[r0 + j] - (kr * br - ki * bi)) * scale
          const vi = j === i ? 0 : (pIm[r0 + j] - (kr * bi + ki * br)) * scale
          pRe[r0 + j] = vr
          pIm[r0 + j] = vi
          if (j !== i) {
            pRe[p0 + j * K + i] = vr
            pIm[p0 + j * K + i] = -vi
          } else if (!(vr > 0)) bad = true
        }
        gRe[g0 + i] += kr * zRe + ki * zIm
        gIm[g0 + i] += ki * zRe - kr * zIm
      }
      // A last line of defence: a bin whose P is no longer positive (or whose
      // filter has gone non-finite) starts that bin over rather than ring on.
      if (bad || !Number.isFinite(gRe[g0] + gIm[g0])) this.resetBin(f)
    }
  }

  /** Close the frame: it becomes t − 1. */
  endFrame() {
    this.cursor = (this.cursor + 1) % this.hist
  }
}
