/** The Spectrum Analyzer's SELECTION source: the average spectrum of a region. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { averageSpectrum } from '../../src/audio/dsp/averageSpectrum.js'

const SR = 48000
const N = 4096
/** A sine on an exact bin, so the reading does not depend on where it falls between two. */
function sine(bin, seconds, amp = 1) {
  const out = new Float32Array(Math.round(seconds * SR))
  const w = (2 * Math.PI * bin) / N
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin(w * i)
  return out
}
const loudest = db => db.reduce((best, v, k) => (v > db[best] ? k : best), 0)

test('a full-scale sine reads where an AnalyserNode puts it', () => {
  const s = averageSpectrum([sine(100, 2)], SR, N)
  assert.equal(s.db.length, N / 2)
  assert.equal(s.binWidthHz, SR / N)
  assert.equal(loudest(s.db), 100)
  // Blackman's coherent gain is 0.42: 20·log10(0.42 / 2).
  assert.ok(Math.abs(s.db[100] - -13.56) < 0.05, `read ${s.db[100]}`)
  // A steady tone: the loudest frame is every frame.
  assert.ok(Math.abs(s.peakDb[100] - s.db[100]) < 0.01)
  assert.ok(s.db[1000] < -120, 'nothing far from the tone')
})

test('a brief tone is buried in the average and kept on the peak line', () => {
  const x = new Float32Array(SR * 4)
  x.set(sine(300, 0.2, 0.5), SR * 2)
  const s = averageSpectrum([x], SR, N)
  assert.ok(s.peakDb[300] > -21 && s.peakDb[300] < -19, `peak ${s.peakDb[300]}`)
  assert.ok(s.db[300] < s.peakDb[300] - 10, `average ${s.db[300]}`)
})

test('stereo is read as the mean of its channels', () => {
  const l = sine(100, 1)
  const out = averageSpectrum([l, new Float32Array(l.length)], SR, N)
  assert.ok(Math.abs(out.db[100] - (-13.56 - 6.02)) < 0.05)
  const inverted = l.map(v => -v)
  assert.ok(averageSpectrum([l, inverted], SR, N).db[100] < -190, 'out of phase cancels, as it does live')
})

test('a region shorter than one frame is still measured, and none is silence', () => {
  const short = averageSpectrum([sine(100, 0.02)], SR, N)
  assert.equal(short.frames, 1)
  assert.equal(loudest(short.db), 100)
  const none = averageSpectrum([new Float32Array(0)], SR, N)
  assert.equal(none.frames, 0)
  assert.ok(none.db.every(v => v === -200))
})

test('a sound in the last samples, past the hop grid, is still measured', () => {
  // One whole frame, then 1000 samples the half-frame grid does not reach.
  const x = new Float32Array(N + 1000)
  const tone = sine(100, 1)
  x.set(tone.subarray(0, 1000), N)
  const s = averageSpectrum([x], SR, N)
  assert.equal(s.frames, 2)
  assert.ok(s.peakDb[100] > -60, `peak ${s.peakDb[100]}`)
  // A region that ends on the grid gets no extra frame.
  assert.equal(averageSpectrum([new Float32Array(N + N / 2)], SR, N).frames, 2)
})
