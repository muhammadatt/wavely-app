import { test } from 'node:test'
import assert from 'node:assert/strict'
import { measureStatistics } from '../../src/audio/dsp/statistics.js'
import { ACX_LEVELS, COMPARE_OPTIONS, compareStatistics } from '../../src/audio/statisticsCompare.js'
import { targetById } from '../../src/audio/loudnessTargets.js'

const SR = 44100
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what ?? ''} ${a} vs ${b}`)
const lin = db => 10 ** (db / 20)

/** Deterministic Gaussian-ish noise at `db` RMS. */
function noise(n, db, seed = 1) {
  let s = seed
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1
  const out = Float32Array.from({ length: n }, rnd)
  const rms = Math.sqrt(out.reduce((a, x) => a + x * x, 0) / n)
  return out.map(x => (x / rms) * lin(db))
}
const tone = (n, amp, f = 220) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / SR))

/** 2 s of tone, a pause, 2 s of tone, over room noise. */
function voiceWithPause({ pauseS = 1, noiseDb = -65, muted = false } = {}) {
  const a = 2 * SR, p = Math.round(pauseS * SR)
  const x = noise(2 * a + p, noiseDb)
  const t = tone(a, 0.2)
  for (let i = 0; i < a; i++) { x[i] += t[i]; x[a + p + i] += t[i] }
  if (muted) x.fill(0, a, a + p)
  return x
}

test('RMS, peak and position of a plain tone', () => {
  const x = tone(SR, 0.5)
  x[30000] = -0.9
  const m = measureStatistics([x], SR)
  near(m.rmsDb, -9.03, 0.05, 'rms')
  near(m.peakDb, 20 * Math.log10(0.9), 0.001, 'peak')
  near(m.peakAtS, 30000 / SR, 1e-9, 'peak position')
  assert.ok(m.truePeakDb >= m.peakDb)
  assert.equal(m.clipped, 0)
  assert.equal(m.clipAtS, null)
})

test('the noise floor is the pause, and says where it is', () => {
  const m = measureStatistics([voiceWithPause()], SR)
  near(m.noiseFloorDb, -65, 0.3, 'floor')
  assert.ok(m.noiseFloorAtS >= 2 && m.noiseFloorAtS <= 2.5, `at ${m.noiseFloorAtS}`)
  assert.equal(m.noiseFloorUnclear, false)
  assert.equal(m.digitalSilenceS, 0)
})

test('a muted pause does not read as a quiet room', () => {
  const x = voiceWithPause({ pauseS: 3, muted: true })
  x.set(noise(SR, -50, 9), 2 * SR) // one second of the three still has room noise
  const m = measureStatistics([x], SR)
  near(m.noiseFloorDb, -50, 0.4, 'floor')
  near(m.digitalSilenceS, 2, 0.1, 'silence left out')
})

test('with every pause muted the quietest stretch is flagged, not judged', () => {
  const m = measureStatistics([voiceWithPause({ muted: true })], SR)
  assert.equal(m.noiseFloorUnclear, true)
  assert.equal(compareStatistics('acx', m, true).noise.result, null)
})

test('one silent channel is not digital silence', () => {
  const m = measureStatistics([voiceWithPause(), new Float32Array(5 * SR)], SR)
  assert.equal(m.digitalSilenceS, 0)
  near(m.noiseFloorDb, -68, 0.3, 'pooled over both channels')
  assert.equal(m.channels[1].rmsDb, -Infinity)
})

test('a file of digital silence, a very short one and an empty one', () => {
  const silent = measureStatistics([new Float32Array(SR)], SR)
  assert.equal(silent.noiseFloorDb, null)
  assert.equal(silent.noiseFloorUnclear, false)
  assert.equal(silent.peakAtS, null)
  for (const { value } of COMPARE_OPTIONS) {
    for (const c of Object.values(compareStatistics(value, silent, true))) assert.equal(c.result, null)
  }
  const short = measureStatistics([tone(1000, 0.1)], SR)
  assert.equal(short.noiseFloorDb, null)
  near(short.channels[0].loudestDb, short.rmsDb, 0.01, 'one block is the region')
  assert.equal(measureStatistics([new Float32Array(0)], SR), null)
})

test('clipped samples: 16-bit full scale either way, per channel', () => {
  const l = tone(SR, 0.5), r = tone(SR, 0.5)
  l[100] = 32767 / 32768; l[101] = -1; l[102] = 1.2
  l[103] = 32766 / 32768
  r[50] = -1
  const m = measureStatistics([l, r], SR)
  assert.deepEqual(m.channels.map(c => c.clipped), [3, 1])
  assert.equal(m.clipped, 4)
  near(m.clipAtS, 50 / SR, 1e-9)
})

test('DC offset is signed, and loudest / quietest 50 ms bracket the average', () => {
  const x = voiceWithPause().map(v => v - 0.01)
  const m = measureStatistics([x], SR)
  near(m.channels[0].dcOffset, -0.01, 2e-4)
  const c = measureStatistics([voiceWithPause()], SR).channels[0]
  assert.ok(c.quietestDb < c.rmsDb && c.rmsDb < c.loudestDb)
})

test('ACX verdicts: limits inclusive, judged on the printed figure', () => {
  assert.deepEqual(ACX_LEVELS, { rmsMinDb: -23, rmsMaxDb: -18, peakMaxDb: -3, noiseMaxDb: -60 })
  const v = (rmsDb, peakDb, noiseFloorDb, whole = true) =>
    compareStatistics('acx', { rmsDb, peakDb, noiseFloorDb, noiseFloorUnclear: false }, whole)
  const good = v(-18.04, -3, -59.96)
  assert.ok(good.rms.result.ok && good.peak.result.ok && good.noise.result.ok)
  const bad = v(-25.1, -0.5, -52)
  assert.equal(bad.rms.result.text, '2.1 dB too quiet')
  assert.equal(bad.peak.result.text, '2.5 dB too high')
  assert.equal(bad.noise.result.text, '8.0 dB too loud')
  assert.equal(v(-16, -4, -70).rms.result.text, '2.0 dB too loud')
  assert.equal(v(-16, -4, -70, false).rms.result, null, 'a selection is never judged')
})

test('Off comes first and says nothing', () => {
  assert.equal(COMPARE_OPTIONS[0].value, 'off')
  assert.deepEqual(compareStatistics('off', { lufs: -16 }, true), {})
  for (const o of COMPARE_OPTIONS.slice(1)) assert.ok(targetById(o.value), o.value)
})

test('the other targets state a distance, never a pass or a fail', () => {
  const at = (id, lufs, truePeakDb) => compareStatistics(id, { lufs, truePeakDb }, true)
  const p = at('podcast', -21.9, 0.1)
  assert.equal(p.lufs.result.text, '5.9 dB quieter')
  assert.equal(p.peak.result.text, 'True peak is 1.1 dB over')
  assert.equal(at('podcast', -16.4, -1).lufs.result.text, 'On target')
  assert.equal(at('podcast', -16.4, -1).peak.result.text, 'True peak is under it')
  assert.equal(at('spotify', -10, -2).lufs.result.text, '4.0 dB louder')
  for (const o of COMPARE_OPTIONS) {
    if (o.value === 'acx') continue
    for (const c of Object.values(at(o.value, -5, 1))) assert.equal(c.result.ok, null)
  }
})

test('the last 50 ms count when the region is not a whole number of blocks', () => {
  const sr = 48000
  const ms = v => Math.round(v * sr / 1000)
  const burst = i => 0.5 * Math.sin(2 * Math.PI * 1000 * i / sr)
  // 50 ms of silence, then 49 ms of tone: only a window on the end hears it.
  const loud = Float32Array.from({ length: ms(99) }, (_, i) => (i < ms(50) ? 0 : burst(i)))
  near(measureStatistics([loud], sr).channels[0].loudestDb, -9.12, 0.05, 'loudest')
  // A tone that drops for its last 49 ms: quieter there than in any whole block.
  const quiet = Float32Array.from({ length: ms(149) }, (_, i) => burst(i) * (i < ms(100) ? 1 : 0.01))
  assert.ok(measureStatistics([quiet], sr).channels[0].quietestDb < -20)
  // The same end muted is digital silence, and still left out.
  const muted = Float32Array.from({ length: ms(149) }, (_, i) => (i < ms(100) ? burst(i) : 0))
  near(measureStatistics([muted], sr).channels[0].quietestDb, -9.03, 0.05, 'muted end')
})
