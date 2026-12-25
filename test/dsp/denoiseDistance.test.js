/**
 * DISTANCE in Spectral Denoise: the Dereverb plugin's online WPE on the
 * denoiser's own STFT, before the noise gain (denoiserProcessor.js).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slow } from '../slow.js'

import {
  DenoiserKernel, processDenoiserBuffer, DENOISER_LATENCY_SAMPLES, denoiserPreRollS,
  DENOISER_PREROLL_S, DENOISER_ADAPTIVE_PREROLL_S, DENOISER_DISTANCE_PREROLL_S,
} from '../../src/audio/denoiserProcessor.js'
import { DENOISE_FFT_SIZE, DENOISE_HOP_SIZE } from '../../src/audio/dsp/spectralDenoise.js'
import { measureVoiceLoss } from '../../src/audio/denoiserVoiceLoss.js'

const SR = 44100
const L = DENOISER_LATENCY_SAMPLES

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32 - 0.5
  }
}

/**
 * test/dsp/wpe.test.js's room: 120 ms harmonic bursts every 0.5 s, a direct
 * sound and a decaying noise tail from 30 ms (T60 0.6 s); `on` marks the words
 * (1) and the LATE gaps (0). `noiseAmp` adds steady white noise.
 */
function roomScene(seconds = 4, noiseAmp = 0) {
  const n = seconds * SR
  const r = rng(7)
  const dry = new Float32Array(n)
  const on = new Int8Array(n).fill(-1)
  for (let s = 0; s + 0.12 * SR < n; s += 0.5 * SR) {
    const f0 = 110 + 40 * r()
    for (let i = 0; i < 0.12 * SR; i++) {
      const t = i / SR
      const env = Math.sin((Math.PI * i) / (0.12 * SR))
      let v = 0
      for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * f0 * h * t + h) / h
      dry[s + i] = 0.2 * env * (0.3 * v + r())
      on[s + i] = 1
    }
    for (let i = Math.round(0.22 * SR); i < 0.5 * SR && s + i < n; i++) on[s + i] = 0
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
  if (noiseAmp > 0) {
    const nz = rng(99)
    for (let i = 0; i < n; i++) wet[i] += 2 * noiseAmp * nz()
  }
  return { wet, on }
}

const db = v => 10 * Math.log10(v + 1e-30)
function energy(x, mask, want, from = 0) {
  let e = 0
  for (let i = from; i < x.length; i++) if (mask[i] === want) e += x[i] * x[i]
  return e
}

/** A render lined up with its input (the latency trimmed). */
function render(x, params, block = 128) {
  const k = new DenoiserKernel(SR)
  k.setParams(params)
  const pad = new Float32Array(x.length + L)
  pad.set(x)
  const y = new Float32Array(pad.length)
  for (let o = 0; o < pad.length; o += block) {
    const n = Math.min(block, pad.length - o)
    k.process([pad.subarray(o, o + n)], [y.subarray(o, o + n)], n)
  }
  return y.subarray(L)
}

test('the latency is a frame and a hop, with DISTANCE off or on', () => {
  assert.equal(L, DENOISE_FFT_SIZE + DENOISE_HOP_SIZE)
  const k = new DenoiserKernel(SR)
  assert.equal(k.latencySamples, L)
  k.setParams({ distanceMix: 1 })
  assert.equal(k.latencySamples, L)
})

test('DISTANCE off and no profile: a pure delay; DISTANCE on and no profile is dereverb alone', slow, () => {
  const { wet, on } = roomScene(4)
  const off = render(wet, { profile: null })
  let err = 0
  for (let i = 0; i < wet.length; i++) err = Math.max(err, Math.abs(off[i] - wet[i]))
  assert.ok(err < 1e-6, `pass-through off by ${err}`)
  const y = render(wet, { profile: null, distanceMix: 1 })
  const gapCut = db(energy(wet, on, 0)) - db(energy(y, on, 0))
  const wordCut = db(energy(wet, on, 1)) - db(energy(y, on, 1))
  assert.ok(gapCut > 1, `tail in the gaps only ${gapCut.toFixed(2)} dB down`)
  assert.ok(wordCut < 1.5, `words lost ${wordCut.toFixed(2)} dB`)
})

test('the noise cut is the same with DISTANCE on: WPE leaves steady noise where it is', () => {
  // Noise alone, so the profile is exact and nothing but noise is measured.
  const nz = rng(5)
  const x = new Float32Array(SR * 4)
  for (let i = 0; i < x.length; i++) x[i] = 0.02 * nz()
  const profile = new Float32Array(DENOISE_FFT_SIZE / 2 + 1)
  // White noise of variance σ² through a periodic Hann of N: E|X|² = σ²·Σw² = σ²·3N/8.
  profile.fill((0.02 ** 2 / 12) * (3 * DENOISE_FFT_SIZE) / 8)
  const from = SR
  const a = render(x, { profile, reductionDb: 12 })
  const b = render(x, { profile, reductionDb: 12, distanceMix: 1 })
  const ea = db(a.subarray(from).reduce((s, v) => s + v * v, 0))
  const eb = db(b.subarray(from).reduce((s, v) => s + v * v, 0))
  assert.ok(Math.abs(ea - eb) < 1, `noise left ${ea.toFixed(2)} vs ${eb.toFixed(2)} dB with DISTANCE`)
})

test('with a noise profile, DISTANCE takes more tail off the gaps than the noise cut alone', slow, () => {
  const { wet, on } = roomScene(4, 0.002)
  const profile = new Float32Array(DENOISE_FFT_SIZE / 2 + 1).fill((0.004 ** 2 / 12) * (3 * DENOISE_FFT_SIZE) / 8)
  const a = render(wet, { profile, reductionDb: 12 })
  const b = render(wet, { profile, reductionDb: 12, distanceMix: 1 })
  const from = SR // the filter learns the room in the first second
  const gapA = db(energy(a, on, 0, from))
  const gapB = db(energy(b, on, 0, from))
  assert.ok(gapA - gapB > 0.5, `DISTANCE took only ${(gapA - gapB).toFixed(2)} dB more off the gaps`)
  const wordLoss = db(energy(a, on, 1, from)) - db(energy(b, on, 1, from))
  assert.ok(wordLoss < 1.5, `words lost ${wordLoss.toFixed(2)} dB`)
})

test('DISTANCE: output does not depend on the block size', () => {
  const { wet } = roomScene(2, 0.002)
  const profile = new Float32Array(DENOISE_FFT_SIZE / 2 + 1).fill(1e-6)
  const p = { profile, reductionDb: 12, distanceMix: 0.7 }
  const a = render(wet, p, 128)
  assert.deepEqual(a, render(wet, p, 77))
  assert.deepEqual(a, render(wet, p, 1000))
})

test('DELTA with DISTANCE is everything removed: output + delta is the input', slow, () => {
  const { wet } = roomScene(2, 0.002)
  const profile = new Float32Array(DENOISE_FFT_SIZE / 2 + 1).fill(1e-6)
  const run = (delta) => {
    const k = new DenoiserKernel(SR)
    k.setParams({ profile, reductionDb: 18, distanceMix: 1 })
    k.setDelta(delta)
    const pad = new Float32Array(wet.length + L)
    pad.set(wet)
    const y = new Float32Array(pad.length)
    for (let o = 0; o < pad.length; o += 128) k.process([pad.subarray(o, o + 128)], [y.subarray(o, o + 128)], 128)
    return y.subarray(L)
  }
  const out = run(false)
  const removed = run(true)
  let err = 0
  for (let i = 0; i < wet.length; i++) err = Math.max(err, Math.abs(out[i] + removed[i] - wet[i]))
  assert.ok(err < 1e-5, `out + delta off the input by ${err}`)
})

test('DISTANCE never makes the output louder than the input, across jumps in the audio', slow, () => {
  const { wet } = roomScene(4)
  const part = (a, b) => wet.subarray(Math.round(a * SR), Math.round(b * SR))
  const pieces = [part(0, 3.7), part(1.13, 2.9), new Float32Array(SR / 2), part(0.31, 3.2), part(2.05, 4)]
  const x = new Float32Array(pieces.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of pieces) { x.set(p, o); o += p.length }
  const y = render(x, { profile: null, distanceMix: 1 })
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

test('DISTANCE: stereo stays in step through the mono blocks a stopped transport gets', slow, () => {
  const x = roomScene(3, 0.002).wet
  const k = new DenoiserKernel(SR)
  k.setParams({ profile: new Float32Array(DENOISE_FFT_SIZE / 2 + 1).fill(1e-6), distanceMix: 1 })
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

test('turning DISTANCE on starts the filter over; off renders as if it had never run', slow, () => {
  const { wet } = roomScene(3)
  const k = new DenoiserKernel(SR)
  const y = new Float32Array(wet.length)
  const half = Math.round(1.5 * SR / 128) * 128
  k.setParams({ profile: null, distanceMix: 1 })
  for (let o = 0; o < half; o += 128) k.process([wet.subarray(o, o + 128)], [y.subarray(o, o + 128)], 128)
  k.setParams({ distanceMix: 0 })
  // The frame in flight finishes on the filter; from the next one on it is a pure delay.
  for (let o = half; o < wet.length; o += 128) k.process([wet.subarray(o, o + 128)], [y.subarray(o, o + 128)], 128)
  let err = 0
  for (let i = half + 2 * L; i < wet.length; i++) err = Math.max(err, Math.abs(y[i] - wet[i - L]))
  assert.ok(err < 1e-6, `after DISTANCE off, off the input by ${err}`)
  k.setParams({ distanceMix: 1 })
  assert.ok(k.channels.every(ch => ch.wpeFresh), 'each filter starts over at its next frame')
})

test('pre-roll: DISTANCE needs the Dereverb plugin\'s 4 s', () => {
  assert.equal(denoiserPreRollS('learned'), DENOISER_PREROLL_S)
  assert.equal(denoiserPreRollS('adaptive'), DENOISER_ADAPTIVE_PREROLL_S)
  assert.equal(denoiserPreRollS('learned', 0.5), DENOISER_DISTANCE_PREROLL_S)
  assert.equal(denoiserPreRollS('adaptive', 1), Math.max(DENOISER_ADAPTIVE_PREROLL_S, DENOISER_DISTANCE_PREROLL_S))
})

test('processDenoiserBuffer reports the new latency', () => {
  const { latencySamples } = processDenoiserBuffer([new Float32Array(SR / 4)], SR, {})
  assert.equal(latencySamples, L)
})

test('REVERB on the display: the offline tally runs the filter without touching the audio or the other figures', slow, () => {
  const { wet } = roomScene(6, 0.002)
  const profile = new Float32Array(DENOISE_FFT_SIZE / 2 + 1).fill((0.004 ** 2 / 12) * (3 * DENOISE_FFT_SIZE) / 8)
  const base = { profile, reductionDb: 12, reverbAmount: 50, reverbDecayS: 0.6 }
  // The kernel's own output: bit-identical with the tally on at DISTANCE 0.
  const a = render(wet, base)
  const b = render(wet, { ...base, distanceTally: true })
  let diff = 0
  for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i] - b[i]))
  assert.equal(diff, 0)
  // VOICE and ECHO read the same; REVERB's bands come with them.
  const off = measureVoiceLoss(wet, SR, base)
  const on = measureVoiceLoss(wet, SR, { ...base, distanceTally: true })
  assert.equal(off.distanceBandsDb, null)
  assert.equal(on.totalDb, off.totalDb)
  assert.equal(on.roomDb, off.roomDb)
  assert.deepEqual(Array.from(on.bandsDb), Array.from(off.bandsDb))
  const d = on.distanceBandsDb
  assert.ok(d, 'no REVERB bands on a reverberant scene')
  let drawn = 0
  for (let k = 0; k < d.before.length; k++) {
    if (!(d.before[k] === d.before[k])) continue
    drawn++
    // After the noise gain it can only be lower.
    assert.ok(d.after[k] <= d.before[k] + 1e-6, `band ${k}: after ${d.after[k]} over before ${d.before[k]}`)
  }
  assert.ok(drawn > 10, `only ${drawn} bands drawn`)
})

test('the REVERB fader is in dB: 0.4 dB of reverberation off a step, 0 is off', async () => {
  const { distanceMixFor } = await import('../../src/audio/denoiserProcessor.js')
  const leftDb = v => 20 * Math.log10(1 - distanceMixFor(v))
  assert.equal(distanceMixFor(0), 0)
  assert.ok(Math.abs(leftDb(25) + 10) < 1e-9)
  assert.ok(Math.abs(leftDb(50) + 20) < 1e-9)
  assert.ok(Math.abs(leftDb(100) + 40) < 1e-9)
  assert.equal(distanceMixFor(150), distanceMixFor(100))
})
