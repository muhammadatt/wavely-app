import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slow } from '../slow.js'
import { readFileSync } from 'node:fs'
import { istftBins, stftBins, wpeBin, wpeBins, wpeChannel, WPE_STRENGTHS } from '../../src/audio/dsp/wpe.js'
import { rfftBinCount } from '../../src/audio/dsp/fft.js'
import {
  DereverbKernel, DEREVERB_LATENCY_SAMPLES, DEREVERB_PREROLL_S, processDereverbBuffer,
} from '../../src/audio/dereverbProcessor.js'

const SR = 44100

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32 - 0.5
  }
}

/**
 * A dry "voice": 120 ms bursts of a harmonic tone over noise every 0.5 s. The
 * wet version adds a room: direct sound, then an exponentially decaying noise
 * tail from 30 ms, T60 0.6 s, ~16 dB under the words. `lab` marks the words
 * (1) and the LATE gaps (0: 100 ms after a word ends, up to the next).
 *
 * ⚠ Single-channel WPE takes only ~1.5–2 dB off this room's late gaps — and
 * nara_wpe takes the same off the same signal (2.06 dB at MEDIUM), so the
 * bounds below are about direction, not depth. Exactness is the fixture's job.
 */
function roomScene(seconds = 4) {
  const n = seconds * SR
  const r = rng(7)
  const dry = new Float32Array(n)
  const lab = new Int8Array(n).fill(-1)
  for (let s = 0; s + 0.12 * SR < n; s += 0.5 * SR) {
    const f0 = 110 + 40 * r()
    for (let i = 0; i < 0.12 * SR; i++) {
      const t = i / SR
      const env = Math.sin((Math.PI * i) / (0.12 * SR))
      let v = 0
      for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * f0 * h * t + h) / h
      dry[s + i] = 0.2 * env * (0.3 * v + r())
      lab[s + i] = 1
    }
    for (let i = Math.round(0.22 * SR); i < 0.5 * SR && s + i < n; i++) lab[s + i] = 0
  }
  const irLen = Math.round(0.8 * SR)
  const ir = new Float32Array(irLen)
  ir[0] = 1
  const decay = Math.log(1000) / 0.6
  for (let i = Math.round(0.03 * SR); i < irLen; i++) ir[i] = 0.08 * r() * Math.exp((-decay * i) / SR)
  const wet = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const d = dry[i]
    if (d === 0) continue
    const m = Math.min(irLen, n - i)
    for (let k = 0; k < m; k++) wet[i + k] += d * ir[k]
  }
  return { dry, wet, on: lab }
}

const db = v => 10 * Math.log10(v + 1e-30)
function energy(x, mask, want) {
  let e = 0
  for (let i = 0; i < x.length; i++) if (mask[i] === want) e += x[i] * x[i]
  return e
}

test('one bin matches nara_wpe (wpe_v8, statistics full)', () => {
  // test/dsp/wpeNaraFixture.json: a reverberant bin and nara_wpe's output for
  // it at taps 6, delay 2, 3 iterations (Y rounded to float32 first).
  const fx = JSON.parse(readFileSync(new URL('./wpeNaraFixture.json', import.meta.url), 'utf8'))
  const T = fx.yr.length
  const re = Float32Array.from(fx.yr)
  const im = Float32Array.from(fx.yi)
  wpeBin(re, im, 0, T, fx)
  let e = 0, s = 0
  for (let t = 0; t < T; t++) {
    e += (re[t] - fx.zr[t]) ** 2 + (im[t] - fx.zi[t]) ** 2
    s += fx.zr[t] ** 2 + fx.zi[t] ** 2
  }
  assert.ok(db(e / s) < -90, `${db(e / s).toFixed(1)} dB from nara`)
})

test('the STFT round trip is exact', () => {
  const r = rng(3)
  const x = Float32Array.from({ length: 5000 }, () => r())
  for (const cfg of [WPE_STRENGTHS.medium, WPE_STRENGTHS.strong]) {
    const F = rfftBinCount(cfg.size)
    const { re, im, frames } = stftBins(x, cfg, 0, F)
    const y = istftBins(re, im, frames, x.length, cfg)
    let err = 0
    for (let i = 0; i < x.length; i++) err = Math.max(err, Math.abs(y[i] - x[i]))
    assert.ok(err < 1e-5, `round trip error ${err}`)
  }
})

test('a bin range computes exactly the bins of the whole STFT', () => {
  const r = rng(4)
  const x = Float32Array.from({ length: 6000 }, () => r())
  const cfg = WPE_STRENGTHS.light
  const all = wpeBins(x, cfg, 0, rfftBinCount(cfg.size))
  const part = wpeBins(x, cfg, 100, 140)
  for (let i = 0; i < part.re.length; i++) {
    assert.equal(part.re[i], all.re[100 * all.frames + i])
    assert.equal(part.im[i], all.im[100 * all.frames + i])
  }
})

test('WPE takes the room tail down in the gaps and leaves the words', slow, () => {
  const { wet, on } = roomScene()
  const y = wpeChannel(wet, WPE_STRENGTHS.medium)
  const gapCut = db(energy(wet, on, 0)) - db(energy(y, on, 0))
  const wordCut = db(energy(wet, on, 1)) - db(energy(y, on, 1))
  assert.ok(gapCut > 1, `tail in the gaps only ${gapCut.toFixed(2)} dB down`)
  assert.ok(wordCut < 1.5, `words lost ${wordCut.toFixed(2)} dB`)
})

test('a dry signal comes through nearly untouched', () => {
  const { dry, on } = roomScene(3)
  const y = wpeChannel(dry, WPE_STRENGTHS.medium)
  const cut = db(energy(dry, on, 1)) - db(energy(y, on, 1))
  assert.ok(Math.abs(cut) < 1, `dry words moved ${cut.toFixed(2)} dB`)
})

// ── Online WPE: the shipping plugin (dsp/wpeOnline.js, dereverbProcessor.js) ──

const online = (x, params, block) => processDereverbBuffer([x], SR, params, block).channelData[0]

test('online WPE takes the room tail down in the gaps and leaves the words', slow, () => {
  const { wet, on } = roomScene()
  const y = online(wet)
  const gapCut = db(energy(wet, on, 0)) - db(energy(y, on, 0))
  const wordCut = db(energy(wet, on, 1)) - db(energy(y, on, 1))
  const batch = wpeChannel(wet, WPE_STRENGTHS.medium)
  const batchCut = db(energy(wet, on, 0)) - db(energy(batch, on, 0))
  assert.ok(gapCut > 1, `tail in the gaps only ${gapCut.toFixed(2)} dB down`)
  // Learning from nothing costs it the first second; still within reach of batch.
  assert.ok(gapCut > batchCut - 0.75, `online ${gapCut.toFixed(2)} dB vs batch ${batchCut.toFixed(2)}`)
  assert.ok(wordCut < 1.5, `words lost ${wordCut.toFixed(2)} dB`)
})

test('online output does not depend on the block size', () => {
  const { wet } = roomScene(2)
  const a = online(wet, {}, 128)
  const b = online(wet, {}, 77)
  const c = online(wet, {}, 1000)
  assert.deepEqual(a, b)
  assert.deepEqual(a, c)
})

test('Mix 0 gives the input back, and Delta is exactly what Mix 1 removes', () => {
  const { wet } = roomScene(2)
  const dry = online(wet, { mix: 0 })
  let err = 0
  for (let i = 0; i < wet.length; i++) err = Math.max(err, Math.abs(dry[i] - wet[i]))
  assert.ok(err < 1e-6, `Mix 0 off by ${err}`)
  const out = online(wet, { mix: 1 })
  const removed = online(wet, { mix: 1, delta: true })
  err = 0
  for (let i = 0; i < wet.length; i++) err = Math.max(err, Math.abs(out[i] + removed[i] - wet[i]))
  assert.ok(err < 1e-6, `out + delta off the input by ${err}`)
})

test('online WPE is scale-free: a quiet recording is filtered as a loud one', () => {
  const { wet } = roomScene(2)
  const k = 1e-3
  const y = online(wet)
  const q = online(wet.map(v => v * k))
  let err = 0
  let peak = 0
  for (let i = 0; i < y.length; i++) {
    err = Math.max(err, Math.abs(q[i] / k - y[i]))
    peak = Math.max(peak, Math.abs(y[i]))
  }
  assert.ok(err < 1e-4 * peak, `quiet render differs by ${(err / peak).toExponential(2)} of the peak`)
})

test('digital silence is not learned from: a stopped transport leaves the filter as it was', () => {
  const { wet } = roomScene(2)
  const lead = 512 * 400 // whole hops of zeros, so the frame grid lines up
  const padded = new Float32Array(lead + wet.length)
  padded.set(wet, lead)
  const a = online(wet)
  const b = online(padded).subarray(lead)
  let err = 0
  for (let i = 0; i < a.length; i++) err = Math.max(err, Math.abs(a[i] - b[i]))
  assert.ok(err < 1e-9, `silence changed the result by ${err}`)
})

test('reset forgets the room: the kernel then renders as a fresh one', () => {
  const { wet } = roomScene(2)
  const k = new DereverbKernel(SR, 1)
  const run = () => {
    const n = wet.length + DEREVERB_LATENCY_SAMPLES
    const x = new Float32Array(n)
    x.set(wet)
    const y = new Float32Array(n)
    for (let o = 0; o < n; o += 128) {
      const m = Math.min(128, n - o)
      k.process([x.subarray(o, o + m)], [y.subarray(o, o + m)], m)
    }
    return y.slice(DEREVERB_LATENCY_SAMPLES)
  }
  const first = run()
  k.reset()
  assert.deepEqual(run(), first)
})

/**
 * ⚠ Two online runs started at different points are NOT sample-identical,
 * however long the pre-roll: the weight 1/|Z|² depends on the filter's own
 * output, so the recursion is not linear in its starting state and the runs
 * wander around each other (here ~−15 dB re the output at any pre-roll; −25 dB
 * on the owner's echo clip at 4 s). Both are the same room's filter, so what
 * the pre-roll must buy is the same DEREVERBERATION, which is what is checked.
 */
test('with the apply pre-roll, a mid-file render removes as much tail as continuous playback', slow, () => {
  const { wet, on } = roomScene(10)
  const full = online(wet)
  const s0 = 6 * SR
  const gapCut = (y, from) => db(energy(wet.subarray(from), on.subarray(from), 0)) - db(energy(y, on.subarray(from), 0))
  const continuous = gapCut(full.subarray(s0), s0)
  const cut = (pre) => {
    const from = s0 - Math.round(pre * SR)
    return gapCut(online(wet.slice(from)).subarray(s0 - from), s0)
  }
  const none = cut(0)
  const pre = cut(DEREVERB_PREROLL_S)
  assert.ok(pre > continuous - 0.25, `pre-roll ${pre.toFixed(2)} dB vs continuous ${continuous.toFixed(2)} dB`)
  assert.ok(pre > none, `pre-roll ${pre.toFixed(2)} dB vs none ${none.toFixed(2)} dB`)
})

/**
 * ⚠ The RLS update keeps P Hermitian only in exact arithmetic. Rounding left
 * an anti-Hermitian part that the 1/α multiplied every frame (×5.6 per 2 s),
 * and ~35 s into the owner's echo clip P lost its positive definiteness and
 * the output blew up (+450 dB by 95 s). P is now updated on its upper
 * triangle and mirrored, so it is Hermitian EXACTLY — checked here directly,
 * since the blow-up itself takes a minute of audio to show.
 */
test('P stays exactly Hermitian, so the filter cannot wind itself up', () => {
  const { wet } = roomScene(2)
  const k = new DereverbKernel(SR, 1)
  const y = new Float32Array(128)
  for (let o = 0; o + 128 <= wet.length; o += 128) k.process([wet.subarray(o, o + 128)], [y], 128)
  const w = k.channels[0].wpe
  const K = w.K
  let asym = 0
  let minDiag = Infinity
  for (let f = 0; f < w.F; f++) {
    const b = f * K * K
    for (let i = 0; i < K; i++) {
      minDiag = Math.min(minDiag, w.pRe[b + i * K + i])
      asym = Math.max(asym, Math.abs(w.pIm[b + i * K + i]))
      for (let j = i + 1; j < K; j++) {
        asym = Math.max(asym, Math.abs(w.pRe[b + i * K + j] - w.pRe[b + j * K + i]))
        asym = Math.max(asym, Math.abs(w.pIm[b + i * K + j] + w.pIm[b + j * K + i]))
      }
    }
  }
  assert.equal(asym, 0)
  assert.ok(minDiag > 0, `a diagonal of P went to ${minDiag}`)
})

/**
 * A seek, a loop or a stop leaves the filter predicting from a past that is
 * not this audio's, and it subtracted a tail that was not there — phasing,
 * bursts, sound out of silence. Removing reverb only takes energy away, so
 * each bin's output is capped at its input's magnitude.
 */
test('jumps in the audio never make the output louder than the input', slow, () => {
  const { wet } = roomScene(4)
  const part = (a, b) => wet.subarray(Math.round(a * SR), Math.round(b * SR))
  const pieces = [part(0, 3.7), part(1.13, 2.9), new Float32Array(SR / 2), part(0.31, 3.2), part(2.05, 4)]
  const x = new Float32Array(pieces.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of pieces) { x.set(p, o); o += p.length }
  const y = online(x)
  const W = Math.round(0.05 * SR)
  let worst = -Infinity
  for (let s = 0; s + W <= x.length; s += W) {
    let ei = 0
    let eo = 0
    for (let i = s; i < s + W; i++) { ei += x[i] * x[i]; eo += y[i] * y[i] }
    if (ei > 1e-8 * W) worst = Math.max(worst, db(eo) - db(ei))
  }
  assert.ok(worst < 0.5, `a 50 ms window came out ${worst.toFixed(2)} dB louder than its input`)
})

test('stereo stays in step through the mono blocks a stopped transport gets', slow, () => {
  // The worklet is built mono and Web Audio hands it ONE channel while its
  // input is silent: play stereo, stop for an odd number of blocks, play again.
  // Left behind, channel 1 came out 128·k samples off channel 0 (phasing).
  const x = roomScene(3).wet
  const k = new DereverbKernel(SR, 1)
  const N = 128
  const block = (chs, src, at) => {
    const inp = Array.from({ length: chs }, () => (src ? src.subarray(at, at + N) : new Float32Array(N)))
    const out = Array.from({ length: chs }, () => new Float32Array(N))
    k.process(inp, out, N)
    return out
  }
  for (let i = 0; i < 7; i++) block(1, null, 0)
  let worst = 0
  for (const gap of [3, 5, 1]) {
    for (let at = 0; at + N <= x.length; at += N) {
      const [l, r] = block(2, x, at)
      for (let i = 0; i < N; i++) worst = Math.max(worst, Math.abs(l[i] - r[i]))
    }
    for (let i = 0; i < gap; i++) block(1, null, 0)
  }
  assert.equal(worst, 0)
})

test('bench: delay / alpha reach the kernel, and the shipping values change nothing', slow, () => {
  const x = roomScene(3).wet
  const base = processDereverbBuffer([x], SR).channelData[0]
  const same = processDereverbBuffer([x], SR, { delay: 2, alpha: 0.99 }).channelData[0]
  assert.deepEqual(same, base)
  const d = processDereverbBuffer([x], SR, { delay: 4, alpha: 0.999 }).channelData[0]
  let diff = 0
  for (let i = 0; i < d.length; i++) diff = Math.max(diff, Math.abs(d[i] - base[i]))
  assert.ok(diff > 1e-3, 'delay 4 / alpha 0.999 renders differently')
  // A delay change mid-stream rebuilds the filter at a frame boundary: no
  // throw, nothing louder than the input.
  const k = new DereverbKernel(SR, 1)
  const out = new Float32Array(x.length)
  for (let o = 0; o + 128 <= x.length; o += 128) {
    if (o === 128 * 300) k.setParams({ delay: 4 })
    if (o === 128 * 301 + 64) k.setParams({ delay: 2, alpha: 0.999 })
    k.process([x.subarray(o, o + 128)], [out.subarray(o, o + 128)], 128)
  }
  assert.ok(out.every(Number.isFinite))
})
