/**
 * Spectral Denoise's voice-loss measurement (denoiserVoiceLoss.js), off the
 * main thread: ~0.3 s of kernel per 10 s sample, run on every settings rest.
 *
 * The sample stays here between measurements:
 *   { type: 'sample', samples: Float32Array (mono, transferred), sampleRate }
 *   { type: 'measure', seq, params }  →  { type: 'done', seq, result } | { type: 'error', seq, message }
 */

import { measureVoiceLoss } from '../audio/denoiserVoiceLoss.js'

let samples = null
let sampleRate = 44100

self.onmessage = (e) => {
  const d = e.data
  if (d.type === 'sample') {
    samples = d.samples
    sampleRate = d.sampleRate
    return
  }
  if (d.type !== 'measure') return
  try {
    const result = samples ? measureVoiceLoss(samples, sampleRate, d.params) : null
    self.postMessage({ type: 'done', seq: d.seq, result }, result ? [result.bandsDb.buffer] : [])
  } catch (err) {
    self.postMessage({ type: 'error', seq: d.seq, message: err?.message ?? String(err) })
  }
}
