/**
 * A file imported straight into the source store, a chunk at a time
 * (docs/disk-backed-audio-stage-2.md, 4.6): a worker decodes it
 * (workers/importWorker.js), this hands each chunk to the store's writer,
 * which puts it on disk and drops it from memory, and acks so the worker
 * decodes the next. The file is never in memory whole, decoded or not.
 *
 *   const r = await importStreamed(file, { store, id, targetRate, onProgress, signal })
 *   // { ok: true, length, sampleRate, channels, sourceRate, resampleThreads, peaks }
 *   // { ok: false, reason: 'unsupported' | 'disk' | 'cancelled' | 'failed', message }
 *
 * On any failure nothing of the source is left in the store. 'unsupported'
 * means this file is not one the streaming decoders read: decode it the old
 * way (and under the old size limit). 'disk' means a chunk could not be
 * written: the disk is full or failing.
 *
 * `rewriteLostChunks` decodes the same file again to bring back chunks whose
 * disk copy was lost; a decode is deterministic, so they come back identical.
 */
import { streamKind } from './streamImport.js'
import { resampleThreadsFor } from './resamplePool.js'

/** Resampling workers for this machine (resamplePool.js); 2 where the core count is not known. */
function defaultResampleThreads() {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 0
  return cores ? resampleThreadsFor(cores) : 2
}

function defaultCreateBuffer({ length, numberOfChannels, sampleRate }) {
  return new AudioBuffer({ length, numberOfChannels, sampleRate })
}

function defaultCreateWorker() {
  return new Worker(new URL('../../workers/importWorker.js', import.meta.url), { type: 'module' })
}

/** Which streaming decoder would read this file, or null. Reads 16 bytes. */
export async function streamKindOf(file) {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer())
  return streamKind(file.name, head)
}

/**
 * Decode `file` in a worker, calling `onChunk(index, buffer)` (awaited) for
 * each store chunk.
 * @returns {Promise<{ ok: boolean, reason?: string, message?: string, length?: number, peaks?: object }>}
 */
async function decodeToChunks(file, {
  kind, targetRate, chunkFrames, onChunk, onInfo = null, onProgress = null, signal = null, resampleThreads = defaultResampleThreads(),
  createBuffer = defaultCreateBuffer, createWorker = defaultCreateWorker,
}) {
  const worker = createWorker()
  let onAbort = null
  try {
    return await new Promise((resolve) => {
      let settled = false
      const settle = (value) => { if (!settled) { settled = true; resolve(value) } }
      onAbort = () => { worker.postMessage({ type: 'cancel' }); settle({ ok: false, reason: 'cancelled', message: 'Import cancelled' }) }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort)
      worker.onerror = err => settle({ ok: false, reason: 'failed', message: String(err?.message ?? err) })
      worker.onmessage = async (e) => {
        const msg = e.data
        if (settled) return
        try {
          if (msg.type === 'info') onInfo?.(msg)
          else if (msg.type === 'progress') onProgress?.(msg.fraction)
          else if (msg.type === 'chunk') {
            const buffer = createBuffer({ length: msg.channels[0].length, numberOfChannels: msg.channels.length, sampleRate: targetRate })
            msg.channels.forEach((d, c) => buffer.getChannelData(c).set(d))
            const stop = await onChunk(msg.index, buffer)
            if (stop) settle(stop)
            else if (!settled) worker.postMessage({ type: 'ack' })
          } else if (msg.type === 'done') settle({ ok: true, ...msg })
          else if (msg.type === 'unsupported') settle({ ok: false, reason: 'unsupported', message: msg.message })
          else if (msg.type === 'cancelled') settle({ ok: false, reason: 'cancelled', message: 'Import cancelled' })
          else if (msg.type === 'error') settle({ ok: false, reason: 'failed', message: msg.message })
        } catch (err) {
          settle({ ok: false, reason: 'failed', message: String(err?.message ?? err) })
        }
      }
      worker.postMessage({ type: 'start', file, kind, targetRate, chunkFrames, resampleThreads })
    })
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    worker.terminate()
  }
}

/**
 * @param {File} file
 * @param {object} options
 * @param {object} options.store        a source store with a disk attached
 * @param {string} options.id           the new source's id
 * @param {number} options.targetRate   the editor's sample rate
 * @param {(fraction: number) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.resampleThreads]  resampling workers (resamplePool.js); 1 keeps it on the import worker
 */
export async function importStreamed(file, { store, id, targetRate, kind = null, ...rest }) {
  kind ??= await streamKindOf(file)
  if (!kind) return { ok: false, reason: 'unsupported', message: 'not a format that is streamed' }
  let writer = null
  let result
  try {
    result = await decodeToChunks(file, {
      ...rest,
      kind,
      targetRate,
      chunkFrames: store.chunkFrames,
      onInfo: (info) => { writer = store.begin(id, { sampleRate: targetRate, channels: info.channels }) },
      onChunk: async (index, buffer) => {
        const left = await writer.append(buffer)
        // A chunk that had to stay in memory means the disk is not taking
        // writes. This import exists because the file does not fit in memory.
        if (!left && store.stats.diskState !== 'ok') return { ok: false, reason: 'disk', message: 'The audio could not be written to storage' }
        return null
      },
    })
  } catch (err) {
    result = { ok: false, reason: 'failed', message: String(err?.message ?? err) }
  }
  if (!result.ok || !writer) {
    writer?.abort()
    return result.ok ? { ok: false, reason: 'failed', message: 'the decoder reported no format' } : result
  }
  if (result.length !== writer.length) {
    writer.abort()
    return { ok: false, reason: 'failed', message: `decoded ${result.length} frames but stored ${writer.length}` }
  }
  writer.finish()
  const { type: _type, ...out } = result
  return { ...out, kind }
}

/**
 * Decode a whole file into ONE AudioBuffer at `targetRate`, with the streaming
 * decoders, in the worker: for a short file in a format the browser's own
 * `decodeAudioData` does not read (AIFF in Chrome and Firefox). The file is in
 * memory whole, as with `decodeAudioData`, so the caller's size check applies.
 * @returns {Promise<{ ok: true, buffer: AudioBuffer, peaks: object } | { ok: false, reason: string, message: string }>}
 */
export async function decodeWhole(file, { targetRate, kind = null, chunkFrames = 1 << 19, createBuffer = defaultCreateBuffer, ...rest }) {
  kind ??= await streamKindOf(file)
  if (!kind) return { ok: false, reason: 'unsupported', message: 'not a format the streaming decoders read' }
  const parts = []
  let result
  try {
    result = await decodeToChunks(file, {
      ...rest, kind, targetRate, chunkFrames, createBuffer,
      onChunk: async (index, buffer) => { parts.push(buffer); return null },
    })
  } catch (err) {
    result = { ok: false, reason: 'failed', message: String(err?.message ?? err) }
  }
  if (!result.ok) return result
  const length = parts.reduce((n, b) => n + b.length, 0)
  if (length === 0 || length !== result.length) return { ok: false, reason: 'failed', message: `decoded ${result.length} frames but received ${length}` }
  if (parts.length === 1) return { ok: true, buffer: parts[0], peaks: result.peaks }
  const buffer = createBuffer({ length, numberOfChannels: result.channels, sampleRate: targetRate })
  let at = 0
  while (parts.length) {
    const part = parts.shift()
    for (let c = 0; c < result.channels; c++) buffer.getChannelData(c).set(part.getChannelData(c), at)
    at += part.length
  }
  return { ok: true, buffer, peaks: result.peaks }
}

/**
 * Decode `file` again and put back the chunks of source `id` whose disk copy
 * is lost. Resolves true when none is lost any more.
 */
export async function rewriteLostChunks(file, { store, id, kind = null, ...rest }) {
  const shape = store.shape(id)
  if (!shape) return false
  kind ??= await streamKindOf(file)
  if (!kind) return false
  let mismatch = false
  const result = await decodeToChunks(file, {
    ...rest,
    kind,
    targetRate: shape.sampleRate,
    chunkFrames: shape.chunkFrames,
    onInfo: (info) => { if (info.channels !== shape.channels) mismatch = true },
    onChunk: async (index, buffer) => {
      if (mismatch || !store.has(id) || index >= shape.chunks) return { ok: false, reason: 'failed', message: 'the file no longer matches the audio opened from it' }
      if (store.chunkLost(id, index)) await store.restoreChunk(id, index, buffer)
      return null
    },
  })
  return result.ok && result.length === shape.length && store.has(id) && !store.meta(id).lost
}
