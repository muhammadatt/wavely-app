/**
 * A stand-in for the origin private file system, Web Locks and the OPFS
 * worker, enough to run platform/spillStore.js and the buffer store's disk
 * paths in Node. The worker stand-in runs the REAL file operations
 * (platform/opfsFileOps.js) against the fake directory tree, and clones each
 * message as postMessage does, so a transferred buffer is detached.
 */
import { createOpfsFileOps } from '../../src/platform/opfsFileOps.js'

function named(name, message) {
  const err = new Error(message)
  err.name = name
  return err
}

/** One origin's storage, shared by every fake tab made from it. */
export function createFakeOrigin({ quotaBytes = Infinity } = {}) {
  const origin = {
    quotaBytes,
    usedBytes: 0,
    locks: new Set(),
    persistAsked: 0,
    /** Count of sync access handles opened, by file name. */
    opened: new Map(),
  }

  function makeFile(name) {
    let data = new Uint8Array(0)
    let locked = false
    const file = {
      kind: 'file',
      name,
      /** Test hook: the file's bytes. */
      get bytes() { return data },
      /** Test hook: cut the file short behind everyone's back. */
      truncateTo(n) { origin.usedBytes -= data.length - n; data = data.slice(0, n) },
      async getFile() {
        const snap = data
        return {
          size: snap.length,
          lastModified: 0,
          slice: (a, b) => ({ arrayBuffer: async () => snap.slice(a, b).buffer }),
          arrayBuffer: async () => snap.slice().buffer,
        }
      },
      async createSyncAccessHandle() {
        if (locked) throw named('NoModificationAllowedError', `${name} is already open`)
        locked = true
        origin.opened.set(name, (origin.opened.get(name) ?? 0) + 1)
        return {
          truncate(n) { origin.usedBytes -= data.length - n; data = data.slice(0, n) },
          write(bytes, { at = 0 } = {}) {
            const end = at + bytes.length
            const grow = Math.max(0, end - data.length)
            if (origin.usedBytes + grow > origin.quotaBytes) throw named('QuotaExceededError', 'the disk is full')
            if (grow) {
              const next = new Uint8Array(end)
              next.set(data)
              data = next
              origin.usedBytes += grow
            }
            data.set(bytes, at)
            return bytes.length
          },
          read(into, { at = 0 } = {}) {
            const part = data.subarray(at, at + into.length)
            into.set(part)
            return part.length
          },
          flush() {},
          close() { locked = false },
        }
      },
      _free() { origin.usedBytes -= data.length },
    }
    return file
  }

  function makeDir(name) {
    const children = new Map()
    const dir = {
      kind: 'directory',
      name,
      children,
      async getDirectoryHandle(child, { create = false } = {}) {
        const found = children.get(child)
        if (found) {
          if (found.kind !== 'directory') throw named('TypeMismatchError', `${child} is a file`)
          return found
        }
        if (!create) throw named('NotFoundError', `no directory ${child}`)
        const made = makeDir(child)
        children.set(child, made)
        return made
      },
      async getFileHandle(child, { create = false } = {}) {
        const found = children.get(child)
        if (found) {
          if (found.kind !== 'file') throw named('TypeMismatchError', `${child} is a directory`)
          return found
        }
        if (!create) throw named('NotFoundError', `no file ${child}`)
        const made = makeFile(child)
        children.set(child, made)
        return made
      },
      async removeEntry(child, { recursive = false } = {}) {
        const found = children.get(child)
        if (!found) throw named('NotFoundError', `no entry ${child}`)
        if (found.kind === 'directory' && found.children.size && !recursive) {
          throw named('InvalidModificationError', `${child} is not empty`)
        }
        const free = (node) => {
          if (node.kind === 'file') node._free()
          else for (const n of node.children.values()) free(n)
        }
        free(found)
        children.delete(child)
      },
      async *entries() {
        for (const entry of [...children]) yield entry
      },
    }
    return dir
  }

  origin.root = makeDir('')

  /** A tab: its navigator stand-in and worker factory. `close()` drops its locks, as a closed tab's are. */
  origin.openTab = () => {
    const mine = new Set()
    const nav = {
      storage: {
        getDirectory: async () => origin.root,
        persist: async () => { origin.persistAsked++; return true },
      },
      locks: {
        request(name, callback) {
          origin.locks.add(name)
          mine.add(name)
          return Promise.resolve().then(() => callback({ name }))
        },
        query: async () => ({ held: [...origin.locks].map(name => ({ name })) }),
      },
    }
    const createWorker = () => {
      const run = createOpfsFileOps(async () => origin.root)
      const worker = {
        onmessage: null,
        postMessage(msg, transfer = []) {
          const data = structuredClone(msg, { transfer })
          run(data).then(
            result => worker.onmessage?.({ data: { id: data.id, ok: true, ...(result?.bytes ? { bytes: result.bytes } : {}) } }),
            err => worker.onmessage?.({ data: { id: data.id, ok: false, name: err?.name ?? 'Error', message: String(err?.message ?? err) } }),
          )
        },
      }
      return worker
    }
    return {
      nav,
      createWorker,
      close() { for (const name of mine) origin.locks.delete(name) },
    }
  }

  /** The file at a path of names, or null. */
  origin.fileAt = (...path) => {
    let node = origin.root
    for (const part of path) {
      node = node?.children?.get(part)
      if (!node) return null
    }
    return node
  }

  return origin
}

/** Something shaped like an AudioBuffer. `fill(c, i)` gives channel c's sample i. */
export function fakeAudioBuffer(length, channels = 1, sampleRate = 48000, fill = (c, i) => c + i / 1000) {
  const data = Array.from({ length: channels }, (_, c) => {
    const d = new Float32Array(length)
    if (fill) for (let i = 0; i < length; i++) d[i] = fill(c, i)
    return d
  })
  return {
    length,
    sampleRate,
    numberOfChannels: channels,
    duration: length / sampleRate,
    getChannelData: c => data[c],
  }
}

/** The `createBuffer` the store needs outside a browser. */
export const createFakeBuffer = ({ length, numberOfChannels, sampleRate }) =>
  fakeAudioBuffer(length, numberOfChannels, sampleRate, null)
