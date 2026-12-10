import { test } from 'node:test'
import assert from 'node:assert/strict'
import { measureVoiceLoss } from '../../src/audio/denoiserVoiceLoss.js'
import { learnNoiseProfile, DENOISE_DISPLAY_BANDS } from '../../src/audio/dsp/spectralDenoise.js'

const SR = 44100
// Noise, and syllables whose harmonics decay into it: the quiet tails are
// what a high Sensitivity eats into.
function clip() {
  const n = SR * 8
  const x = new Float32Array(n)
  let s = 7
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1 }
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const ph = t % 1
    const env = ph < 0.7 ? Math.exp(-ph * 9) : 0
    let v = 0
    for (let h = 1; h < 40; h++) v += Math.sin(2 * Math.PI * 160 * h * t) / h
    x[i] = 0.004 * rnd() + 0.08 * env * v
  }
  const noise = x.slice(Math.round(SR * 0.75), Math.round(SR * 0.98))
  return { x, profile: learnNoiseProfile(noise, { mode: 'all', sampleRate: SR }).profile }
}

const run = (c, over) => measureVoiceLoss(c.x, SR, {
  profile: c.profile, noiseMode: 'learned', reductionDb: 20, thresholdDb: 3, smoothing: 50, ...over,
})

test('voice loss: none at Reduction 0, and it grows with Sensitivity', () => {
  const c = clip()
  assert.equal(run(c, { reductionDb: 0 }).totalDb, 0)
  const lo = run(c, { thresholdDb: -6 }).totalDb
  const mid = run(c, { thresholdDb: 3 }).totalDb
  const hi = run(c, { thresholdDb: 12 }).totalDb
  assert.ok(lo < mid && mid < hi, `${lo} < ${mid} < ${hi}`)
  assert.ok(hi > 0.5, `a high Sensitivity eats into the tails (${hi})`)
})

test('voice loss: per band, NaN where there is no voice', () => {
  const c = clip()
  const { bandsDb } = run(c, { thresholdDb: 12 })
  assert.equal(bandsDb.length, DENOISE_DISPLAY_BANDS)
  assert.ok(Array.from(bandsDb).some(v => Number.isNaN(v)), 'bands above the harmonics hold no voice')
  assert.ok(Array.from(bandsDb).some(v => v > 0))
})

test('voice loss: steady noise alone reads as no voice, not as a cut', () => {
  // Its rare outliers over the margin once read as a 14 dB "cut".
  let s = 11
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1 }
  const x = new Float32Array(SR * 8)
  for (let i = 0; i < x.length; i++) x[i] = 0.004 * rnd()
  const profile = learnNoiseProfile(x.slice(0, SR), { mode: 'all', sampleRate: SR }).profile
  const r = measureVoiceLoss(x, SR, { profile, noiseMode: 'learned', reductionDb: 20, thresholdDb: 3, smoothing: 50 })
  assert.equal(r.totalDb, null)
})

test('voiceSpectrumDb: a tone peaks in its own band, silence and short samples read null', async () => {
  const { voiceSpectrumDb } = await import('../../src/audio/denoiserVoiceLoss.js')
  const { displayBandMap, DENOISE_FFT_SIZE } = await import('../../src/audio/dsp/spectralDenoise.js')
  const sr = 44100
  const n = sr * 2
  const tone = new Float32Array(n)
  for (let i = 0; i < n; i++) tone[i] = 0.3 * Math.sin((2 * Math.PI * 1000 * i) / sr)
  const db = voiceSpectrumDb(tone, sr)
  let best = 0
  for (let b = 1; b < db.length; b++) if (db[b] > db[best]) best = b
  const band1k = displayBandMap(sr)[Math.round((1000 * DENOISE_FFT_SIZE) / sr)]
  assert.ok(Math.abs(best - band1k) <= 1, `peak band ${best}, 1 kHz is band ${band1k}`)
  assert.equal(voiceSpectrumDb(new Float32Array(n), sr), null)
  assert.equal(voiceSpectrumDb(new Float32Array(1000), sr), null)
})
