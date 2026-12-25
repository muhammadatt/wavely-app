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
  const send = (msg, transfer = []) => new Promise((resolve, reject) => {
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

    /** Up to `length` bytes of `path` from offset `at`. */
    async read(path, at, length) {
      return (await send({ op: 'read', path, at, length })).bytes
    },
  }
}
