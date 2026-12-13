/**
 * Run with:  npm test
 *
 * The prototype event de-esser's one promise: an "s" comes out as a scaled
 * copy of itself — one gain across the event, fades outside it — and nothing
 * else is touched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderEventDeEsserAligned as processEventDeEsserBuffer, processEventDeEsserBuffer as rawRender, eventLatencySamples } from '../../src/audio/dsp/eventDeEsser.js'

const SR = 44100

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1 }

/**
 * A vowel (180 Hz harmonics, −20 dBFS-ish) with an "s" from `s0` to `s1` seconds:
 * white noise high-passed by differencing, its envelope rising and falling.
 */
function voiceWithS(s0 = 0.5, s1 = 0.62, sLevel = 0.5, dur = 1.2) {
  const n = Math.round(dur * SR), x = new Float32Array(n), r = rng(7)
  let prev = 0
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const inS = t >= s0 && t < s1
    let v = 0
    if (!inS) for (let h = 1; h <= 8; h++) v += 0.04 / h * Math.sin(2 * Math.PI * 180 * h * t)
    if (inS) {
      const u = (t - s0) / (s1 - s0)
      const env = Math.sin(Math.PI * u) ** 0.7 * (1 + 0.3 * Math.sin(2 * Math.PI * 40 * t))
      const w = r(); v += sLevel * env * (w - prev) * 0.5; prev = w
    }
    x[i] = v
  }
  return x
}

test('no sibilance: the output is the input, bit for bit (wide and split)', () => {
  const n = SR, x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = 0.1 * Math.sin(2 * Math.PI * 220 * i / SR)
  for (const split of [0, 0.5, 1]) {
    const { channelData, events } = processEventDeEsserBuffer([x], SR, { split, voiceLevelDb: -23 })
    assert.equal(events.length, 0)
    assert.deepEqual(channelData[0], x)
  }
})

test('one gain across the "s": out / in is constant inside the event', () => {
  const x = voiceWithS()
  const { channelData, events } = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, ratio: 0.5, thresholdDb: 0 })
  assert.equal(events.length, 1)
  const ev = events[0]
  assert.ok(ev.gainDb < -2, `cut ${ev.gainDb}`)
  assert.ok(Math.abs(ev.start / SR - 0.5) < 0.01 && Math.abs(ev.end / SR - 0.62) < 0.015, `event ${ev.start / SR}–${ev.end / SR}`)
  const g = 10 ** (ev.gainDb / 20)
  // every sample of the true "s" (0.5–0.62 s) is scaled by exactly g
  for (let i = Math.round(0.5 * SR); i < Math.round(0.62 * SR); i++) {
    if (Math.abs(x[i]) < 1e-4) continue
    assert.ok(Math.abs(channelData[0][i] - g * x[i]) < 1e-6, `sample ${i}`)
  }
  // and the voice well away from it is untouched
  for (let i = 0; i < Math.round(0.45 * SR); i++) assert.equal(channelData[0][i], x[i])
})

test('split: cuts the "s" less than wide (its part under the crossover stays)', () => {
  const x = voiceWithS()
  const wide = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0 })
  const split = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0, split: 1 })
  assert.equal(split.events.length, 1)
  // split takes less energy out of the "s" than wide (its low part stays) but still cuts
  const e = (y) => { let s = 0; for (let i = Math.round(0.5 * SR); i < Math.round(0.62 * SR); i++) s += y[i] ** 2; return s }
  assert.ok(e(split.channelData[0]) < e(x) && e(split.channelData[0]) >= e(wide.channelData[0]))
})

test('an event longer than the lookahead is committed early and held', () => {
  const x = voiceWithS(0.3, 0.75, 0.5, 1.2) // 450 ms, longer than the lookahead
  const { events, forced } = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0 })
  assert.equal(forced, 1)
  assert.ok(events[0].end > events[0].start + 0.3 * SR)
})

test('the lisp guard caps the cut at the event RMS over the context + floor', () => {
  const x = voiceWithS()
  const free = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0, ratio: 1 }).events[0]
  const held = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0, ratio: 1, guardFloorDb: 0 }).events[0]
  assert.ok(held.gainDb > free.gainDb, `${held.gainDb} vs ${free.gainDb}`)
  assert.ok(held.heldDb > 0)
})

test('the raw stream is the trimmed one delayed by the constant latency', () => {
  const x = voiceWithS()
  const D = eventLatencySamples(SR)
  const raw = rawRender([x], SR, { voiceLevelDb: -25, thresholdDb: 0 }).channelData[0]
  const aligned = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0 }).channelData[0]
  for (let i = 0; i < x.length - D; i++) assert.equal(raw[i + D], aligned[i])
})

test('stereo: one linked gain on both channels', () => {
  const x = voiceWithS()
  const y = x.map(v => -0.5 * v)
  const { channelData } = processEventDeEsserBuffer([x, y], SR, { voiceLevelDb: -25, thresholdDb: 0 })
  for (let i = 0; i < x.length; i++) assert.ok(Math.abs(channelData[1][i] + 0.5 * channelData[0][i]) < 1e-6)
})

test('stereo: an "s" out of phase between the channels is still heard (energies sum, signs do not cancel)', () => {
  const x = voiceWithS()
  const opts = { voiceLevelDb: -25, thresholdDb: 0, ratio: 0.5 }
  const mono = processEventDeEsserBuffer([x], SR, opts).events
  const anti = processEventDeEsserBuffer([x, x.map(v => -v)], SR, opts)
  assert.equal(anti.events.length, 1)
  assert.equal(anti.events[0].gainDb, mono[0].gainDb)
  // and identical channels detect exactly as mono does
  const same = processEventDeEsserBuffer([x, x.slice()], SR, opts).events
  assert.deepEqual(same.map(e => [e.start, e.end, e.gainDb]), mono.map(e => [e.start, e.end, e.gainDb]))
})

test('a louder vowel straight after an "s" does not set that "s"\'s peak (the OFF debounce is not part of the event)', () => {
  const x = voiceWithS(0.5, 0.62, 0.25)
  let sPeak = 0
  for (let i = Math.round(0.5 * SR); i < Math.round(0.62 * SR); i++) sPeak = Math.max(sPeak, Math.abs(x[i]))
  // the vowel after the "s" comes in at twice the "s"'s peak
  for (let i = Math.round(0.62 * SR); i < x.length; i++) x[i] *= 2 * sPeak / 0.1
  const { events } = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, thresholdDb: 0, ratio: 0.5 })
  assert.equal(events.length, 1)
  assert.ok(events[0].peakDb <= 20 * Math.log10(sPeak) + 0.01, `event peak ${events[0].peakDb} dB vs the "s"'s ${20 * Math.log10(sPeak)}`)
})

test('the panel\'s Amount lowers EVENT\'s threshold as well as raising its ratio, as DYNAMIC\'s does', async () => {
  const { eventKernelParams, DE_ESSER_DEFAULTS, EVENT_AMOUNT_THRESHOLD_DROP_DB } = await import('../../src/audio/deEsserParams.js')
  const at = a => eventKernelParams({ ...DE_ESSER_DEFAULTS, mode: 'event', eventAmount: a, eventThreshold: 6 })
  assert.equal(at(0).thresholdDb, 6)
  assert.equal(at(0).ratio, 0)
  assert.ok(Math.abs(at(100).thresholdDb - (6 - EVENT_AMOUNT_THRESHOLD_DROP_DB)) < 1e-9)
  assert.equal(at(100).ratio, 1)
  // Monotone, and steepest at the bottom of the knob.
  const t = [0, 20, 40, 60, 80, 100].map(a => at(a).thresholdDb)
  for (let i = 1; i < t.length; i++) assert.ok(t[i] < t[i - 1])
  assert.ok(t[0] - t[1] > t[4] - t[5])
})
