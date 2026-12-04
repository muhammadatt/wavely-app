import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FET1176Kernel, processFET1176Buffer, releaseSecondsForDial, releaseDialForSeconds,
  effectiveReleaseSeconds, voiceReleaseFloorS, VOICE_RELEASE_FLOOR_CYCLES,
  VOICE_RELEASE_FLOOR_FALLBACK_DIAL,
} from '../../src/audio/fet1176Processor.js'
import { toKernelParams, FET1176_DEFAULTS, releaseFloorSFor } from '../../src/audio/effects/fet1176Params.js'
import { FET_PUNCH_PRESET_PLUGIN, FET_PUNCH_PRESETS } from '../../src/audio/pluginPresets/fetPunch.js'
import { getPluginPresetDef } from '../../src/audio/pluginPresets/store.js'

const SR = 48000

/** A low "voice": a 90 Hz glottal-ish pulse train with a syllabic envelope, 1.5 s. */
function lowVoice(f0 = 90, seconds = 1.5) {
  const n = Math.round(seconds * SR)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t) ** 2
    let s = 0
    for (let h = 1; h <= 12; h++) s += Math.sin(2 * Math.PI * f0 * h * t) / h
    x[i] = 0.25 * env * s
  }
  return x
}

function render(x, ui) {
  const p = { ...toKernelParams({ ...FET1176_DEFAULTS, ...ui }), oversample: false }
  return processFET1176Buffer([x], SR, p).channelData[0]
}

/** The kernel's gain curve, g(t), for `x` as the detector's input (run on a constant). */
function gainCurve(x, ui) {
  const k = new FET1176Kernel(SR)
  k.setParams({ ...toKernelParams({ ...FET1176_DEFAULTS, ...ui }), fetDrive: 0, oversample: false, outputGainDb: 0, ceilingDb: null })
  const g = new Float32Array(x.length)
  const ones = new Float32Array(128).fill(1)
  for (let o = 0; o < x.length; o += 128) {
    const len = Math.min(128, x.length - o)
    k.process([ones.subarray(0, len)], [g.subarray(o, o + len)], len, x.subarray(o, o + len))
  }
  return g
}

/** RMS of the gain's motion faster than the pitch-rate split (sample-to-sample over a ~2 ms span), dB. */
function rippleDb(g) {
  const span = Math.round(0.002 * SR)
  let s = 0
  for (let i = span; i < g.length; i++) { const d = Math.log(g[i] / g[i - span]); s += d * d }
  return 10 * Math.log10(s / (g.length - span))
}

test('the floor is 16 periods of the voice, dial 4 when unmeasured, clamped to the dial', () => {
  assert.equal(VOICE_RELEASE_FLOOR_CYCLES, 16)
  assert.equal(voiceReleaseFloorS(100), 0.16)
  assert.equal(voiceReleaseFloorS(null), releaseSecondsForDial(VOICE_RELEASE_FLOOR_FALLBACK_DIAL))
  assert.equal(voiceReleaseFloorS(0), releaseSecondsForDial(VOICE_RELEASE_FLOOR_FALLBACK_DIAL))
  assert.equal(voiceReleaseFloorS(5), releaseSecondsForDial(1)) // 3.2 s → the slowest dial
  assert.equal(voiceReleaseFloorS(5000), releaseSecondsForDial(7))
})

test('a floor only ever slows the release', () => {
  for (let d = 1; d <= 7; d++) {
    assert.equal(effectiveReleaseSeconds(d, 0), releaseSecondsForDial(d))
    assert.equal(effectiveReleaseSeconds(d, null), releaseSecondsForDial(d))
    assert.equal(effectiveReleaseSeconds(d, 0.18), Math.max(0.18, releaseSecondsForDial(d)))
    assert.ok(Math.abs(releaseDialForSeconds(releaseSecondsForDial(d)) - d) < 1e-9)
  }
})

test('VOICE maps to the kernel floor from the measured F0; off is no floor', () => {
  assert.equal(FET1176_DEFAULTS.voice, true)
  assert.equal(toKernelParams({ ...FET1176_DEFAULTS, voiceF0Hz: 89.5 }).releaseFloorS, 16 / 89.5)
  assert.equal(toKernelParams({ ...FET1176_DEFAULTS }).releaseFloorS, releaseSecondsForDial(4))
  assert.equal(toKernelParams({ ...FET1176_DEFAULTS, voice: false, voiceF0Hz: 89.5 }).releaseFloorS, 0)
  assert.equal(releaseFloorSFor({ voice: false }), 0)
})

test('VOICE off renders bit-identically to the kernel with no floor', () => {
  const x = lowVoice()
  const ui = { release: 7, attack: 4, inputDrive: 60 }
  const off = render(x, { ...ui, voice: false })
  const k = { ...toKernelParams({ ...FET1176_DEFAULTS, ...ui }), oversample: false }
  delete k.releaseFloorS
  const bare = processFET1176Buffer([x], SR, k).channelData[0]
  assert.deepEqual(off, bare)
})

test('above the floor the dial is untouched; below it the dial renders as the floor', () => {
  const x = lowVoice()
  // A floor at dial 4's time: dial 3 (slower) is unchanged, dial 7 renders as dial 4.
  const floorF0 = VOICE_RELEASE_FLOOR_CYCLES / releaseSecondsForDial(4)
  assert.deepEqual(render(x, { release: 3, voiceF0Hz: floorF0 }), render(x, { release: 3, voice: false }))
  assert.deepEqual(render(x, { release: 7, voiceF0Hz: floorF0 }), render(x, { release: 4, voice: false }))
})

test('on a low voice, VOICE takes the pitch-rate ripple out of a fast release', () => {
  const x = lowVoice(90)
  const fast = rippleDb(gainCurve(x, { release: 7, inputDrive: 60, voice: false }))
  const voiced = rippleDb(gainCurve(x, { release: 7, inputDrive: 60, voiceF0Hz: 90 }))
  assert.ok(voiced < fast - 6, `ripple ${fast.toFixed(1)} → ${voiced.toFixed(1)} dB`)
})

test('presets store VOICE; absent (saved before it existed) means off', () => {
  const byName = Object.fromEntries(FET_PUNCH_PRESETS.map(p => [p.name, p.params.voice]))
  assert.deepEqual(byName, {
    'Vocal Punch': true,
    'Consonant Control': true,
    'Gentle Ride': true,
    'Parallel Thickener': false,
    'All Buttons In': false,
  })
  const { normalize } = getPluginPresetDef(FET_PUNCH_PRESET_PLUGIN)
  assert.equal(normalize({}).voice, false)
  assert.equal(normalize({ voice: true }).voice, true)
})
