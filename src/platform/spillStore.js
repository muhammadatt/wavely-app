/**
 * The buffer store's disk: audio that left memory, kept in the origin private
 * file system (OPFS) until its tab closes. Design: docs/disk-backed-audio.md
 * (sections 4.2 to 4.4).
 *
 * Layout:
 *   wavely-spill/<sessionId>/<bufferId>.f32    float32 samples, one channel
 *                                              after another, no header
 *
 * ONE DIRECTORY PER TAB, owned by the Web Lock `wavely-spill:<sessionId>`,
 * which the browser drops when the tab closes, crashes or is killed. Spilled
 * audio is worthless without the tab that knew its timelines, so at start every
 * directory whose lock nobody holds is deleted at once. Recovering work after
 * a crash is session autosave's job (sessionStore.js), not this store's.
 *
 * ⚠ Kept apart from autosave's `wavely-autosave/buffers/` on purpose: autosave
 * deletes buffer files no manifest names, and a live tab's spilled audio for a
 * SAVED file is named by no manifest.
 *
 * Reads and writes go through the OPFS worker in chunks; the size check and
 * deletes use the directory handle here.
 */

import { createOpfsClient, newOpfsWorker } from './opfsClient.js'

export const SPILL_ROOT = 'wavely-spill'
const LOCK_PREFIX = 'wavely-spill:'

/** Whether this browser can keep audio on disk: OPFS, a worker to reach it, and Web Locks. */
export function spillStoreSupported(nav = globalThis.navigator, hasWorker = typeof Worker !== 'undefined') {
  return !!(nav?.storage?.getDirectory && nav?.locks?.request && nav?.locks?.query && hasWorker)
}

/**
 * Open this tab's spill directory, claim its lock and clear out what dead tabs
 * left. Resolves null where disk-backed audio is not supported or the browser
 * refuses the storage (some private windows): the buffer store then stays in
 * RAM.
 *
 * @param {object} options
 * @param {string} options.sessionId   unique to this tab's page load
 * @param {object} [options.nav]       navigator (tests pass a stand-in)
 * @param {Function} [options.createWorker]  → the OPFS worker
 */
export async function openSpillStore({ sessionId, nav = globalThis.navigator, createWorker = newOpfsWorker } = {}) {
  if (!sessionId) throw new TypeError('openSpillStore: a sessionId is required')
  if (!spillStoreSupported(nav, createWorker !== newOpfsWorker || typeof Worker !== 'undefined')) return null

  let root
  try {
    root = await (await nav.storage.getDirectory()).getDirectoryHandle(SPILL_ROOT, { create: true })
  } catch {
    return null
  }

  // The lock first, the directory second: a directory that exists without a
  // held lock can then only belong to a tab that is gone. The callback's
  // promise never settles, so only the browser releases the lock.
  await new Promise((resolve) => {
    nav.locks.request(LOCK_PREFIX + sessionId, () => {
      resolve()
      return new Promise(() => {})
    })
  })
  const dir = await root.getDirectoryHandle(sessionId, { create: true })

  const client = createOpfsClient(createWorker())
  const pathOf = id => [SPILL_ROOT, sessionId, `${id}.f32`]
  const nameOf = id => `${id}.f32`
  let askedToPersist = false

  const store = {
    sessionId,

    /**
     * Write a buffer's bytes from `chunks` (an async iterable of ArrayBuffers),
     * all or nothing, then check the file is `expectedBytes` long. Rejects
     * with the write's error (`QuotaExceededError` when the disk is full), or
     * a `SpillVerifyError` when the size is wrong; either way no file is left.
     */
    async write(id, chunks, expectedBytes) {
      if (!askedToPersist) {
        askedToPersist = true
        // Makes the browser less likely to clear the origin under disk
        // pressure. A refusal changes nothing else.
        Promise.resolve(nav.storage.persist?.()).catch(() => {})
      }
      await client.writeChunks(pathOf(id), chunks)
      const size = await store.size(id)
      if (size !== expectedBytes) {
        await store.remove(id)
        const err = new Error(`spill file for "${id}" is ${size} bytes, expected ${expectedBytes}`)
        err.name = 'SpillVerifyError'
        throw err
      }
    },

    /** Up to `byteLength` bytes from `byteOffset`; fewer when the file is shorter. Rejects when it is missing. */
    read(id, byteOffset, byteLength) {
      return client.read(pathOf(id), byteOffset, byteLength)
    },

    /** The file's size in bytes, or null when there is none. */
    async size(id) {
      try {
        return (await (await dir.getFileHandle(nameOf(id))).getFile()).size
      } catch {
        return null
      }
    },

    async remove(id) {
      await dir.removeEntry(nameOf(id)).catch(() => {})
    },

    /**
     * A file being made for the user (a streamed Save, export or upload;
     * audio/streamedSave.js), kept beside the spilled audio so it goes when
     * the tab does. `write(bytes, at)` in turn, then `finish()` for the File —
     * read from disk as it is used, never loaded whole — and `remove()` once
     * it has been delivered.
     */
    output(name) {
      const fileName = `out-${name}`
      const writer = client.writer([SPILL_ROOT, sessionId, fileName])
      return {
        write: (bytes, at) => writer.write(bytes, at),
        async finish() {
          await writer.close()
          return (await dir.getFileHandle(fileName)).getFile()
        },
        abort: () => writer.abort(),
        remove: () => dir.removeEntry(fileName).catch(() => {}),
      }
    },

    /** Delete the directories of tabs that are gone. Resolves the session ids removed. */
    removeDeadSessions() {
      return removeDead(root, nav, sessionId)
    },
  }

  await store.removeDeadSessions().catch(() => {})
  return store
}

async function removeDead(root, nav, ownSessionId = null) {
  // ⚠ THE DIRECTORIES FIRST, THE LOCKS SECOND. A tab takes its lock before it
  // makes its directory, so every directory in this listing whose tab is alive
  // has its lock held by the time the locks are read. Read the other way
  // round, a tab that opened its store between the two steps was listed
  // without its lock, and its audio was deleted while it was open.
  const names = []
  for await (const [name] of root.entries()) names.push(name)
  const held = new Set(((await nav.locks.query()).held ?? []).map(l => l.name))
  const dead = names.filter(name => name !== ownSessionId && !held.has(LOCK_PREFIX + name))
  const removed = []
  for (const name of dead) {
    try {
      await root.removeEntry(name, { recursive: true })
      removed.push(name)
    } catch { /* in use or already gone: the next start tries again */ }
  }
  return removed
}

/**
 * Delete what closed tabs left behind, WITHOUT opening a store of this tab's
 * own: the editor opens its disk only once memory runs short, and a crashed
 * tab's audio must not wait for that. Creates nothing. Resolves the session
 * ids removed (none when there is no spill directory or no support).
 */
export async function removeDeadSpillSessions({ nav = globalThis.navigator } = {}) {
  if (!spillStoreSupported(nav, true)) return []
  try {
    const top = await nav.storage.getDirectory()
    const root = await top.getDirectoryHandle(SPILL_ROOT)
    return await removeDead(root, nav)
  } catch {
    return [] // no spill directory yet, or storage refused
  }
}
