import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FET1176Kernel, processFET1176Buffer, releaseSecondsForDial, releaseDialForSeconds,
  autoReleaseSeconds, autoReleaseDial, AUTO_RELEASE_CYCLES, AUTO_RELEASE_FALLBACK_DIAL,
} from '../../src/audio/fet1176Processor.js'
import { toKernelParams, FET1176_DEFAULTS, releaseDialFor } from '../../src/audio/effects/fet1176Params.js'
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

test('AUTO is 16 periods of the voice, dial 4 when unmeasured, clamped to the dial', () => {
  assert.equal(AUTO_RELEASE_CYCLES, 16)
  assert.equal(autoReleaseSeconds(100), 0.16)
  assert.equal(autoReleaseSeconds(null), releaseSecondsForDial(AUTO_RELEASE_FALLBACK_DIAL))
  assert.equal(autoReleaseSeconds(0), releaseSecondsForDial(AUTO_RELEASE_FALLBACK_DIAL))
  assert.equal(autoReleaseSeconds(5), releaseSecondsForDial(1)) // 3.2 s → the slowest dial
  assert.equal(autoReleaseSeconds(5000), releaseSecondsForDial(7))
})

test('the dial law inverts exactly, so AUTO\'s dial runs AUTO\'s time', () => {
  for (let d = 1; d <= 7; d += 0.25) {
    assert.ok(Math.abs(releaseDialForSeconds(releaseSecondsForDial(d)) - d) < 1e-9)
  }
  assert.ok(Math.abs(releaseSecondsForDial(autoReleaseDial(89.5)) - 16 / 89.5) < 1e-12)
  assert.equal(autoReleaseDial(null), AUTO_RELEASE_FALLBACK_DIAL)
})

test('AUTO sets the kernel dial from the measured F0; off passes the dial through', () => {
  assert.equal(FET1176_DEFAULTS.releaseAuto, true)
  assert.equal(toKernelParams({ ...FET1176_DEFAULTS, release: 7, voiceF0Hz: 89.5 }).release, autoReleaseDial(89.5))
  assert.equal(toKernelParams({ ...FET1176_DEFAULTS, release: 7 }).release, AUTO_RELEASE_FALLBACK_DIAL)
  assert.equal(toKernelParams({ ...FET1176_DEFAULTS, releaseAuto: false, release: 7, voiceF0Hz: 89.5 }).release, 7)
  assert.equal(releaseDialFor({ releaseAuto: false, release: 2 }), 2)
})

test('AUTO renders exactly as the dial at its position (the kernel has no AUTO of its own)', () => {
  const x = lowVoice()
  const f0 = AUTO_RELEASE_CYCLES / releaseSecondsForDial(4) // AUTO lands on dial 4
  assert.deepEqual(render(x, { release: 7, voiceF0Hz: f0 }), render(x, { release: 4, releaseAuto: false }))
})

test('on a low voice, AUTO takes the pitch-rate ripple out of a fast release', () => {
  const x = lowVoice(90)
  const fast = rippleDb(gainCurve(x, { release: 7, inputDrive: 60, releaseAuto: false }))
  const auto = rippleDb(gainCurve(x, { release: 7, inputDrive: 60, voiceF0Hz: 90 }))
  assert.ok(auto < fast - 6, `ripple ${fast.toFixed(1)} → ${auto.toFixed(1)} dB`)
})

test('presets store AUTO with the dial canonicalised; absent (saved before it existed) means off', () => {
  const byName = Object.fromEntries(FET_PUNCH_PRESETS.map(p => [p.name, p.params.releaseAuto]))
  assert.deepEqual(byName, {
    'Vocal Punch': false,
    'Consonant Control': true,
    'Gentle Ride': false,
    'Parallel Thickener': false,
    'All Buttons In': false,
  })
  const { normalize } = getPluginPresetDef(FET_PUNCH_PRESET_PLUGIN)
  assert.equal(normalize({}).releaseAuto, false)
  assert.equal(normalize({ release: 2 }).release, 2)
  assert.deepEqual([normalize({ releaseAuto: true, release: 5.7 }).releaseAuto, normalize({ releaseAuto: true, release: 5.7 }).release], [true, 4])
})

test('every param the panel pushes reaches the live node (setParam gates on `name in params`)', async () => {
  // The effect module imports a Vite worklet URL, so read the source: the
  // seeded keys plus the defaults must cover currentParams(), or a push of a
  // measured key (voiceF0Hz: AUTO release) is dropped and preview runs dial 4.
  const { readFileSync } = await import('node:fs')
  const fx = readFileSync(new URL('../../src/audio/effects/fet1176Compressor.js', import.meta.url), 'utf8')
  const seedLine = fx.match(/let params = \{ \.\.\.FET1176_DEFAULTS,([^}]*)\}/)
  assert.ok(seedLine, 'seeded params line not found')
  const seeded = new Set([...seedLine[1].matchAll(/(\w+):/g)].map(m => m[1]))
  const ui = readFileSync(new URL('../../src/composables/useFET1176.js', import.meta.url), 'utf8')
  const body = ui.match(/function currentParams\(\) \{\s*return \{([\s\S]*?)\n {4}\}/)[1]
  const pushed = [...body.matchAll(/^\s+(\w+):/gm)].map(m => m[1])
  assert.ok(pushed.includes('voiceF0Hz'))
  for (const k of pushed) assert.ok(k in FET1176_DEFAULTS || seeded.has(k), `${k} is pushed but never seeded`)
})
