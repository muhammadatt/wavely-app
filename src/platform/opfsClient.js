/**
 * The main thread's side of the OPFS worker (workers/opfsWriteWorker.js):
 * request / reply over its messages, all-or-nothing chunked writes, and byte
 * range reads. One client per worker.
 */

export function newOpfsWorker() {
  return new Worker(new URL('../workers/opfsWriteWorker.js', import.meta.url), { type: 'module' })
}

/** @param {{ postMessage: Function, onmessage: Function|null }} worker */
export function createOpfsClient(worker) {
  let seq = 0
  const waiting = new Map()
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id)
    if (!w) return
    waiting.delete(data.id)
    if (data.ok) w.resolve(data)
    else {
      const err = new Error(data.message)
      err.name = data.name
      w.reject(err)
    }
  }
  // ⚠ A WORKER THAT NEVER STARTED, OR DIED, ANSWERS NOTHING. Its script failing
  // to load (offline, or a tab left open across a deploy) and an uncaught
  // error in it arrive here as `error`, never as a reply, and a request left
  // waiting would hang whatever awaits it: the buffer store's write queue, and
  // behind that the import check and every load from disk. Every request then
  // fails instead, at once and from then on.
  let stopped = null
  const stop = (why) => {
    if (stopped) return
    stopped = new Error(`The storage worker stopped: ${why || 'it could not be started'}`)
    stopped.name = 'OpfsWorkerError'
    for (const w of waiting.values()) w.reject(stopped)
    waiting.clear()
  }
  worker.onerror = (e) => {
    e?.preventDefault?.()
    stop(e?.message)
  }
  worker.onmessageerror = () => stop('a reply could not be read')
  const send = (msg, transfer = []) => new Promise((resolve, reject) => {
    if (stopped) { reject(stopped); return }
    const id = ++seq
    waiting.set(id, { resolve, reject })
    worker.postMessage({ ...msg, id }, transfer)
  })

  return {
    /** Write `chunks` (an async iterable of ArrayBuffers) to `path`, all or nothing. Resolves the bytes written. */
    async writeChunks(path, chunks) {
      let at = 0
      let first = true
      try {
        for await (const bytes of chunks) {
          // Read the length BEFORE the transfer: transferring detaches the
          // buffer, and its byteLength reads 0 afterwards.
          const length = bytes.byteLength
          await send({ op: 'write', path, at, bytes, first, last: false }, [bytes])
          at += length
          first = false
        }
        await send({ op: 'write', path, at, bytes: null, first, last: true })
        return at
      } catch (err) {
        await send({ op: 'abort', path }).catch(() => {})
        throw err
      }
    },

    /**
     * A file written in pieces, at any offset: `write(bytes, at)` in turn,
     * then `close()`; `abort()` removes it. For a file whose first bytes are
     * known only at the end (a streamed Save's header).
     */
    writer(path) {
      let first = true
      return {
        async write(bytes, at) {
          const buffer = bytes.buffer.byteLength === bytes.byteLength ? bytes.buffer : bytes.slice().buffer
          await send({ op: 'write', path, at, bytes: buffer, first, last: false }, [buffer])
          first = false
        },
        async close() {
          await send({ op: 'write', path, at: 0, bytes: null, first, last: true })
        },
        abort: () => send({ op: 'abort', path }).catch(() => {}),
      }
    },

    /** Up to `length` bytes of `path` from offset `at`. */
    async read(path, at, length) {
      return (await send({ op: 'read', path, at, length })).bytes
    },
  }
}
