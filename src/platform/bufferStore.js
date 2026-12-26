/**
 * The buffer store: the one owner of every decoded audio buffer the editor
 * holds, in memory or on disk. Design: docs/disk-backed-audio.md (section 4).
 *
 *   put / delete / has / meta / ids      registration; sync
 *   read(id, channel, start, length)     samples of any buffer, resident or not
 *   resident(id)                         the AudioBuffer, or a placeholder
 *   ensureResident / pin / persist / evict / setHot / trim     residency
 *   stats, on('stats' | 'evicted' | 'loaded' | 'lost')         reporting
 *
 * A buffer is RESIDENT while its samples are in memory. With a disk attached
 * (platform/spillStore.js) a buffer can be persisted (a disk copy written,
 * memory kept) and evicted (memory dropped, the disk copy the only one);
 * `ensureResident` loads it back. Without a disk every buffer stays resident,
 * `persist` and `evict` resolve having done nothing, and `stats.diskState` is
 * 'unavailable' — the plain Map this store replaced.
 *
 * RULES THIS FILE KEEPS
 * - A buffer never leaves memory until its disk copy is written, closed and
 *   its size checked. A failed write leaves the buffer where it was.
 * - Buffers are immutable: a disk copy is written once, never rewritten.
 * - Work on one buffer (write, load, disk read, removal) runs one at a time,
 *   in the order asked.
 * - A hot or pinned buffer is never evicted.
 * - The first write the disk refuses stops further writes for the visit
 *   (`diskState` 'full' or 'failed'); what is already on disk stays readable.
 *
 * ⚠ NOTHING IN THE EDITOR EVICTS YET. Segments, undo steps and clipboards hold
 * their AudioBuffer directly, so dropping the store's reference would free
 * nothing; the placeholder swap that fixes that is step 3 of the design.
 *
 * ON DISK: float32, one channel after another, no header — channel c, sample
 * n at byte (c * length + n) * 4.
 *
 * A buffer is anything shaped like an AudioBuffer (`length`, `sampleRate`,
 * `numberOfChannels`, `getChannelData`), so the store runs in tests without a
 * browser. No framework imports: the editor mirrors `stats` into its own refs.
 */

import { bufferBytes } from './memoryBudget.js'

/** Samples per disk read or write: 8 MB, so a long buffer is never copied whole. */
export const CHUNK_SAMPLES = 2 * 1024 * 1024

export class UnknownBufferError extends Error {
  constructor(id) {
    super(`No buffer "${id}" in the store`)
    this.name = 'UnknownBufferError'
    this.bufferId = id
  }
}

/** Samples were asked of a buffer that is not in memory. A bug, never a user-facing state. */
export class EvictedBufferError extends Error {
  constructor(id) {
    super(`Buffer "${id}" is not in memory: load it with ensureResident, or use read()`)
    this.name = 'EvictedBufferError'
    this.bufferId = id
  }
}

/** A buffer's only copy was on disk and is missing, short or unreadable. */
export class BufferLostError extends Error {
  constructor(id, why, cause) {
    super(`The audio of buffer "${id}" could not be read back: ${why}`, cause ? { cause } : undefined)
    this.name = 'BufferLostError'
    this.bufferId = id
  }
}

function abortError() {
  const err = new Error('The load was abandoned')
  err.name = 'AbortError'
  return err
}

/** What stands in for an evicted buffer: its shape, and no samples. */
function placeholderFor(id, meta) {
  const refuse = () => { throw new EvictedBufferError(id) }
  return Object.freeze({
    evicted: true,
    bufferId: id,
    sampleRate: meta.sampleRate,
    numberOfChannels: meta.channels,
    length: meta.length,
    duration: meta.length / meta.sampleRate,
    getChannelData: refuse,
    copyFromChannel: refuse,
    copyToChannel: refuse,
  })
}

const defaultCreateBuffer = ({ length, numberOfChannels, sampleRate }) =>
  new AudioBuffer({ length, numberOfChannels, sampleRate })

/**
 * @param {object} [options]
 * @param {object|null} [options.disk]  a spill store (write / read / size / remove), or null for RAM only
 * @param {number} [options.budgetBytes]  resident bytes `trim` and loads try to stay under
 * @param {Function} [options.createBuffer]  ({ length, numberOfChannels, sampleRate }) → an empty buffer
 * @param {boolean} [options.hotOnPut]  a buffer counts as hot from `put` until the next `setHot`.
 *   The editor sets it: a buffer is put a moment before the timeline that plays
 *   it is, and an eviction already under way must not take it in between.
 */
export function createBufferStore({
  disk = null, budgetBytes = Infinity, createBuffer = defaultCreateBuffer, hotOnPut = false,
} = {}) {
  /** id → entry */
  const entries = new Map()
  let hot = new Set()
  let touchSeq = 0
  let budget = budgetBytes
  let lastDiskError = null
  const listeners = { stats: new Set(), evicted: new Set(), loaded: new Set(), lost: new Set() }
  const stats = { count: 0, residentBytes: 0, diskBytes: 0, diskState: disk ? 'ok' : 'unavailable' }

  function emit(event, payload) {
    for (const fn of listeners[event]) {
      // A listener's failure must not leave the store half way through a change.
      try { fn(payload) } catch (err) { console.error(`bufferStore: a "${event}" listener threw`, err) }
    }
  }

  function account({ resident = 0, disk: onDisk = 0, count = 0 }) {
    if (!resident && !onDisk && !count) return
    stats.residentBytes += resident
    stats.diskBytes += onDisk
    stats.count += count
    emit('stats', stats)
  }

  function setDiskState(state) {
    if (stats.diskState === state) return
    stats.diskState = state
    emit('stats', stats)
  }

  function entryOf(id) {
    const entry = entries.get(id)
    if (!entry) throw new UnknownBufferError(id)
    return entry
  }

  const idsOf = ids => (typeof ids === 'string' ? [ids] : [...(ids ?? [])])

  /** Run `task` after everything already asked of this buffer. Its failure does not block what follows. */
  function serial(entry, task) {
    const run = entry.queue.then(task)
    entry.queue = run.catch(() => {})
    return run
  }

  function newEntry(id, buffer, after = Promise.resolve()) {
    return {
      id,
      buffer,
      placeholder: null,
      meta: {
        sampleRate: buffer.sampleRate,
        channels: buffer.numberOfChannels,
        length: buffer.length,
        bytes: bufferBytes(buffer),
      },
      pins: 0,
      onDisk: false,
      lost: false,
      deleted: false,
      touched: ++touchSeq,
      queue: after,
    }
  }

  /** Forget an entry; its disk copy goes once whatever is running on it has finished. */
  function retire(entry) {
    entry.deleted = true
    entries.delete(entry.id)
    hot.delete(entry.id)
    account({
      resident: entry.buffer ? -entry.meta.bytes : 0,
      disk: entry.onDisk ? -entry.meta.bytes : 0,
      count: -1,
    })
    entry.buffer = null
    if (!disk) return Promise.resolve()
    const target = disk
    return serial(entry, () => target.remove(entry.id)).catch(() => {})
  }

  async function* chunksOf(buffer) {
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c)
      for (let i = 0; i < data.length; i += CHUNK_SAMPLES) yield data.slice(i, i + CHUNK_SAMPLES).buffer
    }
  }

  /** Inside the entry's queue: make sure the disk copy exists. Resolves whether it does. */
  async function persistNow(entry) {
    if (entry.deleted) return false
    if (entry.onDisk) return true
    if (!disk || stats.diskState !== 'ok' || !entry.buffer) return false
    try {
      await disk.write(entry.id, chunksOf(entry.buffer), entry.meta.bytes)
    } catch (err) {
      // The buffer is still in memory, so nothing is lost; stop spilling.
      lastDiskError = err
      setDiskState(err?.name === 'QuotaExceededError' ? 'full' : 'failed')
      return false
    }
    // Deleted while it was being written: retire() removes the file next.
    if (entry.deleted) return false
    entry.onDisk = true
    account({ disk: entry.meta.bytes })
    return true
  }

  /** Inside the entry's queue: persist, then drop the memory copy. Resolves whether it left memory. */
  async function evictNow(entry) {
    if (!entry.buffer) return false
    if (!(await persistNow(entry))) return false
    // Re-checked after the write: it may have been pinned or made hot meanwhile.
    if (entry.deleted || entry.pins > 0 || hot.has(entry.id)) return false
    entry.buffer = null
    entry.placeholder = placeholderFor(entry.id, entry.meta)
    account({ resident: -entry.meta.bytes })
    emit('evicted', { id: entry.id, placeholder: entry.placeholder })
    return true
  }

  function lose(entry, why, cause) {
    if (!entry.lost) {
      entry.lost = true
      emit('lost', { id: entry.id })
    }
    return new BufferLostError(entry.id, why, cause)
  }

  /** Read `count` samples of a cold buffer's channel from disk into `out` at `outAt`. */
  async function readDisk(entry, channel, from, count, out, outAt) {
    let bytes
    try {
      bytes = await disk.read(entry.id, (channel * entry.meta.length + from) * 4, count * 4)
    } catch (err) {
      throw lose(entry, 'the disk copy could not be read', err)
    }
    if (bytes.byteLength !== count * 4) throw lose(entry, 'the disk copy is shorter than the audio')
    out.set(new Float32Array(bytes), outAt)
  }

  /** Inside the entry's queue: bring an evicted buffer back into memory. */
  async function loadNow(entry, signal) {
    if (entry.deleted || entry.buffer) return
    if (entry.lost) throw new BufferLostError(entry.id, 'its disk copy was found damaged earlier')
    const { meta } = entry
    const size = await disk.size(entry.id)
    if (size !== meta.bytes) {
      throw lose(entry, size == null ? 'the disk copy is missing' : `the disk copy is ${size} bytes, not ${meta.bytes}`)
    }
    const buffer = createBuffer({ length: meta.length, numberOfChannels: meta.channels, sampleRate: meta.sampleRate })
    for (let c = 0; c < meta.channels; c++) {
      const data = buffer.getChannelData(c)
      for (let at = 0; at < meta.length; at += CHUNK_SAMPLES) {
        if (signal?.aborted) throw abortError()
        await readDisk(entry, c, at, Math.min(CHUNK_SAMPLES, meta.length - at), data, at)
      }
    }
    if (signal?.aborted) throw abortError()
    if (entry.deleted) return
    entry.buffer = buffer
    entry.placeholder = null
    entry.touched = ++touchSeq
    account({ resident: meta.bytes })
    emit('loaded', { id: entry.id, buffer })
  }

  /**
   * Evict cold buffers, least recently hot first, until `extraBytes` more
   * would fit under the budget. Best effort: what cannot be written stays.
   */
  async function makeRoom(extraBytes = 0, keep = new Set()) {
    if (!disk || !Number.isFinite(budget)) return
    const cold = [...entries.values()]
      .filter(e => e.buffer && e.pins === 0 && !hot.has(e.id) && !keep.has(e.id))
      .sort((a, b) => a.touched - b.touched)
    for (const entry of cold) {
      if (stats.residentBytes + extraBytes <= budget) return
      if (!entry.onDisk && stats.diskState !== 'ok') continue
      await serial(entry, () => evictNow(entry))
    }
  }

  return {
    // ── Registration ────────────────────────────────────────────────────────
    /** Add (or replace) a buffer. It is resident from this moment. */
    put(id, buffer) {
      if (!id) throw new TypeError('bufferStore.put: an id is required')
      if (!buffer) throw new TypeError(`bufferStore.put: no buffer given for "${id}"`)
      if (buffer.evicted) throw new TypeError(`bufferStore.put: "${id}" was given a placeholder, not audio`)
      const prev = entries.get(id)
      if (prev?.buffer === buffer) return
      // A replaced buffer's disk copy is removed before the new one can be written.
      const after = prev ? retire(prev) : undefined
      const entry = newEntry(id, buffer, after)
      // A pin is on the id, not on the entry: a buffer replaced while a job
      // holds it (decoded again after its disk copy was lost) is still held.
      entry.pins = prev?.pins ?? 0
      entries.set(id, entry)
      if (hotOnPut) hot.add(id)
      account({ resident: entry.meta.bytes, count: 1 })
    },

    /** Forget a buffer: its memory copy and its disk copy. Unknown ids are ignored. */
    delete(id) {
      const entry = entries.get(id)
      if (!entry) return false
      retire(entry)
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
      return {
        id,
        ...entry.meta,
        resident: !!entry.buffer,
        onDisk: entry.onDisk,
        lost: entry.lost,
        pins: entry.pins,
        hot: hot.has(id),
      }
    },

    // ── Reads ───────────────────────────────────────────────────────────────
    /**
     * `length` samples of one channel from `start`, wherever the buffer lives.
     * Samples outside the buffer read as zero. `into` is filled and returned
     * when given (it must hold `length` samples). Never loads the whole buffer.
     */
    async read(id, channel, start, length, into) {
      const entry = entryOf(id)
      const { meta } = entry
      if (!Number.isInteger(channel) || channel < 0 || channel >= meta.channels) {
        throw new RangeError(`bufferStore.read: "${id}" has no channel ${channel}`)
      }
      if (!Number.isInteger(start) || !Number.isInteger(length) || length < 0) {
        throw new RangeError('bufferStore.read: start and length must be whole numbers of samples')
      }
      const out = into ?? new Float32Array(length)
      if (out.length < length) throw new RangeError('bufferStore.read: `into` is shorter than `length`')
      const from = Math.max(0, start)
      const to = Math.min(meta.length, start + length)
      if (into) out.fill(0, 0, length)
      if (to <= from) return out
      if (entry.buffer) {
        out.set(entry.buffer.getChannelData(channel).subarray(from, to), from - start)
        return out
      }
      await serial(entry, async () => {
        if (entry.deleted) throw new UnknownBufferError(id)
        // Loaded while this read waited its turn.
        if (entry.buffer) {
          out.set(entry.buffer.getChannelData(channel).subarray(from, to), from - start)
          return
        }
        if (entry.lost) throw new BufferLostError(id, 'its disk copy was found damaged earlier')
        for (let at = from; at < to; at += CHUNK_SAMPLES) {
          await readDisk(entry, channel, at, Math.min(CHUNK_SAMPLES, to - at), out, at - start)
        }
      })
      return out
    },

    // ── Residency ───────────────────────────────────────────────────────────
    /**
     * The buffer to hand to playback and renders. For an evicted buffer, a
     * frozen placeholder with the same shape whose samples cannot be read
     * (`evicted: true`). Undefined when the id is unknown.
     */
    resident(id) {
      const entry = entries.get(id)
      return entry ? (entry.buffer ?? entry.placeholder) : undefined
    },

    /**
     * Resolve once every id's samples are in memory, loading from disk what is
     * not, after evicting cold audio to make room. Rejects with an AbortError
     * when `signal` fires (buffers already loaded stay), a BufferLostError
     * when a disk copy is gone, an UnknownBufferError for an id never put.
     */
    async ensureResident(ids, { signal } = {}) {
      if (signal?.aborted) throw abortError()
      const wanted = idsOf(ids).map(entryOf)
      const missing = wanted.filter(e => !e.buffer)
      if (!missing.length) return
      const need = missing.reduce((sum, e) => sum + e.meta.bytes, 0)
      await makeRoom(need, new Set(wanted.map(e => e.id)))
      for (const entry of missing) {
        if (signal?.aborted) throw abortError()
        await serial(entry, () => loadNow(entry, signal))
      }
    },

    /**
     * Keep buffers from being evicted until the returned function is called
     * (once). A pin does not load anything: follow it with `ensureResident`.
     * Unknown ids are skipped: a buffer released meanwhile needs no pin.
     */
    pin(ids, reason = '') {
      const held = idsOf(ids).filter(id => entries.has(id))
      for (const id of held) entries.get(id).pins++
      let released = false
      const release = () => {
        if (released) return
        released = true
        // By id: the entry may have been replaced (`put`) since the pin.
        for (const id of held) {
          const entry = entries.get(id)
          if (entry && entry.pins > 0) entry.pins--
        }
      }
      release.reason = reason
      return release
    },

    /**
     * Make sure a disk copy exists, keeping the memory copy. Resolves true
     * when every id is on disk; false when there is no disk, it is full, or a
     * write failed (the buffers are then still in memory).
     */
    async persist(ids) {
      const wanted = idsOf(ids).map(entryOf)
      let all = true
      for (const entry of wanted) all = (await serial(entry, () => persistNow(entry))) && all
      return all
    },

    /**
     * Drop the memory copy of each buffer once it is safely on disk. Hot and
     * pinned buffers are left alone, and so is everything when there is no
     * working disk. Resolves the ids that left memory.
     */
    async evict(ids) {
      const wanted = idsOf(ids).map(entryOf)
      const gone = []
      for (const entry of wanted) {
        if (hot.has(entry.id) || entry.pins > 0) continue
        if (await serial(entry, () => evictNow(entry))) gone.push(entry.id)
      }
      return gone
    },

    /** Evict cold buffers, least recently hot first, until resident bytes fit the budget. */
    trim() {
      return makeRoom(0)
    },

    // ── Policy and reporting ────────────────────────────────────────────────
    /** The buffers that must stay in memory. Ids the store does not hold are dropped. */
    setHot(ids) {
      hot = new Set(idsOf(ids).filter(id => entries.has(id)))
      for (const id of hot) entries.get(id).touched = ++touchSeq
    },

    isHot(id) {
      return hot.has(id)
    },

    /** The resident bytes `trim` and loads try to stay under. Infinity = never evict for room. */
    setBudget(bytes) {
      budget = bytes
    },

    /**
     * Give the store its disk, once, after it was created without one (the
     * disk opens asynchronously; the store exists from the first import).
     */
    attachDisk(target) {
      if (!target) return
      if (disk) throw new Error('bufferStore.attachDisk: a disk is already attached')
      disk = target
      setDiskState('ok')
    },

    /** Live counters. Read them; subscribe to 'stats' to follow them. */
    stats,

    /** The error behind a 'full' or 'failed' disk state, for logs; null while the disk works. */
    get lastDiskError() {
      return lastDiskError
    },

    /** Subscribe to 'stats', 'evicted', 'loaded' or 'lost'. Returns the unsubscribe. */
    on(event, fn) {
      const set = listeners[event]
      if (!set) throw new Error(`bufferStore.on: unknown event "${event}"`)
      set.add(fn)
      return () => set.delete(fn)
    },
  }
}
