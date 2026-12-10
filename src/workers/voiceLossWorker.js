/**
 * Spectral Denoise's voice-loss measurement (denoiserVoiceLoss.js), off the
 * main thread: ~0.3 s of kernel per 10 s sample, run on every settings rest.
 *
 * The sample stays here between measurements:
 *   { type: 'sample', samples: Float32Array (mono, transferred), sampleRate }
 *   { type: 'measure', seq, params }  →  { type: 'done', seq, result } | { type: 'error', seq, message }
 * result carries `voiceDb` too: the voice's level per display band (voiceSpectrumDb), the same for every measure of one sample.
 */

import { measureVoiceLoss, voiceSpectrumDb } from '../audio/denoiserVoiceLoss.js'

let samples = null
let sampleRate = 44100
/** The voice's level per display band: the file's, so once per sample. */
let voiceDb = null

self.onmessage = (e) => {
  const d = e.data
  if (d.type === 'sample') {
    samples = d.samples
    sampleRate = d.sampleRate
    voiceDb = voiceSpectrumDb(samples, sampleRate)
    return
  }
  if (d.type !== 'measure') return
  try {
    const result = samples ? { ...measureVoiceLoss(samples, sampleRate, d.params), voiceDb: voiceDb && voiceDb.slice() } : null
    self.postMessage({ type: 'done', seq: d.seq, result }, result ? [result.bandsDb.buffer] : [])
  } catch (err) {
    self.postMessage({ type: 'error', seq: d.seq, message: err?.message ?? String(err) })
  }
}
