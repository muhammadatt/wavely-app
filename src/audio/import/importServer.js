/**
 * The decoding end of a streamed import, as a message protocol. In the app it
 * runs in workers/importWorker.js; tests run it in-process.
 *
 *   → { type: 'start', file, kind, targetRate, chunkFrames, resampleThreads? }   resampling workers; 1 = none
 *   ← { type: 'info', sampleRate, channels, frames }       the file's own, once opened
 *   ← { type: 'chunk', index, channels }  (transferred)    one store chunk; then waits for
 *   → { type: 'ack' }                                      before decoding on
 *   ← { type: 'progress', fraction }
 *   ← { type: 'done', length, sampleRate, channels, sourceRate, resampleThreads, peaks }
 *   ← { type: 'unsupported', message }                     decode it the old way
 *   ← { type: 'error', message }
 *   → { type: 'cancel' }                                   ← { type: 'cancelled' }
 *
 * One chunk is in flight at a time: the other end stores it (and waits for
 * the disk) before it acks, so a slow disk slows the decode rather than
 * filling memory.
 *
 * @param {{ postMessage(msg: object, transfer?: Transferable[]): void, onmessage: Function|null }} scope
 * @param {object} [env]  passed to the decoders (tests: a stand-in AudioDecoder);
 *   `env.createResampleWorker` starts a resampling worker (resamplePool.js)
 */
import { fileReader } from './byteReader.js'
import { importChunks, openStream } from './streamImport.js'

export function serveImport(scope, env = undefined) {
  let acked = null
  const signal = { aborted: false }
  const release = () => { const a = acked; acked = null; a?.() }

  scope.onmessage = async (e) => {
    const msg = e.data
    if (msg.type === 'ack') return release()
    if (msg.type === 'cancel') { signal.aborted = true; return release() }
    if (msg.type !== 'start') return
    try {
      const decoder = await openStream(fileReader(msg.file), msg.kind, env)
      scope.postMessage({ type: 'info', sampleRate: decoder.sampleRate, channels: decoder.channels, frames: decoder.frames ?? decoder.estimatedFrames ?? null })
      const result = await importChunks(decoder, {
        targetRate: msg.targetRate,
        chunkFrames: msg.chunkFrames,
        signal,
        createResampleWorker: msg.resampleThreads === 1 ? null : env?.createResampleWorker ?? null,
        resampleThreads: msg.resampleThreads ?? 2,
        onProgress: fraction => scope.postMessage({ type: 'progress', fraction }),
        onChunk: ({ index, channels }) => new Promise((resolve) => {
          acked = resolve
          scope.postMessage({ type: 'chunk', index, channels }, channels.map(d => d.buffer))
        }),
      })
      scope.postMessage({ type: 'done', ...result }, result.peaks.channels.map(d => d.buffer))
    } catch (err) {
      if (err?.name === 'UnsupportedStreamError') scope.postMessage({ type: 'unsupported', message: err.message })
      else if (err?.name === 'AbortError') scope.postMessage({ type: 'cancelled' })
      else scope.postMessage({ type: 'error', message: String(err?.message ?? err) })
    }
  }
}
