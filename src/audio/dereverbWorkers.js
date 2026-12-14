/**
 * The browser side of Dereverb's apply: a pool of dereverbWorker.js threads
 * behind dereverbChannels' `runJob`. Kept apart from dereverbApply.js so that
 * stays testable under node.
 */
import { dereverbChannels } from './dereverbApply.js'

/** Workers one run uses: all but one core, at most 8. */
export function dereverbWorkerCount() {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2
  return Math.max(1, Math.min(8, cores - 1))
}

function createPool(size) {
  const workers = []
  const idle = []
  const queue = []
  const pending = new Map()
  let nextId = 0
  let dead = null

  const pump = () => {
    while (idle.length && queue.length) {
      const w = idle.pop()
      const { msg, transfer, resolve, reject, onProgress } = queue.shift()
      const id = ++nextId
      pending.set(id, { w, resolve, reject, onProgress })
      w.postMessage({ ...msg, id }, transfer)
    }
  }
  for (let i = 0; i < size; i++) {
    const w = new Worker(new URL('../workers/dereverbWorker.js', import.meta.url), { type: 'module' })
    w.onmessage = (e) => {
      const p = pending.get(e.data.id)
      if (!p) return
      if (e.data.type === 'progress') { p.onProgress?.(e.data.bins, e.data.frames); return }
      pending.delete(e.data.id)
      idle.push(w)
      if (e.data.error) p.reject(new Error(e.data.error))
      else p.resolve(e.data)
      pump()
    }
    w.onerror = (e) => {
      dead = new Error(e.message || 'dereverb worker failed')
      for (const p of pending.values()) p.reject(dead)
      pending.clear()
    }
    workers.push(w)
    idle.push(w)
  }
  return {
    run(msg, transfer = [], onProgress) {
      if (dead) return Promise.reject(dead)
      return new Promise((resolve, reject) => {
        queue.push({ msg, transfer, resolve, reject, onProgress })
        pump()
      })
    },
    terminate() {
      dead = dead ?? new Error('cancelled')
      for (const w of workers) w.terminate()
      for (const p of pending.values()) p.reject(dead)
      for (const q of queue) q.reject(dead)
      pending.clear()
      queue.length = 0
    },
  }
}

/**
 * Dereverberate channels on worker threads. `isCancelled` is polled; a
 * cancelled run terminates its workers at once and resolves null.
 */
export async function dereverbOnWorkers(channels, sampleRate, { strength, skip, onProgress, isCancelled }) {
  const size = dereverbWorkerCount()
  const pool = createPool(size)
  const poll = setInterval(() => { if (isCancelled?.()) pool.terminate() }, 100)
  try {
    return await dereverbChannels(channels, sampleRate, {
      strength,
      skip,
      parallel: size,
      onProgress,
      isCancelled,
      runJob: async (job, onBins) => {
        if (job.op === 'bins') {
          return pool.run(job, [job.x.buffer], onBins)
        }
        const r = await pool.run(job, [job.re.buffer, job.im.buffer])
        return r.y
      },
    })
  } catch (err) {
    if (isCancelled?.()) return null
    throw err
  } finally {
    clearInterval(poll)
    pool.terminate()
  }
}
