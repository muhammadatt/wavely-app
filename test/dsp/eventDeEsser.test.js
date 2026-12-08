/**
 * Run with:  npm test
 *
 * The prototype event de-esser's one promise: an "s" comes out as a scaled
 * copy of itself — one gain across the event, fades outside it — and nothing
 * else is touched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { processEventDeEsserBuffer } from '../../src/audio/dsp/eventDeEsser.js'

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
  for (const mode of ['wide', 'split']) {
    const { channelData, events } = processEventDeEsserBuffer([x], SR, { mode, voiceLevelDb: -23 })
    assert.equal(events.length, 0)
    assert.deepEqual(channelData[0], x)
  }
})

test('one gain across the "s": out / in is constant inside the event', () => {
  const x = voiceWithS()
  const { channelData, events } = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, ratio: 0.5, maxCutDb: 12 })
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
  const wide = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25 })
  const split = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, mode: 'split', splitHz: 2500 })
  assert.equal(split.events.length, 1)
  // split takes less energy out of the "s" than wide (its low part stays) but still cuts
  const e = (y) => { let s = 0; for (let i = Math.round(0.5 * SR); i < Math.round(0.62 * SR); i++) s += y[i] ** 2; return s }
  assert.ok(e(split.channelData[0]) < e(x) && e(split.channelData[0]) >= e(wide.channelData[0]))
})

test('an event longer than the lookahead is committed early and held', () => {
  const x = voiceWithS(0.3, 0.75, 0.5, 1.2)
  const { events, forced } = processEventDeEsserBuffer([x], SR, { voiceLevelDb: -25, lookaheadMs: 100 })
  assert.equal(forced, 1)
  assert.ok(events[0].end > events[0].start + 0.3 * SR)
})
