/**
 * A second thread for a streamed import's resampling. Converting the sample
 * rate is most of what such an import costs, and each channel's resampler is
 * independent of the others, so the import worker keeps half the channels and
 * hands the rest to a helper worker (workers/resampleWorker.js), block by
 * block: both run at once, and the samples are the ones one thread makes.
 *
 *   → { type: 'init', fromRate, toRate, channels }     ← { type: 'ready' }
 *   → { type: 'process', blocks }  (transferred)       ← { type: 'out', blocks }  (transferred)
 *   → { type: 'flush' }                                ← { type: 'out', blocks }
 *                                                      ← { type: 'error', message }
 *
 * One request is in flight at a time, so the replies need no ids.
 */
import { createResampler } from '../dsp/resample.js'

/** How long a helper may take to say it is ready before the import goes on without it. */
const READY_TIMEOUT_MS = 4000

/** The helper's end. */
export function serveResample(scope) {
  let resamplers = []
  scope.onmessage = (e) => {
    const msg = e.data
    try {
      if (msg.type === 'init') {
        resamplers = Array.from({ length: msg.channels }, () => createResampler(msg.fromRate, msg.toRate))
        scope.postMessage({ type: 'ready' })
      } else if (msg.type === 'process' || msg.type === 'flush') {
        const blocks = msg.type === 'flush'
          ? resamplers.map(r => r.flush())
          : msg.blocks.map((d, c) => resamplers[c].process(d))
        scope.postMessage({ type: 'out', blocks }, blocks.map(d => d.buffer))
      }
    } catch (err) {
      scope.postMessage({ type: 'error', message: String(err?.message ?? err) })
    }
  }
}

/**
 * Start a helper for `channels` channels. Resolves null when no helper can be
 * had (no nested workers, its script failing to load, no answer in time): the
 * caller then resamples everything itself.
 *
 * Once it is ready a failure cannot be recovered from (its resamplers hold
 * the stream's state), so `process` / `flush` reject and the import fails.
 *
 * @param {() => Worker} createWorker
 * @returns {Promise<null | { process(blocks: Float32Array[]): Promise<Float32Array[]>, flush(): Promise<Float32Array[]>, close(): void }>}
 */
export function openResampleHelper(createWorker, { fromRate, toRate, channels, timeoutMs = READY_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let worker
    try { worker = createWorker() } catch { return resolve(null) }
    if (!worker) return resolve(null)
    let ready = false
    let waiting = null
    let failed = null
    const close = () => { try { worker.terminate?.() } catch { /* already gone */ } }
    const giveUp = () => { if (!ready) { ready = true; clearTimeout(timer); close(); resolve(null) } }
    const fail = (message) => {
      if (!ready) return giveUp()
      failed = new Error(`The resampling helper failed: ${message}`)
      const w = waiting
      waiting = null
      w?.reject(failed)
    }
    const ask = (msg, transfer) => new Promise((res, rej) => {
      if (failed) return rej(failed)
      waiting = { resolve: res, reject: rej }
      worker.postMessage(msg, transfer)
    })
    const timer = setTimeout(giveUp, timeoutMs)
    worker.onerror = (err) => { err?.preventDefault?.(); fail(String(err?.message ?? 'worker error')) }
    worker.onmessage = (e) => {
      const msg = e.data
      if (msg.type === 'ready' && !ready) {
        ready = true
        clearTimeout(timer)
        resolve({
          // Copies: a decoder may hand out views of a buffer it keeps.
          process: (blocks) => {
            const own = blocks.map(d => d.slice())
            return ask({ type: 'process', blocks: own }, own.map(d => d.buffer))
          },
          flush: () => ask({ type: 'flush' }),
          close,
        })
      } else if (msg.type === 'out') {
        const w = waiting
        waiting = null
        w?.resolve(msg.blocks)
      } else if (msg.type === 'error') fail(msg.message)
    }
    try {
      worker.postMessage({ type: 'init', fromRate, toRate, channels })
    } catch { giveUp() }
  })
}
