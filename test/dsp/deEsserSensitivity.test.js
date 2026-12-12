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

/** Vowels with three "s" sounds of rising level. */
function voice(dur = 3) {
  const n = Math.round(dur * SR), x = new Float32Array(n), r = rng(11)
  const S = [[0.6, 0.72, 0.15], [1.4, 1.52, 0.3], [2.2, 2.32, 0.5]]
  let prev = 0
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const s = S.find(([a, b]) => t >= a && t < b)
    let v = 0
    if (!s) for (let h = 1; h <= 8; h++) v += 0.05 / h * Math.sin(2 * Math.PI * 180 * h * t)
    else {
      const u = (t - s[0]) / (s[1] - s[0])
      const w = r(); v = s[2] * Math.sin(Math.PI * u) ** 0.7 * (w - prev) * 0.5; prev = w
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

// ── The S-over-threshold meter's reports (takeS) ────────────────────────────
import { DeEsserKernel } from '../../src/audio/deEsserProcessor.js'
import { EventDeEsserKernel } from '../../src/audio/dsp/eventDeEsser.js'

function reports(mode, params) {
  const x = voice(), out = [new Float32Array(128)], got = []
  let k
  if (mode === 'dynamic') { k = new DeEsserKernel(SR); k.setParams(toKernelParams({ ...params, mode }), true) }
  else { k = new EventDeEsserKernel(SR, 1); k.setParams(eventKernelParams({ ...params, mode })) }
  const take = () => { const r = k.takeS(); if (r) for (let j = 0; j < r.length; j += 3) got.push({ over: r[j], cut: r[j + 1], held: r[j + 2] }) }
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
    // An S the meter shows over the line is one that was cut.
    for (const s of base) if (s.over > 1) assert.ok(s.cut > 0, JSON.stringify(s))
    const up = reports(mode, P({ advanced: true, sensitivity: 6 }))
    assert.equal(up.length, base.length)
    for (let i = 0; i < base.length; i++) {
      assert.ok(Math.abs(up[i].over - base[i].over) < 0.5, `over moved: ${base[i].over} → ${up[i].over}`)
      assert.ok(up[i].cut >= base[i].cut - 1e-6)
    }
  })
}
