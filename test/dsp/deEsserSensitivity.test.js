/**
 * Run with:  npm test
 *
 * The De-Esser's advanced Sensitivity: an offset on the threshold Amount sets,
 * in both modes, acting only while Advanced is on. Off (or 0 dB) it renders
 * what ships, bit for bit; up it cuts more, down it cuts less.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { processDeEsserBuffer } from '../../src/audio/deEsserProcessor.js'
import { renderEventDeEsserAligned } from '../../src/audio/dsp/eventDeEsser.js'
import {
  DE_ESSER_DEFAULTS, SENSITIVITY_MAX_DB, sensitivityDbOf, toKernelParams, eventKernelParams,
} from '../../src/audio/deEsserParams.js'
import { DE_ESSER_PRESETS, normalizeDeEsserPreset } from '../../src/audio/pluginPresets/deEsser.js'

const SR = 44100

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1 }

/**
 * Noise in about 4–10 kHz, where real sibilance sits: two Butterworth sections
 * each way, scaled to RMS 0.41 (the level the S's were tuned at). It must stay
 * under the De-Esser's shipping HIGH (12 kHz): a test S whose energy lies
 * above it is not an S to the detector, which is the setting doing its job.
 */
function sibilantNoise(n, seed) {
  const r = rng(seed), x = new Float64Array(n)
  for (let i = 0; i < n; i++) x[i] = r()
  const sections = [['hp', 4000, 0.5412], ['hp', 4000, 1.3066], ['lp', 10000, 0.5412], ['lp', 10000, 1.3066]]
  for (const [type, f0, q] of sections) {
    const w = 2 * Math.PI * f0 / SR, cw = Math.cos(w), al = Math.sin(w) / (2 * q), a0 = 1 + al
    const hp = type === 'hp'
    const b0 = (hp ? 1 + cw : 1 - cw) / 2 / a0, b1 = (hp ? -(1 + cw) : 1 - cw) / a0, a1 = -2 * cw / a0, a2 = (1 - al) / a0
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0
    for (let i = 0; i < n; i++) {
      const y = b0 * x[i] + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2
      x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = y
    }
  }
  let e = 0
  for (let i = 0; i < n; i++) e += x[i] * x[i]
  const k = 0.41 / Math.sqrt(e / n)
  for (let i = 0; i < n; i++) x[i] *= k
  return x
}

/** Vowels with three "s" sounds of rising level. */
function voice(dur = 3) {
  const n = Math.round(dur * SR), x = new Float32Array(n), noise = sibilantNoise(n, 11)
  const S = [[0.6, 0.72, 0.15], [1.4, 1.52, 0.3], [2.2, 2.32, 0.5]]
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const s = S.find(([a, b]) => t >= a && t < b)
    let v = 0
    if (!s) for (let h = 1; h <= 8; h++) v += 0.05 / h * Math.sin(2 * Math.PI * 180 * h * t)
    else {
      const u = (t - s[0]) / (s[1] - s[0])
      v = s[2] * Math.sin(Math.PI * u) ** 0.7 * noise[i]
    }
    x[i] = v
  }
  return x
}

const energy = ch => { assert.ok(ch?.length > 0); return ch.reduce((a, v) => a + v * v, 0) }
const P = (extra = {}) => ({ ...DE_ESSER_DEFAULTS, guard: 0, ...extra })

function dynamic(params) {
  return processDeEsserBuffer([voice()], SR, toKernelParams({ ...params, mode: 'dynamic' })).channelData[0]
}
function event(params) {
  return renderEventDeEsserAligned([voice()], SR, eventKernelParams({ ...params, mode: 'event' })).channelData[0]
}

test('sensitivityDbOf: 0 unless Advanced is on, clamped to the range', () => {
  assert.equal(sensitivityDbOf({ sensitivity: 6 }), 0)
  assert.equal(sensitivityDbOf({ advanced: false, sensitivity: 6 }), 0)
  assert.equal(sensitivityDbOf({ advanced: true, sensitivity: 6 }), 6)
  assert.equal(sensitivityDbOf({ advanced: true, sensitivity: 99 }), SENSITIVITY_MAX_DB)
  assert.equal(sensitivityDbOf({ advanced: true, sensitivity: -99 }), -SENSITIVITY_MAX_DB)
  assert.equal(DE_ESSER_DEFAULTS.advanced, false)
  assert.equal(DE_ESSER_DEFAULTS.sensitivity, 0)
})

for (const [name, render] of [['DYNAMIC', dynamic], ['EVENT', event]]) {
  test(`${name}: Advanced off ignores the knob, and 0 dB is what ships, bit for bit`, () => {
    const ship = render(P())
    assert.deepEqual(render(P({ advanced: false, sensitivity: 12 })), ship)
    assert.deepEqual(render(P({ advanced: true, sensitivity: 0 })), ship)
  })

  test(`${name}: up cuts more, down cuts less`, () => {
    const amount = name === 'EVENT' ? { eventAmount: 40 } : { duck: 20, amount: 10 }
    const ship = energy(render(P(amount)))
    const up = energy(render(P({ ...amount, advanced: true, sensitivity: 12 })))
    const down = energy(render(P({ ...amount, advanced: true, sensitivity: -12 })))
    assert.ok(up < ship, `${name} +12 dB: ${up} not below ${ship}`)
    assert.ok(down > ship, `${name} −12 dB: ${down} not above ${ship}`)
  })
}

test('presets carry Advanced and Sensitivity; an old preset reads as off, 0 dB', () => {
  const def = DE_ESSER_PRESETS.find(p => p.id === 'factory:default')
  assert.equal(def.params.advanced, false)
  assert.equal(def.params.sensitivity, 0)
  const old = normalizeDeEsserPreset({ duck: 40, amount: 20 })
  assert.equal(old.advanced, false)
  assert.equal(old.sensitivity, 0)
  const hot = normalizeDeEsserPreset({ advanced: true, sensitivity: 40 })
  assert.equal(hot.advanced, true)
  assert.equal(hot.sensitivity, SENSITIVITY_MAX_DB)
})

// ── The threshold display's reports: each S (takeS) and the detector (det) ──
import { DeEsserKernel } from '../../src/audio/deEsserProcessor.js'
import { EventDeEsserKernel } from '../../src/audio/dsp/eventDeEsser.js'

function kernel(mode, params) {
  if (mode === 'dynamic') { const k = new DeEsserKernel(SR); k.setParams(toKernelParams({ ...params, mode }), true); return k }
  const k = new EventDeEsserKernel(SR, 1); k.setParams(eventKernelParams({ ...params, mode })); return k
}

function reports(mode, params) {
  const x = voice(), out = [new Float32Array(128)], got = []
  const k = kernel(mode, params)
  const take = () => { const r = k.takeS(); if (r) for (let j = 0; j < r.length; j += 4) got.push({ over: r[j], cut: r[j + 1], held: r[j + 2], lvl: r[j + 3] }) }
  for (let i = 0; i + 128 <= x.length; i += 128) { k.process([x.subarray(i, i + 128)], out, 128); take() }
  // Flush what is still pending past the end: EVENT reports an S once it has played.
  const z = new Float32Array(128)
  for (let i = 0; i < SR / 128; i++) { k.process([z], out, 128); take() }
  return got
}

for (const mode of ['dynamic', 'event']) {
  test(`${mode}: each S is reported once, louder S's further over, and Sensitivity moves the cut, not the reading`, () => {
    const base = reports(mode, P())
    assert.equal(base.length, 3, JSON.stringify(base))
    assert.ok(base[0].over < base[1].over && base[1].over < base[2].over, JSON.stringify(base))
    assert.ok(base[0].lvl < base[1].lvl && base[1].lvl < base[2].lvl, JSON.stringify(base))
    for (const s of base) assert.ok(Number.isFinite(s.lvl) && s.lvl > -40 && s.lvl < 40, JSON.stringify(s))
    // An S the meter shows over the line is one that was cut.
    for (const s of base) if (s.over > 1) assert.ok(s.cut > 0, JSON.stringify(s))
    const up = reports(mode, P({ advanced: true, sensitivity: 6 }))
    assert.equal(up.length, base.length)
    for (let i = 0; i < base.length; i++) {
      assert.ok(Math.abs(up[i].over - base[i].over) < 0.5, `over moved: ${base[i].over} → ${up[i].over}`)
      assert.ok(Math.abs(up[i].lvl - base[i].lvl) < 0.5, `lvl moved: ${base[i].lvl} → ${up[i].lvl}`)
      assert.ok(up[i].cut >= base[i].cut - 1e-6)
    }
  })
}

/** The detector's readings `{ lvl, thr, sib }` as the panel gets them, one per post. */
function detReadings(mode, params) {
  const x = voice(), out = [new Float32Array(128)], got = []
  const k = kernel(mode, params)
  let blocks = 0
  for (let i = 0; i + 128 <= x.length; i += 128) {
    k.process([x.subarray(i, i + 128)], out, 128)
    if (mode === 'dynamic') { const m = k.takeMeter(); if (m?.det) got.push(m.det) }
    else if (++blocks % 12 === 0) got.push(k.takeDet())
  }
  return got
}
const median = a => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1] }

for (const mode of ['dynamic', 'event']) {
  test(`${mode}: the detector reading crosses the threshold on an S, and the threshold moves with Sensitivity`, () => {
    const base = detReadings(mode, P())
    assert.ok(base.length > 20)
    assert.ok(base.some(d => d.sib && d.lvl > d.thr), 'no S crossed the line')
    assert.ok(base.some(d => d.lvl < d.thr), 'nothing sat under the line')
    // Up to the panel's threshold axis: the S's reach the levels takeS reports.
    const sMax = Math.max(...reports(mode, P()).map(s => s.lvl))
    assert.ok(Math.max(...base.map(d => d.lvl)) > sMax - 3)
    const up = detReadings(mode, P({ advanced: true, sensitivity: 6 }))
    const shift = median(up.map(d => d.thr)) - median(base.map(d => d.thr))
    assert.ok(Math.abs(shift + 6) < 1, `threshold moved ${shift} dB for Sensitivity +6`)
    // …and the reading did not.
    assert.ok(Math.abs(median(up.map(d => d.lvl).filter(v => v > -200)) - median(base.map(d => d.lvl).filter(v => v > -200))) < 0.5)
  })
}
