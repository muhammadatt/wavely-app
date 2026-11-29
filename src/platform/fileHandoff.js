/**
 * Hand a file from one page of the site to another: the task landing pages
 * (`/tools/<slug>/`) take the visitor's own audio, and the editor (`/`) opens
 * it. A page cannot pass a File through a URL, so the landing page parks it in
 * IndexedDB under a random key and links to `/?open=<effect>&handoff=<key>`;
 * the editor TAKES it (read and delete in one transaction — single use) and
 * imports it on the visitor's next click.
 *
 * ⚠ Same origin only, by construction: IndexedDB is per origin, so a link from
 * anywhere else names a key that does not exist here.
 *
 * Entries older than `HANDOFF_TTL_MS` are refused and swept on every put, so an
 * abandoned hand-off (the visitor closed the tab before the editor loaded) does
 * not keep a chapter-sized blob on their disk. Every call fails soft — a
 * private window or blocked storage rejects, and the landing page then sends
 * the visitor to the editor without the file (`?open=<effect>` alone).
 */

const DB_NAME = 'wavely-handoff'
const STORE = 'files'
export const HANDOFF_TTL_MS = 30 * 60 * 1000

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'))
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** A hand-off key: random, URL-safe, never a name the visitor chose. */
export function newHandoffKey() {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/** Is a string shaped like a key `newHandoffKey` made? Anything else is ignored. */
export function isHandoffKey(key) {
  return typeof key === 'string' && /^[0-9a-f]{24}$/.test(key)
}

/** Park a file; resolves its key. Sweeps expired entries first. */
export async function putHandoffFile(file, now = Date.now()) {
  const db = await openDb()
  try {
    const key = newHandoffKey()
    const tx = db.transaction(STORE, 'readwrite')
    const store = tx.objectStore(STORE)
    const sweep = store.openCursor()
    sweep.onsuccess = () => {
      const cur = sweep.result
      if (!cur) return
      if (!(now - (cur.value?.created ?? 0) < HANDOFF_TTL_MS)) cur.delete()
      cur.continue()
    }
    store.put({ blob: file, name: file.name, type: file.type, created: now }, key)
    await done(tx)
    return key
  } finally {
    db.close()
  }
}

/** Take a parked file (single use): a File, or null if missing or expired. */
export async function takeHandoffFile(key, now = Date.now()) {
  if (!isHandoffKey(key)) return null
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    const store = tx.objectStore(STORE)
    const entry = await new Promise((resolve, reject) => {
      const req = store.get(key)
      req.onsuccess = () => resolve(req.result ?? null)
      req.onerror = () => reject(req.error)
    })
    store.delete(key)
    await done(tx)
    if (!entry || !(now - entry.created < HANDOFF_TTL_MS)) return null
    return new File([entry.blob], entry.name || 'audio', { type: entry.type || entry.blob.type })
  } finally {
    db.close()
  }
}
