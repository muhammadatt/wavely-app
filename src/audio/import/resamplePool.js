/**
 * More threads for a streamed import's resampling. Converting the sample rate
 * is most of what such an import costs (20 minutes of stereo: 6 s to decode,
 * 22 s of one thread to convert), and each output sample is one sum over the
 * input around it, whoever works it out (`resampleKernel`, dsp/resample.js).
 * So the import worker cuts each batch of decoded audio into stretches and
 * hands them to a pool of workers (workers/resampleWorker.js); the samples
 * are the ones one thread makes.
 *
 *   → { type: 'init', fromRate, toRate }                       ← { type: 'ready' }
 *   → { type: 'span', id, x, base, j0, j1, last }  (x transferred)
 *                                                              ← { type: 'out', id, out }  (transferred)
 *                                                              ← { type: 'error', message }
 *
 * `x[0]` is input sample `base`; the answer is output samples [j0, j1).
 */
import { resampleKernel, resampledLength } from '../dsp/resample.js'

/** How long a worker may take to say it is ready before the import goes on without it. */
const READY_TIMEOUT_MS = 4000

/** Most workers a pool starts. */
export const MAX_RESAMPLE_THREADS = 8

/**
 * How many resampling workers an import starts on a machine of `cores`: the
 * import worker (decoding, cutting chunks) and the page (storing them) keep
 * a core each.
 */
export function resampleThreadsFor(cores) {
  // Two or three cores still get two workers, as the import had before the
  // pool: 1 means no worker at all, and everything on the import worker.
  const n = Math.floor(cores || 0)
  return Math.max(n >= 2 ? 2 : 1, Math.min(MAX_RESAMPLE_THREADS, n - 2))
}

/** A pool worker's end. */
export function serveResample(scope) {
  let kernel = null
  scope.onmessage = (e) => {
    const msg = e.data
    try {
      if (msg.type === 'init') {
        kernel = resampleKernel(msg.fromRate, msg.toRate)
        scope.postMessage({ type: 'ready' })
      } else if (msg.type === 'span') {
        const out = kernel.run(msg.x, msg.base, msg.j0, msg.j1, msg.last)
        scope.postMessage({ type: 'out', id: msg.id, out }, [out.buffer])
      }
    } catch (err) {
      scope.postMessage({ type: 'error', message: String(err?.message ?? err) })
    }
  }
}

/** One worker, started: resolves null when it cannot be had (no nested workers, its script failing, no answer in time). */
function openWorker(createWorker, { fromRate, toRate, timeoutMs, onOut, onFail }) {
  return new Promise((resolve) => {
    let worker
    try { worker = createWorker() } catch { return resolve(null) }
    if (!worker) return resolve(null)
    let ready = false
    const close = () => { try { worker.terminate?.() } catch { /* already gone */ } }
    const giveUp = () => { if (!ready) { ready = true; clearTimeout(timer); close(); resolve(null) } }
    const timer = setTimeout(giveUp, timeoutMs)
    const fail = (message) => { if (ready) onFail(message); else giveUp() }
    worker.onerror = (err) => { err?.preventDefault?.(); fail(String(err?.message ?? 'worker error')) }
    worker.onmessage = (e) => {
      const msg = e.data
      if (msg.type === 'ready' && !ready) {
        ready = true
        clearTimeout(timer)
        resolve({ worker, close })
      } else if (msg.type === 'out') onOut(worker, msg)
      else if (msg.type === 'error') fail(msg.message)
    }
    try {
      worker.postMessage({ type: 'init', fromRate, toRate })
    } catch { giveUp() }
  })
}

/**
 * Start up to `threads` workers. Resolves null when none starts: the caller
 * then resamples on its own thread.
 *
 * Once started, a worker's failure fails every stretch asked of the pool from
 * then on, and the import with it.
 *
 * @param {() => Worker} createWorker
 * @returns {Promise<null | { threads: number, span(x: Float32Array, base: number, j0: number, j1: number, last: number): Promise<Float32Array>, close(): void }>}
 */
export async function openResamplePool(createWorker, { fromRate, toRate, threads = 2, timeoutMs = READY_TIMEOUT_MS }) {
  const jobs = new Map()
  const queue = []
  const idle = []
  let failed = null
  let nextId = 1
  const pump = () => {
    while (idle.length && queue.length) {
      const job = queue.shift()
      const worker = idle.pop()
      worker.postMessage({ type: 'span', id: job.id, x: job.x, base: job.base, j0: job.j0, j1: job.j1, last: job.last }, [job.x.buffer])
    }
  }
  const onOut = (worker, msg) => {
    const job = jobs.get(msg.id)
    jobs.delete(msg.id)
    idle.push(worker)
    job?.resolve(msg.out)
    pump()
  }
  const onFail = (message) => {
    failed = new Error(`The resampling helper failed: ${message}`)
    queue.length = 0
    for (const job of jobs.values()) job.reject(failed)
    jobs.clear()
  }
  const opened = (await Promise.all(Array.from({ length: Math.max(1, threads) }, () => openWorker(createWorker, { fromRate, toRate, timeoutMs, onOut, onFail })))).filter(Boolean)
  if (!opened.length) return null
  for (const o of opened) idle.push(o.worker)
  return {
    threads: opened.length,
    /** `x` is transferred: hand over a copy the caller does not keep. */
    span(x, base, j0, j1, last) {
      if (failed) return Promise.reject(failed)
      return new Promise((resolve, reject) => {
        const job = { id: nextId++, x, base, j0, j1, last, resolve, reject }
        jobs.set(job.id, job)
        queue.push(job)
        pump()
      })
    },
    close() { for (const o of opened) o.close() },
  }
}

/**
 * A stream's resampling over a pool: every channel's batch cut into stretches
 * that run at once. Fed batches in order, the outputs joined in order are
 * `resample()` of the whole stream, as `createResampler`'s are.
 *
 *   const r = pooledResampler(pool, fromRate, toRate, channels)
 *   out = await r.process(batch)     // Float32Array[], one per channel
 *   out = await r.flush()
 *
 * `process` may be called again before the last call's promise settles (the
 * stream's state moves on at the call); the caller keeps the answers in order.
 */
export function pooledResampler(pool, fromRate, toRate, channels) {
  const kernel = resampleKernel(fromRate, toRate)
  // At least one stretch a channel, and about as many stretches as workers.
  const pieces = Math.max(1, Math.round(pool.threads / channels))
  let held = Array.from({ length: channels }, () => new Float32Array(0))
  let base = 0
  let seen = 0
  let made = 0

  function run(until, last) {
    const total = Math.max(0, until - made)
    const from = made
    const work = held.map((x) => {
      const parts = []
      for (let k = 0; k < pieces && total > 0; k++) {
        const j0 = from + Math.floor((k * total) / pieces)
        const j1 = from + Math.floor(((k + 1) * total) / pieces)
        if (j1 <= j0) continue
        const a = Math.max(base, Math.min(seen, kernel.first(j0)))
        const b = Math.max(a, Math.min(seen, kernel.end(j1 - 1)))
        parts.push(pool.span(x.slice(a - base, b - base), a, j0, j1, last))
      }
      return Promise.all(parts).then((outs) => {
        if (outs.length === 1) return outs[0]
        const out = new Float32Array(total)
        let at = 0
        for (const o of outs) { out.set(o, at); at += o.length }
        return out
      })
    })
    made = Math.max(made, until)
    const keepFrom = Math.max(base, Math.min(seen, kernel.keepFrom(made)))
    if (keepFrom > base) {
      held = held.map(x => x.slice(keepFrom - base))
      base = keepFrom
    }
    const all = Promise.all(work)
    // Should the caller throw before it awaits this, a failure must not go unhandled.
    all.catch(() => {})
    return all
  }

  return {
    process(batch) {
      const n = batch[0].length
      if (!n) return Promise.resolve(batch.map(() => new Float32Array(0)))
      held = held.map((x, c) => {
        const joined = new Float32Array(x.length + n)
        joined.set(x)
        joined.set(batch[c], x.length)
        return joined
      })
      seen += n
      return run(kernel.finalUntil(seen, made), seen - 1)
    },
    flush() {
      const out = run(resampledLength(seen, fromRate, toRate), seen - 1)
      held = held.map(() => new Float32Array(0))
      return out
    },
  }
}
