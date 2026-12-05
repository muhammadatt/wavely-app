/**
 * Run with:  npm test
 *
 * Mouth De-Click: the banded least-squares AR interpolator and the worklet
 * kernel (detection on the high band's neighbourhood, zero-phase split,
 * correction-only output). Deterministic synthetic voice: a vowel whose
 * harmonics reach the top band — so its glottal pulses put a spike there every
 * period, which is exactly what the detector must leave alone — with damped
 * high-frequency rings dropped into it as clicks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  burgCoeffs, createArWorkspace, lsarInterpolate, seededNormal, hashSamples,
} from '../../src/audio/dsp/arInterpolate.js'
import { MouthClickKernel, processMouthClickBuffer } from '../../src/audio/mouthClickProcessor.js'
import {
  MOUTH_CLICK_DEFAULTS, toKernelParams, thresholdDb, mouthClickLatencySamples, CLICK_LENGTHS,
  depthOfFrequency, frequencyOfDepth, FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ,
} from '../../src/audio/mouthClickParams.js'
import { highpass, lowpass } from '../../src/audio/dsp/biquad.js'

const SR = 48000

function lcg(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return (s / 4294967296) * 2 - 1
  }
}

function filter(c, x) {
  let z1 = 0
  let z2 = 0
  const y = new Float64Array(x.length)
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + z1
    z1 = c.b1 * x[i] - c.a1 * v + z2
    z2 = c.b2 * x[i] - c.a2 * v
    y[i] = v
  }
  return y
}

/**
 * A vowel: harmonics of a gliding F0 up to 9 kHz at 1/k^tilt, breath noise at
 * `noise`, faded in and out over 20 ms (a waveform cut off dead IS a click).
 * The default is a realistic voice; `HARSH` is a sawtooth with almost no
 * noise, whose top band is one spike per period and nothing between.
 */
function vowel(seconds, { f0 = 130, amp = 0.1, seed = 7, tilt = 1.5, noise = 3e-3 } = {}) {
  const n = Math.round(seconds * SR)
  const x = new Float32Array(n)
  const r = lcg(seed)
  const fade = 0.02 * SR
  let ph = 0
  for (let i = 0; i < n; i++) {
    const f = f0 * (1 + 0.04 * Math.sin((2 * Math.PI * i) / SR / 0.7))
    ph += (2 * Math.PI * f) / SR
    let v = 0
    for (let k = 1; k * f < 9000; k++) v += Math.sin(k * ph) / Math.pow(k, tilt)
    const g = Math.min(1, i / fade, (n - 1 - i) / fade)
    x[i] = g * (amp * v + noise * r())
  }
  return x
}

const HARSH = { tilt: 1, noise: 3e-4 }

/** A mouth click: a damped ring at `hz`, `tauMs` decay. */
function addClick(x, at, { hz = 6000, tauMs = 0.6, amp = 0.08 } = {}) {
  const tau = (tauMs / 1000) * SR
  for (let i = 0; i < 8 * tau && at + i < x.length; i++) {
    x[at + i] += amp * Math.exp(-i / tau) * Math.sin((2 * Math.PI * hz * i) / SR + 0.4)
  }
}

function rms(x, a = 0, b = x.length) {
  let s = 0
  for (let i = a; i < b; i++) s += x[i] * x[i]
  return Math.sqrt(s / Math.max(1, b - a))
}

const db = v => 20 * Math.log10(Math.max(v, 1e-12))

/** Run and undo the latency: out[i] lines up with x[i]. */
function run(channels, params = {}, opts = {}) {
  const { channelData, latencySamples, kernel } = processMouthClickBuffer(
    channels.map(c => {
      const p = new Float32Array(c.length + mouthClickLatencySamples(SR))
      p.set(c)
      return p
    }),
    SR, toKernelParams({ ...MOUTH_CLICK_DEFAULTS, ...params }), opts,
  )
  return { out: channelData.map(c => c.subarray(latencySamples, latencySamples + channels[0].length)), kernel }
}

// ── the interpolator ────────────────────────────────────────────────────────

/** Dense reference: the normal equations of the LS interpolant, solved by Gauss. */
function denseLsar(x, gap, n, c, P) {
  const N = n + 2 * P
  const seg = Array.from({ length: N }, (_, i) => x[gap - P + i])
  const rows = N - P
  const A = Array.from({ length: rows }, (_, i) => {
    const r = new Float64Array(N)
    for (let k = 0; k <= P; k++) r[i + P - k] = c[k]
    return r
  })
  const M = Array.from({ length: n }, () => new Float64Array(n + 1))
  for (let j = 0; j < n; j++) {
    for (let l = 0; l < n; l++) {
      let s = 0
      for (let i = 0; i < rows; i++) s += A[i][P + j] * A[i][P + l]
      M[j][l] = s
    }
    let b = 0
    for (let i = 0; i < rows; i++) {
      let known = 0
      for (let m = 0; m < N; m++) if (m < P || m >= P + n) known += A[i][m] * seg[m]
      b -= A[i][P + j] * known
    }
    M[j][n] = b
  }
  for (let col = 0; col < n; col++) {
    let piv = col
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r
    ;[M[col], M[piv]] = [M[piv], M[col]]
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const f = M[r][col] / M[col][col]
      for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k]
    }
  }
  return M.map((row, j) => row[n] / row[j])
}

test('the banded solve is the least-squares interpolant (dense reference)', () => {
  const r = lcg(3)
  const x = new Float64Array(1600)
  let y1 = 0
  let y2 = 0
  for (let i = 0; i < x.length; i++) {
    const v = r() + 1.5 * y1 - 0.75 * y2
    y2 = y1
    y1 = v
    x[i] = v + 0.4 * Math.sin(i * 0.21)
  }
  const P = 12
  const ctx = 300
  const gap = 700
  const n = 60
  const ws = createArWorkspace(100, ctx, P)
  assert.ok(lsarInterpolate(x, gap, n, ctx, ws, null))
  // The model the kernel fits: the mean of a Burg fit to each side.
  const s = (k) => new Float64Array(k)
  const aL = burgCoeffs(x, gap - ctx, ctx, P, s(P), s(ctx), s(ctx), s(P))
  const aR = burgCoeffs(x, gap + n, ctx, P, s(P), s(ctx), s(ctx), s(P))
  const c = [1, ...Array.from(aL, (v, k) => 0.5 * (v + aR[k]))]
  const ref = denseLsar(x, gap, n, c, P)
  const scale = Math.max(...ref.map(Math.abs))
  for (let j = 0; j < n; j++) assert.ok(Math.abs(ws.out[j] - ref[j]) < 1e-6 * scale, `sample ${j}`)
})

test('Burg recovers an AR(2) process', () => {
  const r = lcg(11)
  const x = new Float64Array(20000)
  let y1 = 0
  let y2 = 0
  for (let i = 0; i < x.length; i++) {
    const v = r() + 1.2 * y1 - 0.5 * y2
    y2 = y1
    y1 = v
    x[i] = v
  }
  const s = (k) => new Float64Array(k)
  const a = burgCoeffs(x, 0, x.length, 2, s(2), s(x.length), s(x.length), s(2))
  // e[n] = x[n] + a1 x[n−1] + a2 x[n−2], so a ≈ [−1.2, 0.5].
  assert.ok(Math.abs(a[0] + 1.2) < 0.03, `a1 ${a[0]}`)
  assert.ok(Math.abs(a[1] - 0.5) < 0.03, `a2 ${a[1]}`)
})

test('the posterior draw puts back the context\'s level; the plain interpolant does not', () => {
  // A noise-like band: the deterministic interpolant decays toward 0 in the
  // middle of a long gap (the prototype's "dark holes"), the draw does not.
  const r = lcg(5)
  const hp = highpass(SR, 3000)
  const x = filter(hp, Float64Array.from({ length: 4000 }, () => r()))
  const gap = 2000
  const n = 300
  const ctx = 576
  const ws = createArWorkspace(400, ctx, 24)
  lsarInterpolate(x, gap, n, ctx, ws, null)
  const plain = rms(ws.out, 100, 200)
  lsarInterpolate(x, gap, n, ctx, ws, seededNormal(1))
  const drawn = rms(ws.out, 100, 200)
  const truth = rms(x, gap + 100, gap + 200)
  assert.ok(plain < 0.5 * truth, `plain ${plain} vs ${truth}`)
  assert.ok(drawn > 0.6 * truth && drawn < 1.6 * truth, `drawn ${drawn} vs ${truth}`)
})

test('the noise source is seeded: same seed, same draws', () => {
  const a = seededNormal(42)
  const b = seededNormal(42)
  for (let i = 0; i < 10; i++) assert.equal(a(), b())
  const x = Float32Array.from([0.1, -0.2, 0.3])
  assert.equal(hashSamples(x, 0, 3), hashSamples(Float32Array.from(x), 0, 3))
  assert.notEqual(hashSamples(x, 0, 3), hashSamples(Float32Array.from([0.1, -0.2, 0.30001]), 0, 3))
})

// ── the kernel ──────────────────────────────────────────────────────────────

test('params: Sensitivity 50 is the prototype\'s 12 dB; Frequency clamps', () => {
  assert.equal(thresholdDb(50), 12)
  assert.equal(thresholdDb(0), 24)
  assert.equal(thresholdDb(100), 6)
  assert.ok(thresholdDb(30) > thresholdDb(70))
  assert.equal(toKernelParams({ frequency: 50 }).splitHz, 1000)
  assert.equal(toKernelParams({ frequency: 99999 }).splitHz, 6000)
  assert.equal(toKernelParams({ frequency: 'x' }).splitHz, MOUTH_CLICK_DEFAULTS.frequency)
  assert.equal(MOUTH_CLICK_DEFAULTS.length, 'short')
  assert.equal(toKernelParams({}).spanForwardMs, CLICK_LENGTHS.short)
  assert.equal(toKernelParams({ length: 'long' }).spanForwardMs, CLICK_LENGTHS.long)
  assert.equal(toKernelParams({ length: 'nope' }).spanForwardMs, CLICK_LENGTHS.short)
})

test('a clean vowel passes bit for bit: its glottal pulses are not clicks', () => {
  // HARSH is the case the percentile alone failed (every period a "click" at
  // every Sensitivity): the periodicity veto is what passes it.
  for (const v of [{}, HARSH, { ...HARSH, f0: 95 }, { f0: 240 }]) {
    const x = vowel(2, v)
    for (const sensitivity of [50, 100]) {
      const { out, kernel } = run([x], { sensitivity })
      assert.equal(kernel.clicks, 0, `${JSON.stringify(v)} at sensitivity ${sensitivity}`)
      for (let i = 0; i < x.length; i++) if (out[0][i] !== x[i]) assert.fail(`sample ${i} changed`)
    }
  }
})

test('the periodicity veto: a train of identical spikes is voice, not clicks', () => {
  const x = vowel(1.5)
  for (let a = 4000; a < x.length - 4000; a += 384) addClick(x, a) // 125 Hz
  assert.equal(run([x]).kernel.clicks, 0)
  // …but tune it out and every one is caught.
  const k = processMouthClickBuffer([x], SR, toKernelParams({}), { tuning: { periodMaxMs: 0 } }).kernel
  assert.ok(k.clicks > 100, `${k.clicks}`)
})

test('clicks inside a vowel are found and removed; the vowel under them is not touched', () => {
  const clean = vowel(2)
  const x = Float32Array.from(clean)
  const at = [12000, 30500, 51000, 70000, 83000]
  for (const a of at) addClick(x, a)
  const { out, kernel } = run([x])
  assert.equal(kernel.clicks, at.length)
  assert.equal(kernel.late, 0)
  const hp = highpass(SR, 4000)
  const lp = lowpass(SR, 500) // over an octave below the default split (1.5 kHz)
  const hfIn = filter(hp, x)
  const hfOut = filter(hp, out[0])
  const hfClean = filter(hp, clean)
  const loOut = filter(lp, out[0])
  const loIn = filter(lp, x)
  for (const a of at) {
    const w = [a - 50, a + 400]
    const clickBefore = rms(hfIn.map((v, i) => v - hfClean[i]), ...w)
    const clickAfter = rms(hfOut.map((v, i) => v - hfClean[i]), ...w)
    // 10 dB, not more: this measures the output against the CLEAN vowel, so it
    // also counts how far the fill differs from the vowel it replaced — which
    // grows with the span, and the spans now (rightly) take in the whole onset.
    assert.ok(db(clickAfter) < db(clickBefore) - 10, `click at ${a}: ${db(clickBefore).toFixed(1)} → ${db(clickAfter).toFixed(1)} dB`)
    // Well below the split the repair changes nothing audible.
    const loErr = rms(loOut.map((v, i) => v - loIn[i]), ...w)
    assert.ok(db(loErr) < db(rms(loIn, ...w)) - 40, `low band at ${a}: ${db(loErr).toFixed(1)} dB`)
  }
  // Away from the clicks the output is the input, bit for bit.
  const near = i => at.some(a => i > a - 0.004 * SR && i < a + 0.014 * SR)
  for (let i = 0; i < x.length; i++) if (!near(i) && out[0][i] !== x[i]) assert.fail(`sample ${i} changed`)
})

test('a click in two bursts is repaired from its first burst', () => {
  // The first build measured the span's edges against the rms just before the
  // PEAK; a softer first burst sat in that window, raised the level, and the
  // onset search stopped at once — leaving the first burst in. It also stopped
  // at the click's first zero crossing.
  const clean = vowel(1, { amp: 0.02 })
  const x = Float32Array.from(clean)
  const at = [12000, 30000]
  for (const a of at) {
    addClick(x, a, { amp: 0.03 })
    addClick(x, a + 120, { amp: 0.08 })
  }
  const { out } = run([x])
  const hp = highpass(SR, 4000)
  const hfIn = filter(hp, x)
  const hfOut = filter(hp, out[0])
  const hfClean = filter(hp, clean)
  for (const a of at) {
    const w = [a - 20, a + 110] // the first burst only
    const before = rms(hfIn.map((v, i) => v - hfClean[i]), ...w)
    const after = rms(hfOut.map((v, i) => v - hfClean[i]), ...w)
    // The first build took 0.0 dB off it; this one 8–9 (the rest is the fill
    // differing from the clean vowel, as above).
    assert.ok(db(after) < db(before) - 6, `first burst at ${a}: ${db(before).toFixed(1)} → ${db(after).toFixed(1)} dB`)
  }
})

test('a repair only removes: the top band never comes out louder than it went in', () => {
  // A long smack with a hiss 10 ms after it, on a quiet floor. Without the cap
  // the fill came out 9.7 dB over the input in the worst 2 ms; the first build's
  // posterior draw over long gaps climbed to −40 dB where a click's tail was −60.
  const n = SR
  const r = lcg(5)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = 1e-4 * r()
  const at = [8000, 20000, 33000]
  for (const a of at) {
    addClick(x, a, { amp: 0.05, tauMs: 2.5, hz: 5000 })
    for (let i = a + 500; i < a + 1900; i++) x[i] += 0.01 * r()
  }
  const { out, kernel } = run([x], { sensitivity: 80 })
  assert.equal(kernel.clicks, at.length)
  const hp = highpass(SR, 3000)
  const hin = filter(hp, x)
  const hout = filter(hp, out[0])
  const B = 96 // 2 ms
  for (let a = 0; a + B <= n; a += B) {
    const gain = db(rms(hout, a, a + B)) - db(rms(hin, a, a + B))
    assert.ok(gain < 0.5, `block at ${a}: +${gain.toFixed(2)} dB`)
  }
})

test('LENGTH: LONG takes a smack\'s tail that SHORT leaves; the time before each click is never touched', () => {
  // Long, slowly decaying smacks with no quiet after them for 15 ms (a wet lip
  // tail over breath): SHORT stops 8 ms past the peak, LONG runs on to 16.
  const n = SR
  const r = lcg(11)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = 1e-4 * r()
  const at = [8000, 22000, 36000]
  for (const a of at) addClick(x, a, { amp: 0.05, tauMs: 5, hz: 5000 })
  const hp = highpass(SR, 3000)
  const hin = filter(hp, x)
  const tail = a => [a + Math.round(0.009 * SR), a + Math.round(0.015 * SR)] // 9–15 ms after the click
  const res = {}
  for (const length of ['short', 'long']) {
    const { out, kernel } = run([x], { sensitivity: 80, length })
    assert.equal(kernel.clicks, at.length, length)
    assert.equal(kernel.late, 0, length)
    const hout = filter(hp, out[0])
    res[length] = at.map(a => db(rms(hout, ...tail(a))) - db(rms(hin, ...tail(a))))
    for (const a of at) {
      const pre = Math.round(0.006 * SR) // well before the span's search could reach
      for (let i = a - 2 * pre; i < a - pre; i++) assert.equal(out[0][i], x[i], `${length} @${a}`)
    }
  }
  for (let k = 0; k < at.length; k++) {
    assert.ok(res.short[k] > -3, `SHORT reached the tail of click ${k}: ${res.short[k].toFixed(1)} dB`)
    assert.ok(res.long[k] < -10, `LONG left the tail of click ${k}: ${res.long[k].toFixed(1)} dB`)
  }
})

test('LENGTH switched mid-play: no allocation, every repair still on time', () => {
  const x = vowel(1.5)
  const r = lcg(3)
  for (let a = 4000; a < x.length - 4000; a += Math.round((0.02 + 0.01 * r()) * SR)) addClick(x, a, { amp: 0.06, tauMs: 3 })
  const k = new MouthClickKernel(SR)
  k.setParams(toKernelParams({ sensitivity: 100 }))
  const buffers = [k.win, k.buf, k.lo, k.capGain]
  const pad = new Float32Array(x.length + k.latencySamples)
  pad.set(x)
  const out = new Float32Array(pad.length)
  for (let off = 0, flip = 0; off < pad.length; off += 128, flip++) {
    if (flip % 40 === 0) k.setParams(toKernelParams({ sensitivity: 100, length: (flip / 40) % 2 ? 'long' : 'short' }))
    const len = Math.min(128, pad.length - off)
    k.process([pad.subarray(off, off + len)], [out.subarray(off, off + len)], len)
  }
  assert.ok(k.clicks > 20)
  assert.equal(k.late, 0)
  assert.deepEqual([k.win, k.buf, k.lo, k.capGain], buffers)
})

test('Sensitivity decides: quieter clicks are caught only higher up the knob', () => {
  const x = vowel(2)
  const at = [10000, 25000, 40000, 55000, 70000, 85000]
  at.forEach((a, k) => addClick(x, a, { amp: 0.006 * (k + 1) }))
  const counts = [0, 50, 100].map(sensitivity => run([x], { sensitivity }).kernel.clicks)
  assert.ok(counts[0] <= counts[1] && counts[1] <= counts[2], `${counts}`)
  assert.ok(counts[2] > counts[0], `${counts}`)
})

test('DEPTH is Frequency turned round: Gentle = 6 kHz, Deep = 1 kHz, the default lands on 1.5 kHz', () => {
  assert.equal(frequencyOfDepth(0), FREQUENCY_MAX_HZ)
  assert.equal(frequencyOfDepth(100), FREQUENCY_MIN_HZ)
  assert.equal(frequencyOfDepth(depthOfFrequency(MOUTH_CLICK_DEFAULTS.frequency)), MOUTH_CLICK_DEFAULTS.frequency)
  for (const hz of [1000, 1230, 2500, 3200, 6000]) assert.ok(Math.abs(frequencyOfDepth(depthOfFrequency(hz)) - hz) <= 10, `${hz}`)
  let last = Infinity
  for (let d = 0; d <= 100; d += 5) {
    const hz = frequencyOfDepth(d)
    assert.ok(hz < last, `depth ${d}`)
    last = hz
  }
})

/** Render quantum by quantum, keeping the scope's near-miss flag per output sample. */
function runScope(x, params) {
  const L = mouthClickLatencySamples(SR)
  const k = new MouthClickKernel(SR)
  k.setParams(toKernelParams({ ...MOUTH_CLICK_DEFAULTS, ...params }))
  const xin = new Float32Array(x.length + L)
  xin.set(x)
  const out = new Float32Array(xin.length)
  const near = new Uint8Array(x.length)
  for (let off = 0; off < xin.length; off += 128) {
    const n = Math.min(128, xin.length - off)
    k.process([xin.subarray(off, off + n)], [out.subarray(off, off + n)], n)
    for (let i = off; i < off + n; i++) if (i - L >= 0 && i - L < x.length) near[i - L] = k.scopeNear
  }
  return { kernel: k, near, out: out.subarray(L, L + x.length) }
}

test('NEAR MISSES: a click just under the threshold is reported where it plays, and a higher Sensitivity catches it', () => {
  const at = 40000
  let found = null
  for (const amp of [0.011, 0.013, 0.015, 0.017, 0.019]) {
    const x = vowel(1.5)
    addClick(x, at, { amp })
    const mid = run([x], { sensitivity: 50 }).kernel
    const high = run([x], { sensitivity: 100 }).kernel
    if (mid.clicks === 0 && high.clicks >= 1) { found = { x, amp }; break }
  }
  assert.ok(found, 'some click amplitude is missed at 50 and caught at 100')
  const { kernel, near, out } = runScope(found.x, { sensitivity: 50 })
  assert.ok(kernel.nearMisses >= 1, `near ${kernel.nearMisses}`)
  // Marked where the click plays (a quantum either way), and nowhere far from it.
  let first = -1
  let last = -1
  for (let i = 0; i < near.length; i++) if (near[i]) { if (first < 0) first = i; last = i }
  assert.ok(first >= at - 1000 && last <= at + 1000, `near at ${first}–${last}, click at ${at}`)
  // Reporting changes nothing: the audio is untouched where nothing was repaired.
  for (let i = 0; i < out.length; i++) if (out[i] !== found.x[i]) assert.fail(`sample ${i} moved`)
  // At the top of the knob there is nothing left to miss.
  assert.equal(runScope(found.x, { sensitivity: 100 }).kernel.nearMisses, 0)
})

test('NEAR MISSES: a clean vowel reports none (its pulses are voice, not missed clicks)', () => {
  for (const s of [0, 50, 90]) assert.equal(run([vowel(1.5)], { sensitivity: s }).kernel.nearMisses, 0, `sensitivity ${s}`)
})

test('dense clicks: every repair lands before its audio is output', () => {
  const x = vowel(1.5)
  const r = lcg(9)
  // Irregular, 6–20 ms apart: a regular train is (rightly) taken for voice.
  for (let a = 4000; a < x.length - 4000; a += Math.round((0.013 + 0.007 * r()) * SR)) {
    addClick(x, a, { amp: 0.05 + 0.03 * r() })
  }
  const { kernel } = run([x], { sensitivity: 100 })
  assert.ok(kernel.clicks > 20)
  assert.equal(kernel.late, 0)
})

test('Frequency moved mid-play changes nothing outside a repair', () => {
  const x = vowel(1.5)
  addClick(x, 20000)
  addClick(x, 55000)
  const k = new MouthClickKernel(SR)
  k.setParams(toKernelParams({}))
  const pad = new Float32Array(x.length + k.latencySamples)
  pad.set(x)
  const out = new Float32Array(pad.length)
  for (let off = 0; off < pad.length; off += 128) {
    if (off === 36864) k.setParams(toKernelParams({ frequency: 5000 }))
    const len = Math.min(128, pad.length - off)
    k.process([pad.subarray(off, off + len)], [out.subarray(off, off + len)], len)
  }
  const L = k.latencySamples
  let changed = 0
  for (let i = 0; i < x.length; i++) if (out[i + L] !== x[i]) changed++
  assert.equal(k.clicks, 2)
  assert.ok(changed > 0 && changed < 0.03 * SR, `${changed} samples changed`)
})

test('DELTA plays input − output; stereo detects once and repairs both sides', () => {
  const l = vowel(1.2, { seed: 1 })
  const r = vowel(1.2, { seed: 2, f0: 131 })
  addClick(l, 20000)
  addClick(r, 20000, { amp: 0.03 })
  const proc = run([l, r])
  const delta = run([l, r], {}, { listen: 'delta' })
  assert.equal(proc.kernel.clicks, 1)
  for (let ch = 0; ch < 2; ch++) {
    const src = ch ? r : l
    let touched = 0
    for (let i = 0; i < src.length; i++) {
      const removed = src[i] - proc.out[ch][i]
      assert.ok(Math.abs(delta.out[ch][i] - removed) < 1e-6, `ch ${ch} sample ${i}`)
      if (removed !== 0) touched++
    }
    assert.ok(touched > 0, `channel ${ch} repaired`)
  }
})

test('the same audio renders the same, run to run (the fill is seeded from the audio)', () => {
  const x = vowel(1)
  addClick(x, 20000)
  const a = run([x]).out[0]
  const b = run([x]).out[0]
  assert.deepEqual(a, b)
})

test('latency is constant: the whole lookahead, whatever the settings', () => {
  for (const sr of [44100, 48000, 96000]) {
    const k = new MouthClickKernel(sr)
    assert.equal(k.latencySamples, mouthClickLatencySamples(sr))
    k.setParams(toKernelParams({ sensitivity: 100, frequency: 6000 }))
    assert.equal(k.latencySamples, mouthClickLatencySamples(sr))
  }
})

test('the worklet\'s reusable noise source draws what seededNormal draws', async () => {
  const { NormalSource } = await import('../../src/audio/dsp/arInterpolate.js')
  const src = new NormalSource()
  for (const seed of [0, 1, 0xdeadbeef]) {
    const a = seededNormal(seed)
    const b = src.reseed(seed).next
    for (let i = 0; i < 9; i++) assert.equal(b(), a())
  }
})
