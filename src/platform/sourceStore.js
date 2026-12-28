/**
 * The source store: every piece of audio a segment can name, cut into chunks
 * (design: docs/disk-backed-audio-stage-2.md, section 4.1; step 2).
 *
 * A SOURCE is what a buffer id names: one decoded file, one apply's output.
 * The store keeps a record per source (rate, channels, length in frames) and
 * its audio as CHUNKS of `chunkFrames` frames; the last chunk holds what is
 * left. A source shorter than one chunk has one chunk, and that chunk is the
 * very AudioBuffer it was put with (no copy). There is no "small file" path.
 *
 * A chunk is one buffer of the chunk store underneath (platform/bufferStore.js,
 * stage 1's store), under the id `<sourceId>.c<n>`. Memory or disk, write-
 * behind, verified eviction, the full-disk rule: all of that is the chunk
 * store's, per chunk. So a source can be partly in memory.
 *
 * The interface is the buffer store's, by SOURCE id, so the editor and the
 * residency policy use it as they used that one:
 *
 *   put / delete / has / ids / meta / shape         registration; sync
 *   copySamples(id, channel, start, length, out)    sync; throws EvictedBufferError
 *   chunk(id, n)                                    one chunk's AudioBuffer; throws likewise
 *   read(id, channel, start, length)                async; from memory or disk
 *   ensureResident / pin / persist / evict / setHot / trim
 *   stats, on('stats' | 'evicted' | 'loaded' | 'lost')
 *
 * `buffer(id)` is the whole AudioBuffer of a source that has ONE chunk. For a
 * source in several chunks it throws: no whole buffer exists, and building one
 * would undo the point. Read with `copySamples`, or per chunk.
 *
 * Still true in step 2: the policy keeps a hot source's every chunk in memory.
 * Residency by position (the playhead's chunks, not the file) is step 4.
 *
 * No framework imports.
 */

import { createBufferStore, EvictedBufferError, UnknownBufferError } from './bufferStore.js'

/**
 * Frames per chunk: 2^19, 10.9 s at 48 kHz, 4.2 MB of stereo float32.
 * Settled by step 2's measurements (`npm run chunks:check`): shorter chunks
 * multiply the files on disk without loading any faster per second of audio.
 */
export const SOURCE_CHUNK_FRAMES = 1 << 19

/** The chunk store's id (and the stem of the disk file) of a source's nth chunk. */
export const chunkIdOf = (sourceId, index) => `${sourceId}.c${index}`

/** How many chunks a source of `length` frames is stored as: at least one. */
export const chunkCountOf = (length, chunkFrames = SOURCE_CHUNK_FRAMES) => Math.max(1, Math.ceil(length / chunkFrames))

const defaultCreateBuffer = ({ length, numberOfChannels, sampleRate }) =>
  new AudioBuffer({ length, numberOfChannels, sampleRate })

/**
 * @param {object} [options]  the chunk store's (`disk`, `budgetBytes`, `createBuffer`, `hotOnPut`), plus:
 * @param {number} [options.chunkFrames]  frames per chunk; tests use a small one
 */
export function createSourceStore({
  chunkFrames = SOURCE_CHUNK_FRAMES, createBuffer = defaultCreateBuffer, hotOnPut = false, ...chunkOptions
} = {}) {
  if (!Number.isInteger(chunkFrames) || chunkFrames < 1) throw new RangeError('createSourceStore: chunkFrames must be a whole number of frames')
  const chunks = createBufferStore({ ...chunkOptions, createBuffer, hotOnPut })
  /** source id → record */
  const sources = new Map()
  /** chunk id → { rec, index } */
  const owners = new Map()
  let hotSources = new Set()
  /** chunk ids that must stay in memory though their source is not hot as a whole */
  let hotWindow = new Set()
  const listeners = { stats: new Set(), evicted: new Set(), loaded: new Set(), lost: new Set() }
  const stats = { count: 0, chunkCount: 0, residentBytes: 0, diskBytes: 0, diskState: chunks.stats.diskState }

  function emit(event, payload) {
    for (const fn of listeners[event]) {
      try { fn(payload) } catch (err) { console.error(`sourceStore: a "${event}" listener threw`, err) }
    }
  }

  chunks.on('stats', (s) => {
    stats.residentBytes = s.residentBytes
    stats.diskBytes = s.diskBytes
    stats.diskState = s.diskState
    stats.chunkCount = s.count
    stats.count = sources.size
    emit('stats', stats)
  })
  chunks.on('evicted', ({ id }) => {
    const owner = owners.get(id)
    if (!owner) return
    owner.rec.residentChunks--
    emit('evicted', { id: owner.rec.id, chunk: owner.index })
  })
  chunks.on('loaded', ({ id }) => {
    const owner = owners.get(id)
    if (!owner) return
    owner.rec.residentChunks++
    emit('loaded', { id: owner.rec.id, chunk: owner.index })
  })
  chunks.on('persisted', ({ id }) => {
    const owner = owners.get(id)
    if (owner) owner.rec.diskChunks++
  })
  chunks.on('lost', ({ id }) => {
    const owner = owners.get(id)
    if (!owner) return
    owner.rec.lostChunks++
    emit('lost', { id: owner.rec.id, chunk: owner.index })
  })

  function recOf(id) {
    const rec = sources.get(id)
    if (!rec) throw new UnknownBufferError(id)
    return rec
  }

  const idsOf = ids => (typeof ids === 'string' ? [ids] : [...(ids ?? [])])
  /** The chunk ids of every source named; an unknown source throws unless `skipUnknown`. */
  function chunkIdsOf(ids, { skipUnknown = false } = {}) {
    const out = []
    for (const id of idsOf(ids)) {
      const rec = skipUnknown ? sources.get(id) : recOf(id)
      if (rec) out.push(...rec.chunkIds)
    }
    return out
  }

  /** An error about a chunk, re-addressed to its source: callers know sources only. */
  function forSource(err) {
    const owner = owners.get(err?.bufferId)
    if (owner) {
      err.chunkId = err.bufferId
      err.bufferId = owner.rec.id
    }
    return err
  }

  function forget(rec) {
    for (const chunkId of rec.chunkIds) {
      owners.delete(chunkId)
      chunks.delete(chunkId)
    }
  }

  function chunkBuffer(rec, index) {
    let buffer
    try {
      buffer = chunks.buffer(rec.chunkIds[index])
    } catch (err) {
      if (err instanceof EvictedBufferError) throw new EvictedBufferError(rec.id)
      throw err
    }
    if (!buffer) throw new UnknownBufferError(rec.id)
    return buffer
  }

  return {
    chunkFrames,

    // ── Registration ────────────────────────────────────────────────────────
    /**
     * Add (or replace) a source. Its audio is in memory from this moment, cut
     * into chunks; `buffer` itself is kept only when it is the one chunk.
     */
    put(id, buffer) {
      if (!id) throw new TypeError('sourceStore.put: an id is required')
      if (!buffer) throw new TypeError(`sourceStore.put: no buffer given for "${id}"`)
      const prev = sources.get(id)
      // Test stand-ins may carry no `length`: their samples' length then, or no frames at all.
      const length = Number.isFinite(buffer.length) ? buffer.length : (buffer.getChannelData?.(0)?.length ?? 0)
      const count = chunkCountOf(length, chunkFrames)
      if (prev && count === 1 && prev.chunkIds.length === 1 && chunks.meta(prev.chunkIds[0])?.resident
        && chunks.buffer(prev.chunkIds[0]) === buffer) return
      const { sampleRate, numberOfChannels: channels } = buffer
      const rec = {
        id,
        shape: Object.freeze({ sampleRate, channels, length, chunkFrames, chunks: count }),
        bytes: length * channels * 4,
        chunkIds: Array.from({ length: count }, (_, n) => chunkIdOf(id, n)),
        residentChunks: count,
        diskChunks: 0,
        lostChunks: 0,
      }
      // Chunks the old audio had and the new does not. The ones it shares are
      // replaced by `put` below, which keeps a pin held on them.
      if (prev) {
        for (const chunkId of prev.chunkIds.slice(count)) chunks.delete(chunkId)
        for (const chunkId of prev.chunkIds) owners.delete(chunkId)
      }
      sources.set(id, rec)
      if (hotOnPut) hotSources.add(id)
      for (let n = 0; n < count; n++) {
        let piece = buffer
        if (count > 1) {
          const from = n * chunkFrames
          const to = Math.min(length, from + chunkFrames)
          piece = createBuffer({ length: to - from, numberOfChannels: channels, sampleRate })
          for (let c = 0; c < channels; c++) piece.getChannelData(c).set(buffer.getChannelData(c).subarray(from, to))
        }
        // The owner first: `put` reports its bytes through 'stats' at once.
        owners.set(rec.chunkIds[n], { rec, index: n })
        chunks.put(rec.chunkIds[n], piece)
      }
    },

    /**
     * Add a source a chunk at a time (a streamed import): each chunk is
     * written to disk and dropped from memory as it arrives, so the source is
     * never in memory whole. It joins the store at `finish()`; until then no
     * reader sees it. Every chunk but the last holds exactly `chunkFrames`.
     *
     *   const w = store.begin(id, { sampleRate, channels })
     *   await w.append(buffer)   // → true when it left memory, false when it had to stay
     *   w.finish()               // → the source's shape
     *   w.abort()                // forget what was written
     */
    begin(id, { sampleRate, channels }) {
      if (!id) throw new TypeError('sourceStore.begin: an id is required')
      if (sources.has(id)) throw new Error(`sourceStore.begin: "${id}" is already in the store`)
      const rec = { id, shape: null, bytes: 0, chunkIds: [], residentChunks: 0, diskChunks: 0, lostChunks: 0 }
      let length = 0
      let state = 'open'
      let short = false
      return {
        get length() { return length },
        async append(buffer) {
          if (state !== 'open') throw new Error(`sourceStore: the writer for "${id}" is ${state}`)
          if (short) throw new Error('sourceStore: only the last chunk may be shorter than chunkFrames')
          if (buffer.length > chunkFrames || buffer.length < 1) throw new RangeError(`sourceStore: a chunk of ${buffer.length} frames`)
          if (buffer.numberOfChannels !== channels || buffer.sampleRate !== sampleRate) throw new Error('sourceStore: a chunk in another format than its source')
          short = buffer.length < chunkFrames
          const index = rec.chunkIds.length
          const chunkId = chunkIdOf(id, index)
          rec.chunkIds.push(chunkId)
          rec.residentChunks++
          owners.set(chunkId, { rec, index })
          chunks.put(chunkId, buffer, { hot: false })
          length += buffer.length
          if (!(await chunks.persist(chunkId))) return false
          if (state !== 'open') return false
          await chunks.evict(chunkId)
          return chunks.meta(chunkId)?.resident === false
        },
        finish() {
          if (state !== 'open') throw new Error(`sourceStore: the writer for "${id}" is ${state}`)
          if (sources.has(id)) throw new Error(`sourceStore.begin: "${id}" is already in the store`)
          state = 'finished'
          rec.shape = Object.freeze({ sampleRate, channels, length, chunkFrames, chunks: rec.chunkIds.length })
          rec.bytes = length * channels * 4
          sources.set(id, rec)
          stats.count = sources.size
          emit('stats', stats)
          return rec.shape
        },
        abort() {
          if (state !== 'open') return
          state = 'aborted'
          forget(rec)
        },
      }
    },

    /** Whether a chunk's disk copy was found missing or damaged (and it is not in memory). */
    chunkLost(id, index) {
      const chunkId = sources.get(id)?.chunkIds[index]
      return chunkId ? chunks.meta(chunkId)?.lost === true : false
    },

    /**
     * Put one chunk's audio back (decoded again from the file it came from).
     * It is written to disk again and leaves memory unless something holds it.
     */
    async restoreChunk(id, index, buffer) {
      const rec = recOf(id)
      const chunkId = rec.chunkIds[index]
      if (!chunkId) throw new RangeError(`sourceStore: "${id}" has no chunk ${index}`)
      const frames = Math.min(chunkFrames, rec.shape.length - index * chunkFrames)
      if (buffer.length !== frames || buffer.numberOfChannels !== rec.shape.channels) throw new Error('sourceStore: a restored chunk of another shape')
      const before = chunks.meta(chunkId)
      chunks.put(chunkId, buffer, { hot: chunks.isHot(chunkId) })
      if (!before?.resident) rec.residentChunks++
      if (before?.onDisk) rec.diskChunks--
      if (before?.lost) rec.lostChunks--
      emit('loaded', { id, chunk: index })
      if (await chunks.persist(chunkId)) await chunks.evict(chunkId)
    },

    /** Forget a source: every chunk, in memory and on disk. Unknown ids are ignored. */
    delete(id) {
      const rec = sources.get(id)
      if (!rec) return false
      sources.delete(id)
      hotSources.delete(id)
      forget(rec)
      return true
    },

    has(id) {
      return sources.has(id)
    },

    ids() {
      return [...sources.keys()]
    },

    /**
     * A source's fixed shape, with no allocation: `{ sampleRate, channels,
     * length, chunkFrames, chunks }` (frozen), or null. For readers on a hot path.
     */
    shape(id) {
      return sources.get(id)?.shape ?? null
    },

    /** Whether every chunk of a source is in memory; null when the id is unknown. No allocation. */
    isResident(id) {
      const rec = sources.get(id)
      return rec ? rec.residentChunks === rec.chunkIds.length : null
    },

    /** What is known about a source without touching its samples, or null. */
    meta(id) {
      const rec = sources.get(id)
      if (!rec) return null
      const count = rec.chunkIds.length
      let pins = 0
      for (const chunkId of rec.chunkIds) pins = Math.max(pins, chunks.meta(chunkId)?.pins ?? 0)
      return {
        id,
        ...rec.shape,
        bytes: rec.bytes,
        /** Every chunk is in memory. */
        resident: rec.residentChunks === count,
        residentChunks: rec.residentChunks,
        /** Every chunk has a disk copy. */
        onDisk: rec.diskChunks === count,
        lost: rec.lostChunks > 0,
        pins,
        hot: hotSources.has(id),
      }
    },

    // ── Reads ───────────────────────────────────────────────────────────────
    /**
     * Copy `length` frames of one channel from `start` into `out` at `outAt`,
     * synchronously, from the chunks in memory. Frames outside the source are
     * not written (zeros in a fresh array). Throws an EvictedBufferError when
     * a chunk it needs is out of memory; it never returns silence for it.
     * @returns {number} frames copied
     */
    copySamples(id, channel, start, length, out, outAt = 0) {
      const rec = recOf(id)
      const { shape } = rec
      const from = Math.max(0, start)
      const to = Math.min(shape.length, start + length)
      if (to <= from) return 0
      for (let n = Math.floor(from / chunkFrames); n * chunkFrames < to; n++) {
        const base = n * chunkFrames
        const a = Math.max(from, base)
        const b = Math.min(to, base + chunkFrames)
        out.set(chunkBuffer(rec, n).getChannelData(channel).subarray(a - base, b - base), outAt + (a - start))
      }
      return to - from
    },

    /** The AudioBuffer of a source's nth chunk. Throws while it is out of memory. */
    chunk(id, index) {
      const rec = recOf(id)
      if (!Number.isInteger(index) || index < 0 || index >= rec.chunkIds.length) {
        throw new RangeError(`sourceStore.chunk: "${id}" has no chunk ${index}`)
      }
      return chunkBuffer(rec, index)
    },

    /**
     * `length` samples of one channel from `start`, wherever each chunk lives.
     * Samples outside the source read as zero. `into` is filled and returned
     * when given. Loads no chunk into memory.
     */
    async read(id, channel, start, length, into) {
      const rec = recOf(id)
      const { shape } = rec
      if (!Number.isInteger(channel) || channel < 0 || channel >= shape.channels) {
        throw new RangeError(`sourceStore.read: "${id}" has no channel ${channel}`)
      }
      if (!Number.isInteger(start) || !Number.isInteger(length) || length < 0) {
        throw new RangeError('sourceStore.read: start and length must be whole numbers of samples')
      }
      const out = into ?? new Float32Array(length)
      if (out.length < length) throw new RangeError('sourceStore.read: `into` is shorter than `length`')
      if (into) out.fill(0, 0, length)
      const from = Math.max(0, start)
      const to = Math.min(shape.length, start + length)
      for (let n = Math.floor(from / chunkFrames); n * chunkFrames < to; n++) {
        const base = n * chunkFrames
        const a = Math.max(from, base)
        const b = Math.min(to, base + chunkFrames)
        // Replaced or deleted while an earlier chunk was being read.
        if (sources.get(id) !== rec) throw new UnknownBufferError(id)
        try {
          await chunks.read(rec.chunkIds[n], channel, a - base, b - a, out.subarray(a - start, b - start))
        } catch (err) {
          throw forSource(err)
        }
      }
      return out
    },

    /**
     * The whole AudioBuffer of a source stored as ONE chunk; undefined when
     * the id is unknown. Throws an EvictedBufferError while it is out of
     * memory, and an Error for a source in several chunks.
     */
    buffer(id) {
      const rec = sources.get(id)
      if (!rec) return undefined
      if (rec.chunkIds.length > 1) {
        throw new Error(`Source "${id}" is stored in ${rec.chunkIds.length} chunks: read it with copySamples`)
      }
      return chunkBuffer(rec, 0)
    },

    // ── Residency ───────────────────────────────────────────────────────────
    /** Resolve once every chunk of every source named is in memory. Rejects as the chunk store does, by source id. */
    async ensureResident(ids, options) {
      const wanted = chunkIdsOf(ids)
      try {
        await chunks.ensureResident(wanted, options)
      } catch (err) {
        throw forSource(err)
      }
    },

    /** Keep every chunk of these sources from being evicted until the returned function is called. Loads nothing. */
    pin(ids, reason = '') {
      return chunks.pin(chunkIdsOf(ids, { skipUnknown: true }), reason)
    },

    // ── Residency by chunk (rolling playback; step 4's position windows) ────
    /** Whether a source's nth chunk is in memory. False for an unknown source or chunk. No allocation. */
    chunkResident(id, index) {
      const chunkId = sources.get(id)?.chunkIds[index]
      return chunkId ? chunks.meta(chunkId)?.resident === true : false
    },

    /**
     * Keep chunks `first`..`last` of a source from being evicted until the
     * returned function is called. Loads nothing; an unknown source or a
     * chunk past its end is skipped.
     */
    pinChunks(id, first, last = first, reason = '') {
      const rec = sources.get(id)
      return chunks.pin(rec ? rec.chunkIds.slice(Math.max(0, first), last + 1) : [], reason)
    },

    /** Resolve once chunks `first`..`last` of a source are in memory. Rejects as `ensureResident` does. */
    async ensureChunks(id, first, last = first, options) {
      const rec = recOf(id)
      try {
        await chunks.ensureResident(rec.chunkIds.slice(Math.max(0, first), last + 1), options)
      } catch (err) {
        throw forSource(err)
      }
    },

    /** Make sure every chunk has a disk copy, keeping memory. Resolves whether all of them do. */
    persist(ids) {
      return chunks.persist(chunkIdsOf(ids))
    },

    /**
     * Drop from memory every chunk of these sources that is safely on disk.
     * Hot and pinned CHUNKS are left alone. Resolves the ids of the sources
     * that lost a chunk and now have none in memory.
     */
    async evict(ids) {
      const wanted = idsOf(ids).map(recOf)
      const gone = []
      for (const rec of wanted) {
        const left = await chunks.evict(rec.chunkIds)
        if (left.length && sources.get(rec.id) === rec && rec.residentChunks === 0) gone.push(rec.id)
      }
      return gone
    },

    trim() {
      return chunks.trim()
    },

    // ── Policy and reporting ────────────────────────────────────────────────
    /**
     * What must stay in memory: every chunk of the sources in `ids`, and the
     * chunks named in `windows` (source id → chunk numbers) of sources that
     * are not hot as a whole — the chunks round a playhead or a selection's
     * edges. Unknown ids and chunks are dropped. Being hot does not load a
     * chunk; it only keeps it once it is in memory.
     */
    setHot(ids, windows = null) {
      hotSources = new Set(idsOf(ids).filter(id => sources.has(id)))
      hotWindow = new Set()
      for (const [id, numbers] of windows ?? []) {
        const rec = sources.get(id)
        if (!rec || hotSources.has(id)) continue
        for (const n of numbers) if (rec.chunkIds[n]) hotWindow.add(rec.chunkIds[n])
      }
      chunks.setHot([...chunkIdsOf(hotSources), ...hotWindow])
    },

    /** Whether one chunk must stay in memory. */
    chunkHot(id, index) {
      const chunkId = sources.get(id)?.chunkIds[index]
      return !!chunkId && (hotSources.has(id) || hotWindow.has(chunkId))
    },

    /** Whether EVERY chunk of a source must stay in memory. */
    isHot(id) {
      return hotSources.has(id)
    },

    setBudget(bytes) {
      chunks.setBudget(bytes)
    },

    attachDisk(target) {
      chunks.attachDisk(target)
    },

    /** Live counters: `count` sources in `chunkCount` chunks, bytes in memory and on disk, the disk's state. */
    stats,

    get lastDiskError() {
      return chunks.lastDiskError
    },

    /** Subscribe to 'stats', or to 'evicted' / 'loaded' / 'lost' (`{ id, chunk }`, one per chunk). Returns the unsubscribe. */
    on(event, fn) {
      const set = listeners[event]
      if (!set) throw new Error(`sourceStore.on: unknown event "${event}"`)
      set.add(fn)
      return () => set.delete(fn)
    },
  }
}
