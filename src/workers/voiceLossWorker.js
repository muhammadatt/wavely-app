/**
 * Spectral Denoise's voice-loss measurement (denoiserVoiceLoss.js), off the
 * main thread: ~0.3 s of kernel per 10 s sample, run on every settings rest.
 *
 * The sample stays here between measurements:
 *   { type: 'sample', samples: Float32Array (mono, transferred), sampleRate }
 *   { type: 'measure', seq, params }  →  { type: 'done', seq, result } | { type: 'error', seq, message }
 *
 * And the room's decay for the REVERB control (dsp/roomDecay.js), on its own
 * sample of the file, once per file version (~0.4 s per 20 s):
 *   { type: 'decay', seq, docId, revision, upstream, samples, sampleRate }  →  { type: 'decay', seq, docId, revision, upstream, result } (result null: too few decays)
 */

import { measureVoiceLoss } from '../audio/denoiserVoiceLoss.js'
import { estimateRoomDecay } from '../audio/dsp/roomDecay.js'

let samples = null
let sampleRate = 44100

self.onmessage = (e) => {
  const d = e.data
  if (d.type === 'sample') {
    samples = d.samples
    sampleRate = d.sampleRate
    return
  }
  if (d.type === 'decay') {
    let result = null
    try { result = estimateRoomDecay(d.samples, d.sampleRate) } catch (err) { console.error('Room decay failed:', err) }
    self.postMessage({ type: 'decay', seq: d.seq, docId: d.docId, revision: d.revision, upstream: d.upstream, result })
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
