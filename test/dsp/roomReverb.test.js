/**
 * Spectral Denoise's ROOM control (the REVERB term in denoiserProcessor.js)
 * and the blind room-decay estimate behind it (dsp/roomDecay.js).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slow } from '../slow.js'

import { processDenoiserBuffer, DenoiserKernel } from '../../src/audio/denoiserProcessor.js'
import { getFFT } from '../../src/audio/dsp/fft.js'
import { learnNoiseProfile } from '../../src/audio/dsp/spectralDenoise.js'
import { estimateRoomDecay } from '../../src/audio/dsp/roomDecay.js'

const SR = 44100

function rng(seed) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1 }
}

/** Syllables that stop dead: harmonics of 130 Hz with a little noise, 0.25 s on, 0.45 s off. */
function syllables(n, seed = 3) {
  const r = rng(seed)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / SR
    if (t % 0.7 > 0.25) continue
    let v = 0
    for (let h = 1; h <= 24; h++) v += Math.sin(2 * Math.PI * 130 * h * t + h) / h
    out[i] = 0.12 * v + 0.01 * r()
  }
  return out
}

/** Linear convolution of x with h by one FFT (lengths summed, next power of two). */
function convolve(x, h) {
  let size = 1
  while (size < x.length + h.length) size *= 2
  const fft = getFFT(size)
  const bins = size / 2 + 1
  const xa = new Float64Array(size); xa.set(x)
  const ha = new Float64Array(size); ha.set(h)
  const xr = new Float64Array(bins), xi = new Float64Array(bins), hr = new Float64Array(bins), hi = new Float64Array(bins)
  fft.rfft(xa, xr, xi)
  fft.rfft(ha, hr, hi)
  for (let k = 0; k < bins; k++) {
    const r = xr[k] * hr[k] - xi[k] * hi[k]
    xi[k] = xr[k] * hi[k] + xi[k] * hr[k]
    xr[k] = r
  }
  const out = new Float64Array(size)
  fft.irfft(xr, xi, out)
  return Float32Array.from(out.subarray(0, x.length))
}

/**
 * A room: the direct sound plus an exponentially decaying noise tail (60 dB
 * in `t60`) from 5 ms, whose energy is `drr` dB under the direct sound's.
 * Returns the mix (with a little steady noise), the part under 50 ms (direct
 * + early) and the late part — the split ROOM is meant to act on.
 */
function inRoom(dry, t60, drr = 0) {
  const r = rng(7)
  const len = Math.round(SR * Math.min(1.2, 2 * t60))
  const tail = new Float64Array(len)
  let e = 0
  for (let i = Math.round(SR * 0.005); i < len; i++) {
    tail[i] = r() * Math.exp((-6.9078 * i) / (t60 * SR))
    e += tail[i] * tail[i]
  }
  const k = Math.sqrt(10 ** (-drr / 10) / e)
  const cut = Math.round(SR * 0.05)
  const early = new Float64Array(cut)
  const late = new Float64Array(len)
  early[0] = 1
  for (let i = 1; i < len; i++) (i < cut ? early : late)[i] = tail[i] * k
  const e1 = convolve(dry, early)
  const l1 = convolve(dry, late)
  const mix = new Float32Array(dry.length)
  const nz = rng(11)
  for (let i = 0; i < mix.length; i++) mix[i] = e1[i] + l1[i] + 3e-4 * nz()
  return { mix, early: e1, late: l1 }
}

/** The kernel's per-frame gains on `mix`, then the SAME gains on each part: exactly what happens to each. */
function splitRender(parts, params) {
  const gains = []
  class Rec extends DenoiserKernel {
    _decide(re, im, n) { super._decide(re, im, n); gains.push(Float64Array.from(this.gain)) }
  }
  class Replay extends DenoiserKernel {
    _decide() { this.gain.set(gains[this.at++] ?? this.gain) }
  }
  const run = (k, x) => {
    const y = new Float32Array(x.length)
    for (let o = 0; o < x.length; o += 128) {
      const n = Math.min(128, x.length - o)
      k.process([x.subarray(o, o + n)], [y.subarray(o, o + n)], n)
    }
    return y.subarray(k.latencySamples)
  }
  const rec = new Rec(SR)
  rec.setParams(params)
  run(rec, parts.mix)
  return Object.fromEntries(Object.entries(parts).filter(([name]) => name !== 'mix').map(([name, x]) => {
    const k = new Replay(SR)
    k.at = 0
    k.setParams({ profile: new Float64Array(1025).fill(1e-14), reductionDb: 0 }) // applies whatever gain it is given
    return [name, { before: x.subarray(0, x.length - k.latencySamples), after: run(k, x) }]
  }))
}

const energy = (x, mask) => { let e = 0; for (let i = 0; i < x.length; i++) if (mask(i)) e += x[i] * x[i]; return e }

test('ROOM 0 renders bit-identically to a kernel that has never heard of it', () => {
  const { mix } = inRoom(syllables(SR * 3), 0.4)
  const base = { profile: learnNoiseProfile(mix).profile, reductionDb: 18, thresholdDb: 3, smoothing: 100 }
  const a = processDenoiserBuffer([mix], SR, base).channelData[0]
  const b = processDenoiserBuffer([mix], SR, { ...base, reverbAmount: 0, reverbDecayS: 0.7 }).channelData[0]
  assert.deepEqual(a, b)
})

test('ROOM cuts the late tail and spares the direct sound and early reflections', slow, () => {
  // Speech-aware: the tail is weighted by how far the sound has FALLEN from its
  // recent peak, so on this room (tail as loud as the direct sound, mostly
  // under the syllables) ROOM takes much less than it did unweighted — late
  // 10.7 / direct + early 7.9 dB at ROOM 50 before, ~0.7 / 0.6 now — and the
  // voice is what it no longer cuts.
  const room = inRoom(syllables(SR * 6), 0.5)
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 3, smoothing: 100 }
  const db = ({ before, after }) => 10 * Math.log10(energy(before, () => true) / energy(after, () => true))
  const off = splitRender(room, params)
  const half = splitRender(room, { ...params, reverbAmount: 50, reverbDecayS: 0.5 })
  const full = splitRender(room, { ...params, reverbAmount: 100, reverbDecayS: 0.5 })
  const earlyHalf = db(half.early) - db(off.early)
  const lateFull = db(full.late) - db(off.late)
  const earlyFull = db(full.early) - db(off.early)
  assert.ok(earlyHalf < 1.5, `ROOM 50 took ${earlyHalf.toFixed(1)} dB off the direct + early sound`)
  // ROOM 100 is 3× the estimate (was 4×, late 3.4 dB): late 2.4 / early 2.2.
  assert.ok(lateFull > 1.5, `ROOM 100 took the late tail down ${lateFull.toFixed(1)} dB`)
  assert.ok(lateFull > earlyFull, `late ${lateFull.toFixed(1)} dB vs direct + early ${earlyFull.toFixed(1)} dB`)
})

test('ROOM bench: the shipping weight renders bit-identically, a higher floor cuts more late tail', () => {
  const room = inRoom(syllables(SR * 4), 0.5)
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 3, smoothing: 100, reverbAmount: 100, reverbDecayS: 0.5 }
  const a = processDenoiserBuffer([room.mix], SR, params).channelData[0]
  const b = processDenoiserBuffer([room.mix], SR, { ...params, reverbWeightMin: 0.1, reverbWeightHiDb: 9 }).channelData[0]
  assert.deepEqual(a, b)
  const db = ({ before, after }) => 10 * Math.log10(energy(before, () => true) / energy(after, () => true))
  const ship = splitRender(room, params)
  const all = splitRender(room, { ...params, reverbWeightMin: 1 })
  assert.ok(db(all.late) > db(ship.late) + 1, `floor 100 % late ${db(all.late).toFixed(1)} vs 10 % ${db(ship.late).toFixed(1)} dB`)
})

test('ECHO bench: Echo start at its default renders bit-identically, and a new start re-sizes the ring', () => {
  const room = inRoom(syllables(SR * 2), 0.4)
  const params = { noiseMode: 'adaptive', reductionDb: 18, thresholdDb: 3, smoothing: 100, reverbAmount: 80, reverbDecayS: 0.4 }
  const a = processDenoiserBuffer([room.mix], SR, params).channelData[0]
  const b = processDenoiserBuffer([room.mix], SR, { ...params, reverbLateS: 0.05 }).channelData[0]
  assert.deepEqual(a, b)
  const k = new DenoiserKernel(SR)
  k.setParams({ ...params, reverbLateS: 0.023 })
  assert.equal(k.reverbLag, 2)
  assert.equal(k.reverbRing.length, 3)
  const c = processDenoiserBuffer([room.mix], SR, { ...params, reverbLateS: 0.023 }).channelData[0]
  assert.notDeepEqual(a, c)
})

test('ROOM leaves a held vowel alone (it is not dying away)', () => {
  const n = SR * 3
  const r = rng(5)
  const v = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let h = 1; h <= 24; h++) s += Math.sin(2 * Math.PI * 130 * h * i / SR + h) / h
    v[i] = 0.12 * s * (1 + 0.1 * Math.sin(2 * Math.PI * 5 * i / SR)) + 3e-4 * r()
  }
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 3, smoothing: 100, reverbDecayS: 0.5 }
  const e = (amount) => {
    const y = processDenoiserBuffer([v], SR, { ...params, reverbAmount: amount }).channelData[0]
    return energy(y, i => i >= SR)
  }
  // Unweighted, ROOM 100 took 0.53 dB off it.
  const lost = 10 * Math.log10(e(0) / e(100))
  assert.ok(Math.abs(lost) < 0.2, `ROOM 100 changed a held vowel by ${lost.toFixed(2)} dB`)
})

test('room decay: reads a synthetic room near its T60, a dry voice short', () => {
  const dry = syllables(SR * 10)
  for (const t60 of [0.4, 0.7]) {
    const r = estimateRoomDecay(inRoom(dry, t60).mix, SR)
    assert.ok(r, `found decays in a ${t60} s room`)
    assert.ok(Math.abs(r.decayS - t60) < 0.15, `${t60} s room read ${r.decayS.toFixed(2)} s`)
  }
  const d = estimateRoomDecay(dry, SR)
  assert.ok(d == null || d.decayS < 0.3, `dry voice read ${d?.decayS}`)
})

test('room decay: too short or too quiet to say is null, not a guess', () => {
  assert.equal(estimateRoomDecay(new Float32Array(1000), SR), null)
  assert.equal(estimateRoomDecay(new Float32Array(SR * 2), SR), null)
})

test('ROOM on the spectrum: the tail per band, after under before, above the noise', async () => {
  const { measureVoiceLoss } = await import('../../src/audio/denoiserVoiceLoss.js')
  const { mix } = inRoom(syllables(SR * 8), 0.5)
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 3, smoothing: 100, reverbDecayS: 0.5 }
  const r = measureVoiceLoss(mix, SR, { ...params, reverbAmount: 100 })
  assert.ok(r.roomBandsDb, 'a tail is found')
  const { before, after } = r.roomBandsDb
  let drawn = 0, cutSum = 0
  for (let b = 0; b < before.length; b++) {
    if (!(before[b] === before[b])) { assert.ok(!(after[b] === after[b])); continue }
    drawn++
    assert.ok(after[b] <= before[b] + 1e-6, `band ${b}: after ${after[b].toFixed(1)} over before ${before[b].toFixed(1)}`)
    cutSum += before[b] - after[b]
  }
  assert.ok(drawn >= 10, `${drawn} bands drawn`)
  assert.ok(cutSum / drawn > 0.5, `mean cut ${(cutSum / drawn).toFixed(2)} dB per band`)
  // The per-band figures sum to the same energy the ROOM row reports, so the two cannot disagree in sign.
  assert.ok(r.roomDb > 0)
})

test('ROOM on the spectrum: more ROOM sinks the area, the dashed line holds still', slow, async () => {
  const { measureVoiceLoss } = await import('../../src/audio/denoiserVoiceLoss.js')
  const { mix } = inRoom(syllables(SR * 8), 0.5)
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 3, smoothing: 100, reverbDecayS: 0.5 }
  // Mean over the bands every setting draws: the cells are classified against
  // the tail at the estimate, so the set (and the before line) cannot move.
  const runs = [25, 50, 100].map(a => measureVoiceLoss(mix, SR, { ...params, reverbAmount: a }).roomBandsDb)
  const common = [...runs[0].before.keys()].filter(b => runs.every(r => Number.isFinite(r.before[b])))
  assert.ok(common.length >= 10)
  const mean = (arr) => common.reduce((s, b) => s + arr[b], 0) / common.length
  const before = runs.map(r => mean(r.before)), after = runs.map(r => mean(r.after))
  assert.ok(Math.abs(before[0] - before[2]) < 0.01, `before ${before.map(v => v.toFixed(2))}`)
  assert.ok(after[0] > after[1] && after[1] > after[2], `after ${after.map(v => v.toFixed(2))}`)
})

test('ECHO available: full at ECHO 0, shrinks as ECHO rises and is gone at ECHO 100', slow, async () => {
  const { measureVoiceLoss } = await import('../../src/audio/denoiserVoiceLoss.js')
  const { mix } = inRoom(syllables(SR * 8), 0.5)
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 3, smoothing: 100, reverbDecayS: 0.5 }
  const runs = [0, 25, 50, 100].map(a => measureVoiceLoss(mix, SR, { ...params, reverbAmount: a }))
  // The reachable figure is ECHO 100's, whatever the fader says; taken never exceeds it.
  for (const r of runs) {
    assert.ok(r.roomMaxDb >= r.roomDb, `taken ${r.roomDb} of ${r.roomMaxDb}`)
    assert.ok(Math.abs(r.roomMaxDb - runs[3].roomMaxDb) < 1e-9, 'one reachable figure for every setting')
  }
  // ECHO 0 still shows the echo (the tail predicted, not applied), on the same cells.
  assert.ok(runs[0].roomBandsDb, 'an area at ECHO 0')
  const { before: b0 } = runs[0].roomBandsDb
  const { before: b3 } = runs[3].roomBandsDb
  for (let b = 0; b < b0.length; b++) if (Number.isFinite(b0[b])) assert.ok(Math.abs(b0[b] - b3[b]) < 1e-4, `same cells, band ${b}`)
  const left = runs.map(r => r.roomMaxDb - r.roomDb)
  assert.ok(left[0] > left[1] && left[1] > left[2] && left[2] > left[3], `left ${left.map(v => v.toFixed(2))}`)
  assert.ok(left[3] < 1e-9, 'nothing left at ECHO 100')
  // Per band: the max level sits at or under where ECHO leaves the echo now.
  const { after, max } = runs[0].roomBandsDb
  for (let b = 0; b < after.length; b++) {
    if (Number.isFinite(after[b]) && Number.isFinite(max[b])) assert.ok(max[b] <= after[b] + 1e-6, `band ${b}`)
  }
})

test('ECHO 0: VOICE does not hear the predicted tail (it is there for the ECHO area only)', async () => {
  const { measureVoiceLoss } = await import('../../src/audio/denoiserVoiceLoss.js')
  const { mix } = inRoom(syllables(SR * 8), 0.5)
  const params = { noiseMode: 'adaptive', reductionDb: 30, thresholdDb: 6, smoothing: 100, reverbAmount: 0 }
  // A longer room predicts a bigger tail; with ECHO off that may move the
  // ECHO area but never the voice figure.
  const short = measureVoiceLoss(mix, SR, { ...params, reverbDecayS: 0.2 })
  const long = measureVoiceLoss(mix, SR, { ...params, reverbDecayS: 1.2 })
  assert.ok(short.totalDb != null)
  assert.equal(short.totalDb, long.totalDb)
  assert.deepEqual([...short.bandsDb], [...long.bandsDb])
  assert.ok(long.roomBandsDb && long.roomMaxDb >= long.roomDb, 'the area still shows at ECHO 0')
})

test('ECHO has its own depth: its cut no longer follows NOISE, and steady noise keeps NOISE’s depth', slow, async () => {
  // Before December 2026 the tail shared Reduction's floor, so a gentle NOISE
  // setting held ECHO back. Now a bin the tail dominates takes ECHO's depth
  // (echoDepthFor), blended by the tail's share of noise + tail.
  const { echoDepthFor } = await import('../../src/audio/denoiserProcessor.js')
  assert.equal(echoDepthFor(50), 20)
  assert.equal(echoDepthFor(100), 40)
  const room = inRoom(syllables(SR * 6), 0.5)
  const base = { noiseMode: 'adaptive', thresholdDb: 3, smoothing: 100, reverbAmount: 100, reverbDecayS: 0.5 }
  const db = ({ before, after }) => 10 * Math.log10(energy(before, () => true) / energy(after, () => true))
  const late = (reductionDb, reverbDepthDb) => db(splitRender(room, { ...base, reductionDb, reverbDepthDb }).late)
  const shared = late(30, null) - late(6, null)
  const own = late(30, 'auto') - late(6, 'auto')
  assert.ok(Math.abs(own) < Math.abs(shared) - 0.5, `late tail R6 → R30: shared ${shared.toFixed(2)} dB, own depth ${own.toFixed(2)} dB`)
  // ECHO's depth set to NOISE's renders as the old shared floor (to rounding).
  const p = { ...base, profile: learnNoiseProfile(room.mix).profile, noiseMode: 'learned', reductionDb: 12 }
  const a = processDenoiserBuffer([room.mix], SR, { ...p, reverbDepthDb: null }).channelData[0]
  const b = processDenoiserBuffer([room.mix], SR, { ...p, reverbDepthDb: 12 }).channelData[0]
  let worst = 0
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]))
  assert.ok(worst < 1e-5, `depth = NOISE vs shared: ${worst}`)
  // Steady noise: ECHO's estimate rides on it too, and must not deepen NOISE.
  const { noiseDropDb } = await import('../../src/audio/denoiserNoiseDrop.js')
  for (const reductionDb of [6, 12]) {
    const off = noiseDropDb({ reductionDb, thresholdDb: 3, smoothing: 100 })
    const on = noiseDropDb({ reductionDb, thresholdDb: 3, smoothing: 100, reverbAmount: 100, reverbDecayS: 0.4 })
    assert.ok(Math.abs(on - off) < 0.1, `NOISE ${reductionDb}: steady noise ${off.toFixed(2)} dB, with ECHO 100 ${on.toFixed(2)}`)
  }
})
