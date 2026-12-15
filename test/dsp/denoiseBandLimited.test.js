/**
 * Spectral Denoise on a BAND-LIMITED source (a 32 kHz MP3 played at 44.1 or
 * 48 kHz: nothing in the top band). With ECHO on, the local-SNR sums near
 * Nyquist are differences of large prefix sums over values ~1e-14, which can
 * cancel to zero or below; the log of that was NaN, the NaN reached the gain
 * and the smoothing state, and every sample after it was NaN — in the preview
 * and in what Apply wrote. Found on the owner's Viking Tales clip.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { processDenoiserBuffer } from '../../src/audio/denoiserProcessor.js'
import { learnNoiseProfile } from '../../src/audio/dsp/spectralDenoise.js'
import { getFFT } from '../../src/audio/dsp/fft.js'

const SR = 44100

function rng(seed) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1 }
}

/** Zero everything above `hz` (one FFT over the whole buffer). */
function bandLimit(x, hz) {
  let size = 1
  while (size < x.length) size *= 2
  const fft = getFFT(size)
  const bins = size / 2 + 1
  const a = new Float64Array(size); a.set(x)
  const re = new Float64Array(bins); const im = new Float64Array(bins)
  fft.rfft(a, re, im)
  for (let k = Math.ceil((hz * size) / SR); k < bins; k++) { re[k] = 0; im[k] = 0 }
  fft.irfft(re, im, a)
  return Float32Array.from(a.subarray(0, x.length))
}

/** Loud low voiced syllables over a faint hiss, all under 16 kHz. */
function source(seconds = 12) {
  const n = Math.round(seconds * SR)
  const r = rng(11)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / SR
    let v = 0.002 * r()
    if (t > 1 && t % 0.8 < 0.35) for (let h = 1; h <= 12; h++) v += (0.5 * Math.sin(2 * Math.PI * 110 * h * t + h)) / h
    x[i] = v
  }
  return bandLimit(x, 16000)
}

for (const noiseMode of ['learned', 'adaptive']) {
  test(`ECHO on a band-limited source stays finite (${noiseMode})`, () => {
    const x = source()
    const profile = learnNoiseProfile(x).profile
    for (const p of [{ reverbAmount: 50 }, { reverbAmount: 100, reductionDb: 30 }, { reverbAmount: 50, distanceMix: 1 }]) {
      const y = processDenoiserBuffer([x], SR, { profile, noiseMode, reductionDb: 18, reverbDecayS: 0.34, ...p }).channelData[0]
      const bad = y.findIndex(v => !Number.isFinite(v))
      assert.equal(bad, -1, `${JSON.stringify(p)}: non-finite from ${(bad / SR).toFixed(2)} s`)
    }
  })
}
