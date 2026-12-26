/**
 * Reads and writes files in the origin private file system (OPFS), for session
 * autosave (platform/sessionStore.js) and the buffer store's spill files
 * (platform/spillStore.js).
 *
 * In a worker because the one write API every browser with OPFS has —
 * `createSyncAccessHandle` — exists only in workers; the main thread's
 * `createWritable` is missing from older Safari. A file arrives in chunks (the
 * caller never copies a whole decoded buffer at once). The operations are in
 * platform/opfsFileOps.js.
 *
 * Every message is answered `{ id, ok: true, … }` or
 * `{ id, ok: false, name, message }` (a full disk is `QuotaExceededError`).
 */
import { createOpfsFileOps } from '../platform/opfsFileOps.js'

const run = createOpfsFileOps(() => navigator.storage.getDirectory())

self.onmessage = async ({ data }) => {
  try {
    const result = await run(data)
    const bytes = result?.bytes
    self.postMessage({ id: data.id, ok: true, ...(bytes ? { bytes } : {}) }, bytes ? [bytes] : [])
  } catch (err) {
    self.postMessage({ id: data.id, ok: false, name: err?.name ?? 'Error', message: String(err?.message ?? err) })
  }
}
