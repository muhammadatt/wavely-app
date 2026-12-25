/**
 * The buffer store: the one owner of every decoded audio buffer the editor
 * holds. Design: docs/disk-backed-audio.md (section 4).
 *
 * STEP 1 — RAM ONLY. Every buffer is resident (its samples are in memory), so
 * this behaves exactly as the plain Map it replaces. The interface is the one
 * the disk-backed store will keep, so callers written now need no change when
 * buffers start living on disk:
 *
 *   put / delete / has / meta / ids      registration; sync
 *   read(id, channel, start, length)     samples of any buffer, resident or not
 *   resident(id)                         the AudioBuffer (later: or a placeholder)
 *   ensureResident / pin / persist / evict / setHot     residency
 *   stats, on('stats' | 'evicted' | 'loaded')           reporting
 *
 * With no disk: `persist` and `evict` resolve having done nothing, nothing is
 * ever evicted, and `stats.diskState` is 'unavailable'.
 *
 * A buffer is anything shaped like an AudioBuffer (`length`, `sampleRate`,
 * `numberOfChannels`, `getChannelData`), so the store runs in tests without a
 * browser. No framework imports: the editor mirrors `stats` into its own refs.
 */

import { bufferBytes } from './memoryBudget.js'

export class UnknownBufferError extends Error {
  constructor(id) {
    super(`No buffer "${id}" in the store`)
    this.name = 'UnknownBufferError'
    this.bufferId = id
  }
}

function abortError() {
  const err = new Error('The load was abandoned')
  err.name = 'AbortError'
  return err
}

/**
 * @param {object} [options]
 * @param {null} [options.disk]  the disk backend; only `null` (RAM only) exists in step 1
 */
export function createBufferStore({ disk = null } = {}) {
  if (disk) throw new Error('bufferStore: the disk backend is not built yet (step 2)')

  /** id → { buffer, pins } */
  const entries = new Map()
  let hot = new Set()
  const listeners = { stats: new Set(), evicted: new Set(), loaded: new Set() }
  const stats = { count: 0, residentBytes: 0, diskBytes: 0, diskState: 'unavailable' }

  function emit(event, payload) {
    for (const fn of listeners[event]) fn(payload)
  }

  function account(deltaBytes, deltaCount) {
    if (!deltaBytes && !deltaCount) return
    stats.residentBytes += deltaBytes
    stats.count += deltaCount
    emit('stats', stats)
  }

  function entryOf(id) {
    const entry = entries.get(id)
    if (!entry) throw new UnknownBufferError(id)
    return entry
  }

  const idsOf = ids => (typeof ids === 'string' ? [ids] : [...(ids ?? [])])

  return {
    // ── Registration ────────────────────────────────────────────────────────
    /** Add (or replace) a buffer. It is resident from this moment. */
    put(id, buffer) {
      if (!id) throw new TypeError('bufferStore.put: an id is required')
      if (!buffer) throw new TypeError(`bufferStore.put: no buffer given for "${id}"`)
      const prev = entries.get(id)
      if (prev?.buffer === buffer) return
      if (prev) {
        const before = bufferBytes(prev.buffer)
        prev.buffer = buffer
        account(bufferBytes(buffer) - before, 0)
      } else {
        entries.set(id, { buffer, pins: 0 })
        account(bufferBytes(buffer), 1)
      }
    },

    /** Forget a buffer: its RAM copy and (later) its disk copy. Unknown ids are ignored. */
    delete(id) {
      const entry = entries.get(id)
      if (!entry) return false
      entries.delete(id)
      hot.delete(id)
      account(-bufferBytes(entry.buffer), -1)
      return true
    },

    has(id) {
      return entries.has(id)
    },

    ids() {
      return [...entries.keys()]
    },

    /** What is known about a buffer without touching its samples, or null. */
    meta(id) {
      const entry = entries.get(id)
      if (!entry) return null
      const { buffer } = entry
      return {
        id,
        sampleRate: buffer.sampleRate,
        channels: buffer.numberOfChannels,
        length: buffer.length,
        bytes: bufferBytes(buffer),
        resident: true,
        onDisk: false,
        pins: entry.pins,
        hot: hot.has(id),
      }
    },

    // ── Reads ───────────────────────────────────────────────────────────────
    /**
     * `length` samples of one channel from `start`, wherever the buffer lives.
     * Samples outside the buffer read as zero. `into` is filled and returned
     * when given (it must hold `length` samples).
     */
    async read(id, channel, start, length, into) {
      const { buffer } = entryOf(id)
      if (!Number.isInteger(channel) || channel < 0 || channel >= buffer.numberOfChannels) {
        throw new RangeError(`bufferStore.read: "${id}" has no channel ${channel}`)
      }
      if (!Number.isInteger(start) || !Number.isInteger(length) || length < 0) {
        throw new RangeError('bufferStore.read: start and length must be whole numbers of samples')
      }
      const out = into ?? new Float32Array(length)
      if (out.length < length) throw new RangeError('bufferStore.read: `into` is shorter than `length`')
      const from = Math.max(0, start)
      const to = Math.min(buffer.length, start + length)
      if (into) out.fill(0, 0, length)
      if (to > from) out.set(buffer.getChannelData(channel).subarray(from, to), from - start)
      return out
    },

    // ── Residency ───────────────────────────────────────────────────────────
    /** The buffer to hand to playback and renders, or undefined when unknown. */
    resident(id) {
      return entries.get(id)?.buffer
    },

    /** Resolve once every id's samples are in memory. */
    async ensureResident(ids, { signal } = {}) {
      if (signal?.aborted) throw abortError()
      for (const id of idsOf(ids)) entryOf(id)
    },

    /**
     * Keep buffers in memory until the returned function is called (once).
     * Unknown ids are skipped: a buffer released meanwhile needs no pin.
     */
    pin(ids, reason = '') {
      const held = idsOf(ids).filter(id => entries.has(id))
      for (const id of held) entries.get(id).pins++
      let released = false
      const release = () => {
        if (released) return
        released = true
        for (const id of held) {
          const entry = entries.get(id)
          if (entry && entry.pins > 0) entry.pins--
        }
      }
      release.reason = reason
      return release
    },

    /** Make sure a disk copy exists. Nothing to do without a disk. */
    async persist(ids) {
      for (const id of idsOf(ids)) entryOf(id)
    },

    /** Drop the RAM copy once it is safely on disk. Nothing is dropped without a disk. */
    async evict(ids) {
      for (const id of idsOf(ids)) entryOf(id)
    },

    // ── Policy and reporting ────────────────────────────────────────────────
    /** The buffers that must stay in memory. Ids the store does not hold are dropped. */
    setHot(ids) {
      hot = new Set(idsOf(ids).filter(id => entries.has(id)))
    },

    isHot(id) {
      return hot.has(id)
    },

    /** Live counters. Read them; subscribe to 'stats' to follow them. */
    stats,

    /** Subscribe to 'stats', 'evicted' or 'loaded'. Returns the unsubscribe. */
    on(event, fn) {
      const set = listeners[event]
      if (!set) throw new Error(`bufferStore.on: unknown event "${event}"`)
      set.add(fn)
      return () => set.delete(fn)
    },
  }
}
