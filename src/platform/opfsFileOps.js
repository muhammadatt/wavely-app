/**
 * The file operations the OPFS worker performs (workers/opfsWriteWorker.js),
 * kept apart from the worker's message plumbing so they can run in a test
 * against a stand-in file system.
 *
 *   write  { path: ['dir', …, 'name'], at, bytes, first, last }
 *            first → create / open and truncate; last → flush and close.
 *   abort  { path }   close without keeping the half-written file.
 *   read   { path, at, length }   → { bytes: ArrayBuffer } — up to `length`
 *            bytes from offset `at`; fewer when the file ends first.
 *
 * `createSyncAccessHandle` is the one write API every browser with OPFS has
 * (Safari 15.2+, Chrome 102+, Firefox 111+), and it exists only in workers.
 */

/** @param {() => Promise<FileSystemDirectoryHandle>} getRoot */
export function createOpfsFileOps(getRoot) {
  const open = new Map() // path key → FileSystemSyncAccessHandle being written

  async function fileHandle(path, create) {
    let dir = await getRoot()
    for (const part of path.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create })
    return { dir, file: await dir.getFileHandle(path[path.length - 1], { create }) }
  }

  async function write({ path, at, bytes, first, last }) {
    const key = path.join('/')
    let access = open.get(key)
    if (first || !access) {
      if (access) access.close()
      const { file } = await fileHandle(path, true)
      access = await file.createSyncAccessHandle()
      access.truncate(0)
      open.set(key, access)
    }
    if (bytes && bytes.byteLength) {
      const wrote = access.write(new Uint8Array(bytes), { at })
      // A full disk can show as a short write rather than a throw.
      if (wrote !== bytes.byteLength) {
        const err = new Error(`wrote ${wrote} of ${bytes.byteLength} bytes`)
        err.name = 'QuotaExceededError'
        throw err
      }
    }
    if (last) {
      access.flush()
      access.close()
      open.delete(key)
    }
  }

  async function abort({ path }) {
    const key = path.join('/')
    const access = open.get(key)
    if (access) {
      access.close()
      open.delete(key)
    }
    try {
      const { dir } = await fileHandle(path, false)
      await dir.removeEntry(path[path.length - 1])
    } catch { /* nothing to remove */ }
  }

  async function read({ path, at, length }) {
    const { file } = await fileHandle(path, false)
    const access = await file.createSyncAccessHandle()
    try {
      const out = new Uint8Array(length)
      const got = access.read(out, { at })
      return { bytes: got === length ? out.buffer : out.buffer.slice(0, got) }
    } finally {
      access.close()
    }
  }

  // One operation at a time. Two messages for the same file would otherwise
  // interleave at an await, and the second `createSyncAccessHandle` is refused
  // while the first handle is open.
  let last = Promise.resolve()

  /** Run one message; resolves what to send back besides `{ id, ok: true }`. */
  return function run(msg) {
    const result = last.then(() => {
      if (msg.op === 'write') return write(msg)
      if (msg.op === 'abort') return abort(msg)
      if (msg.op === 'read') return read(msg)
      throw new Error(`unknown op ${msg.op}`)
    })
    last = result.catch(() => {})
    return result
  }
}
