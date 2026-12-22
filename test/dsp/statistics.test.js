import { test } from 'node:test'
import assert from 'node:assert/strict'
import { measureStatistics } from '../../src/audio/dsp/statistics.js'
import { acxVerdicts, ACX_LEVELS } from '../../src/audio/acxLevels.js'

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
  assert.equal(acxVerdicts(m).noise, null)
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
  assert.deepEqual(acxVerdicts(silent), { rms: null, peak: null, noise: null })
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
  const v = (rmsDb, peakDb, noiseFloorDb) => acxVerdicts({ rmsDb, peakDb, noiseFloorDb, noiseFloorUnclear: false })
  const good = v(-18.04, -3, -59.96)
  assert.ok(good.rms.ok && good.peak.ok && good.noise.ok)
  const bad = v(-25.1, -0.5, -52)
  assert.equal(bad.rms.text, '2.1 dB too quiet')
  assert.equal(bad.peak.text, '2.5 dB too high')
  assert.equal(bad.noise.text, '8.0 dB too loud')
  assert.equal(v(-16, -4, -70).rms.text, '2.0 dB too loud')
})
