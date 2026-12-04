/**
 * Least-squares AR interpolation of a short gap (Janssen–Veldhuis), with an
 * optional posterior draw (Godsill & Rayner's "sampling" interpolant).
 *
 * The missing samples are the ones that make the AR model's prediction error
 * smallest across the gap and P samples either side of it — the gap is solved
 * from BOTH sides at once, rather than crossfading a forward and a backward
 * prediction. A deterministic LS interpolant of a noise-like band is too
 * smooth: it decays toward zero in the middle of the gap, which on a
 * de-clicker's high band sounded like a tiny dropout at every repair (the
 * Python prototype's "dark holes"). Adding a draw from the posterior,
 * σ · L⁻ᵀ z with M = L Lᵀ, puts back noise with the context's own spectrum
 * and level.
 *
 * ⚠ THE NORMAL MATRIX IS BANDED TOEPLITZ, so the solve is O(n·P²), not O(n³).
 * With e = A·x the prediction error over the segment, the normal matrix of the
 * unknowns is M[j][l] = Σ_k c[k]·c[k + |j − l|] — the autocorrelation of the
 * prediction-error filter, zero beyond |j − l| > P. A 10 ms gap at 48 kHz
 * (n = 480, P = 24) is ~0.3 M operations, under a millisecond, which is what
 * makes running it inside an AudioWorklet's 128-sample quantum safe. The
 * Python prototype built the dense matrix; the two agree to ~1e-13 (tested).
 *
 * The right-hand side has the same shape: with the gap zeroed, eₖ is the
 * prediction error of the known samples alone, and rhs[j] = −Σ_k c[k]·eₖ[j + k].
 *
 * Pure functions on Float64Arrays; nothing here allocates per sample. The
 * caller owns a workspace sized for its largest gap (createArWorkspace).
 */

/**
 * Burg-method AR coefficients — the same recursion as the server's
 * wavely_ar_utils.burg_ar_coeffs. Returns a = [a1 … aP] such that the
 * prediction-error filter is c = [1, a1, …, aP]:  e[n] = x[n] + Σ a_k·x[n−k].
 *
 * `x` is read from `x[from .. from + n)`. `ef`, `eb`, `a`, `tmp` are scratch
 * Float64Arrays of length ≥ n, n, P, P; the result is written into `a`.
 */
export function burgCoeffs(x, from, n, order, a, ef, eb, tmp) {
  for (let i = 0; i < n; i++) {
    const v = x[from + i]
    ef[i] = v
    eb[i] = v
  }
  for (let k = 0; k < order; k++) a[k] = 0
  for (let m = 0; m < order; m++) {
    let num = 0
    let den = 0
    for (let i = m + 1; i < n; i++) {
      const f = ef[i]
      const b = eb[i - 1]
      num += f * b
      den += f * f + b * b
    }
    if (den < 1e-12) break
    const km = (-2 * num) / den
    for (let k = 0; k < m; k++) tmp[k] = a[k] + km * a[m - 1 - k]
    for (let k = 0; k < m; k++) a[k] = tmp[k]
    a[m] = km
    // Update the errors from the top down, so eb[i − 1] is still the old value.
    for (let i = n - 1; i >= m + 1; i--) {
      const f = ef[i]
      const b = eb[i - 1]
      ef[i] = f + km * b
      eb[i] = b + km * f
    }
  }
  return a
}

/** Scratch for gaps up to `maxGap` samples, contexts up to `maxCtx`, order `order`. */
export function createArWorkspace(maxGap, maxCtx, order) {
  const P = order
  return {
    P,
    maxGap,
    maxCtx,
    aL: new Float64Array(P),
    aR: new Float64Array(P),
    c: new Float64Array(P + 1),
    r: new Float64Array(P + 1),
    ef: new Float64Array(maxCtx),
    eb: new Float64Array(maxCtx),
    tmp: new Float64Array(P),
    seg: new Float64Array(maxGap + 2 * P),
    ek: new Float64Array(maxGap + P),
    rhs: new Float64Array(maxGap),
    // Banded Cholesky factor, row-major: L[j][j − k] at chol[j·(P+1) + k].
    chol: new Float64Array(maxGap * (P + 1)),
    out: new Float64Array(maxGap),
    z: new Float64Array(maxGap),
  }
}

/** Prediction-error variance of `x[from .. from+n)` under filter c, skipping the first P outputs. */
function residualVariance(x, from, n, c, P) {
  let s = 0
  let cnt = 0
  for (let i = P; i < n; i++) {
    let e = 0
    for (let k = 0; k <= P; k++) e += c[k] * x[from + i - k]
    s += e * e
    cnt++
  }
  return cnt > 0 ? s / cnt : 0
}

/**
 * Interpolate `n` missing samples of `x` starting at `gap` (an index into `x`).
 * `x` must hold `ctx` good samples before the gap and `ctx` after it.
 *
 * The AR model is the mean of a Burg fit to each side's context (the
 * prototype's choice: a click sits between two pieces of the same sound).
 * With `noise` (a function returning standard normal draws) the posterior draw
 * is added; without it the result is the plain least-squares interpolant.
 *
 * Writes the n samples into ws.out[0..n) and returns true, or false (ws.out
 * untouched) when the model is degenerate — silence on both sides.
 */
export function lsarInterpolate(x, gap, n, ctx, ws, noise = null) {
  const { P } = ws
  if (n < 1 || n > ws.maxGap || ctx > ws.maxCtx || ctx <= 2 * P) return false
  const { aL, aR, c, r, ef, eb, tmp, seg, ek, rhs, chol, out, z } = ws

  burgCoeffs(x, gap - ctx, ctx, P, aL, ef, eb, tmp)
  burgCoeffs(x, gap + n, ctx, P, aR, ef, eb, tmp)
  c[0] = 1
  for (let k = 0; k < P; k++) c[k + 1] = 0.5 * (aL[k] + aR[k])

  // Autocorrelation of c: the band of M (Toeplitz).
  for (let d = 0; d <= P; d++) {
    let s = 0
    for (let k = 0; k + d <= P; k++) s += c[k] * c[k + d]
    r[d] = s
  }
  if (!(r[0] > 0)) return false

  // Segment: P known samples, the gap (zeroed), P known samples.
  const N = n + 2 * P
  const s0 = gap - P
  for (let i = 0; i < N; i++) seg[i] = i >= P && i < P + n ? 0 : x[s0 + i]
  // eₖ[i] = Σ_k c[k]·seg[i + P − k], i = 0 .. n + P − 1
  for (let i = 0; i < n + P; i++) {
    let e = 0
    for (let k = 0; k <= P; k++) e += c[k] * seg[i + P - k]
    ek[i] = e
  }
  // rhs[j] = −Σ_k c[k]·eₖ[j + k]
  for (let j = 0; j < n; j++) {
    let s = 0
    for (let k = 0; k <= P; k++) s += c[k] * ek[j + k]
    rhs[j] = -s
  }

  // Banded Cholesky of M (bandwidth P). A tiny ridge, scaled to the diagonal,
  // as the prototype had: M is positive definite (c[0] = 1), but not by much
  // when the context is nearly a pure tone.
  const W = P + 1
  const ridge = 1e-9 * r[0]
  for (let j = 0; j < n; j++) {
    const kMax = Math.min(P, j)
    for (let k = kMax; k >= 0; k--) {
      // L[j][j−k]
      const col = j - k
      let s = k === 0 ? r[0] + ridge : r[k]
      // Σ_m L[j][m]·L[col][m] over m in the overlap of both bands, m < col.
      const mFrom = Math.max(j - P, col - P, 0)
      for (let m = mFrom; m < col; m++) {
        s -= chol[j * W + (j - m)] * chol[col * W + (col - m)]
      }
      if (k === 0) {
        if (!(s > 0)) return false
        chol[j * W] = Math.sqrt(s)
      } else {
        chol[j * W + k] = s / chol[col * W]
      }
    }
  }

  // Forward: L y = rhs
  for (let j = 0; j < n; j++) {
    let s = rhs[j]
    const mFrom = Math.max(0, j - P)
    for (let m = mFrom; m < j; m++) s -= chol[j * W + (j - m)] * out[m]
    out[j] = s / chol[j * W]
  }
  // Backward: Lᵀ x = y  (plus σ·z for the posterior draw — Lᵀ is linear, so
  // the two solves share one pass).
  //
  // The draw's level RAMPS from the left context's to the right's across the
  // gap. One σ from both sides' mean put a loud side's level all the way across:
  // a click just before a phrase was refilled at the phrase's level, 6 dB over
  // the quiet it replaced.
  if (noise) {
    const sL = Math.sqrt(Math.max(0, residualVariance(x, gap - ctx, ctx, c, P)))
    const sR = Math.sqrt(Math.max(0, residualVariance(x, gap + n, ctx, c, P)))
    for (let j = 0; j < n; j++) z[j] = (sL + ((sR - sL) * (j + 0.5)) / n) * noise()
  }
  for (let j = n - 1; j >= 0; j--) {
    let s = out[j] + (noise ? z[j] : 0)
    const mTo = Math.min(n - 1, j + P)
    for (let m = j + 1; m <= mTo; m++) s -= chol[m * W + (m - j)] * out[m]
    out[j] = s / chol[j * W]
  }
  return true
}

/**
 * A seeded standard-normal source (mulberry32 + Box–Muller). The de-clicker
 * seeds one per repair FROM THE AUDIO (the float bits of the samples before
 * the gap), so the same input gives the same fill whatever sample the kernel
 * started on — a preview and an apply of the same click draw the same noise.
 */
export function seededNormal(seed) {
  let s = seed >>> 0
  let spare = null
  function uniform() {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 4294967296
  }
  return function normal() {
    if (spare !== null) {
      const v = spare
      spare = null
      return v
    }
    const u1 = uniform()
    const u2 = uniform()
    const m = Math.sqrt(-2 * Math.log(u1))
    spare = m * Math.sin(2 * Math.PI * u2)
    return m * Math.cos(2 * Math.PI * u2)
  }
}

/**
 * The same generator as `seededNormal`, as a reusable object: `reseed(seed)`
 * then `next()`. For the worklet, which must not allocate per repair (a
 * closure per click was a garbage-collection pause waiting to land on a
 * quantum). `seededNormal(s)` and `new NormalSource().reseed(s)` draw the
 * same sequence.
 */
export class NormalSource {
  constructor() {
    this.s = 0
    this.spare = 0
    this.hasSpare = false
    this.next = this.next.bind(this)
  }

  reseed(seed) {
    this.s = seed >>> 0
    this.hasSpare = false
    return this
  }

  _uniform() {
    this.s = (this.s + 0x6d2b79f5) >>> 0
    let t = this.s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 4294967296
  }

  next() {
    if (this.hasSpare) {
      this.hasSpare = false
      return this.spare
    }
    const u1 = this._uniform()
    const u2 = this._uniform()
    const m = Math.sqrt(-2 * Math.log(u1))
    this.spare = m * Math.sin(2 * Math.PI * u2)
    this.hasSpare = true
    return m * Math.cos(2 * Math.PI * u2)
  }
}

const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)

/** FNV-1a over the float32 bits of x[from .. from + n). */
export function hashSamples(x, from, n) {
  let h = 0x811c9dc5
  for (let i = 0; i < n; i++) {
    f32[0] = x[from + i]
    h = Math.imul(h ^ u32[0], 0x01000193) >>> 0
  }
  return h >>> 0
}
