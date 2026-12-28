/**
 * Sources: the audio a segment names by `sourceBufferId`
 * (design: docs/disk-backed-audio-stage-2.md, steps 1 and 2).
 *
 * A segment holds no audio. It is `{ id, sourceBufferId, sourceStart,
 * sourceEnd, outputStart }`, or silence: `{ id, sourceBufferId: null,
 * duration, outputStart }`. Everything that needs samples, or a source's rate,
 * channel count or length, asks here.
 *
 * ⚠ A SOURCE IS STORED IN CHUNKS (platform/sourceStore.js), so there is no
 * whole AudioBuffer to index. Read samples with:
 *
 *   copySamples(id, ch, start, length, out, outAt)   copy a range out
 *   sourceSamples(id, ch, start, end)                a range as one array (a view when it lies in one chunk)
 *   forEachRun(id, ch, start, end, fn)               visit a range chunk by chunk, no copy
 *   sourcePieces(id, start, end)                     the chunk AudioBuffers of a range
 *
 * Playback asks by CHUNK, without touching samples, because a chunk it will
 * need may not be in memory yet (step 3):
 *
 *   chunkRuns(id, start, end)        which chunks a range lies in: { chunk, from, to, at }
 *   chunkBuffer(id, n)               that chunk's AudioBuffer, or null while it is out of memory
 *   holdChunks(id, first, last)      keep them in memory once there, and load them: { release, ready }
 *
 * All four clamp the range to the source, and take channel `ch` or the
 * source's LAST channel when it has fewer (a mono clip in a stereo file: it
 * stands in for both sides, as on the waveform and in playback).
 * `sourceBuffer` / `segmentBuffer` give the whole AudioBuffer of a source that
 * is ONE chunk (or a scratch source) and throw for one in several: tests and
 * small clips only.
 *
 * The editor installs its store once (`setSourceStore`); the audio modules
 * stay free of the framework and tests install a store of their own
 * (test/helpers/sources.js).
 *
 * ⚠ Every read THROWS for audio that is out of memory (EvictedBufferError) or
 * unknown (UnknownBufferError); none returns silence. `sourceInfo` needs no
 * audio in memory.
 *
 * SCRATCH SOURCES are buffers a render makes for its own segment list and
 * never commits (the Effect Chain's running result). They live here, outside
 * the store, whole (a render's result is one array until step 6), so they are
 * never counted, cut up, moved to disk, or released as unreferenced while the
 * render that made them still reads them.
 */
import { UnknownBufferError } from '../platform/bufferStore.js'
import { isSilence } from './operations.js'

export { isSilence }

let store = null
/** id → { buffer, holds } */
const scratch = new Map()

/** Install the store segments are read from. Returns the one it replaces. */
export function setSourceStore(next) {
  const prev = store
  store = next
  return prev
}

/**
 * Start writing a new source a chunk at a time, straight to disk (the store's
 * `begin`): what a streamed render writes its output through. Null when the
 * installed store has no writer.
 */
export function beginSource(id, shape) {
  return store?.begin ? store.begin(id, shape) : null
}

/** Frames per chunk of the installed store. */
export function sourceChunkFrames() {
  return store?.chunkFrames ?? null
}

/** The whole AudioBuffer of a source in ONE chunk (or a scratch source). Throws while it is out of memory, when unknown, or for a source in several chunks. */
export function sourceBuffer(id) {
  const local = scratch.get(id)
  if (local) return local.buffer
  const buffer = store?.buffer(id)
  if (!buffer) throw new UnknownBufferError(id)
  return buffer
}

/**
 * A source's shape, whether or not its audio is in memory, or null when unknown.
 * @returns {{ sampleRate: number, channels: number, length: number, duration: number, resident: boolean } | null}
 */
export function sourceInfo(id) {
  const local = scratch.get(id)?.buffer
  if (local) {
    return {
      sampleRate: local.sampleRate,
      channels: local.numberOfChannels,
      length: local.length,
      duration: local.length / local.sampleRate,
      resident: true,
    }
  }
  const shape = id == null ? null : store?.shape(id)
  if (!shape) return null
  return {
    sampleRate: shape.sampleRate,
    channels: shape.channels,
    length: shape.length,
    duration: shape.length / shape.sampleRate,
    resident: store.isResident(id),
  }
}

/**
 * Visit source frames [start, end) of channel `ch`, clamped to the source, one
 * run per chunk and in order: `fn(data, from, to, at)`, where `data[from..to)`
 * are the samples and `at` is the source frame of `data[from]`. No copy.
 */
export function forEachRun(id, ch, start, end, fn) {
  const local = scratch.get(id)?.buffer
  if (local) {
    // A scratch buffer is whole: one run. (Test stand-ins may carry only getChannelData.)
    const data = local.getChannelData(Math.min(ch, (local.numberOfChannels ?? ch + 1) - 1))
    const from = Math.max(0, start)
    const to = Math.min(data.length, end)
    if (to > from) fn(data, from, to, from)
    return
  }
  const shape = store?.shape(id)
  if (!shape) throw new UnknownBufferError(id)
  const from = Math.max(0, start)
  const to = Math.min(shape.length, end)
  if (to <= from) return
  const channel = Math.min(ch, shape.channels - 1)
  const size = shape.chunkFrames
  for (let n = Math.floor(from / size); n * size < to; n++) {
    const base = n * size
    const a = Math.max(from, base)
    fn(store.chunk(id, n).getChannelData(channel), a - base, Math.min(to, base + size) - base, a)
  }
}

/**
 * Copy `length` frames of channel `ch` from source frame `start` into `out`,
 * frame `start` landing at `out[outAt]`. Frames outside the source are left as
 * they are in `out`. Returns the number of frames copied.
 */
export function copySamples(id, ch, start, length, out, outAt = 0) {
  let copied = 0
  forEachRun(id, ch, start, start + length, (data, from, to, at) => {
    out.set(data.subarray(from, to), outAt + (at - start))
    copied += to - from
  })
  return copied
}

/**
 * Source frames [start, end) of channel `ch`, clamped to the source, as one
 * array: `result[i]` is frame `max(0, start) + i`. A VIEW of the stored audio
 * when the range lies in one chunk (never write to it), a copy when it spans
 * several. Keep ranges short of whole files; visit those with `forEachRun`.
 */
export function sourceSamples(id, ch, start, end) {
  let only = null
  let runs = 0
  forEachRun(id, ch, start, end, (data, from, to) => {
    runs++
    if (runs === 1) only = data.subarray(from, to)
  })
  if (runs === 0) return new Float32Array(0)
  if (runs === 1) return only
  const from = Math.max(0, start)
  const out = new Float32Array(Math.min(sourceInfo(id).length, end) - from)
  copySamples(id, ch, from, out.length, out)
  return out
}

/**
 * The AudioBuffers that hold source frames [start, end), in order, for
 * playback: `{ buffer, from, to, at }`, where frames `from..to` of `buffer`
 * are source frames `at..at + (to - from)`.
 */
export function sourcePieces(id, start, end) {
  const local = scratch.get(id)?.buffer
  if (local) {
    const from = Math.max(0, start)
    const to = Math.min(local.length ?? local.getChannelData(0).length, end)
    return to > from ? [{ buffer: local, from, to, at: from }] : []
  }
  const shape = store?.shape(id)
  if (!shape) throw new UnknownBufferError(id)
  const from = Math.max(0, start)
  const to = Math.min(shape.length, end)
  const size = shape.chunkFrames
  const out = []
  for (let n = Math.floor(from / size); n * size < to; n++) {
    const base = n * size
    const a = Math.max(from, base)
    out.push({ buffer: store.chunk(id, n), from: a - base, to: Math.min(to, base + size) - base, at: a })
  }
  return out
}

/**
 * The chunks frames [start, end) of a source lie in, clamped to the source,
 * WITHOUT touching its audio: `{ chunk, from, to, at }` per chunk, `from` /
 * `to` frames inside that chunk and `at` the source frame `from` is. A scratch
 * source is one chunk.
 */
export function chunkRuns(id, start, end) {
  const local = scratch.get(id)?.buffer
  const out = []
  if (local) {
    const length = local.length ?? local.getChannelData(0).length
    const a = Math.max(0, start)
    const b = Math.min(length, end)
    if (b > a) out.push({ chunk: 0, from: a, to: b, at: a })
    return out
  }
  const shape = store?.shape(id)
  if (!shape) throw new UnknownBufferError(id)
  const a = Math.max(0, start)
  const b = Math.min(shape.length, end)
  for (let n = Math.floor(a / shape.chunkFrames); n * shape.chunkFrames < b; n++) {
    const base = n * shape.chunkFrames
    out.push({ chunk: n, from: Math.max(a, base) - base, to: Math.min(b, base + shape.chunkFrames) - base, at: Math.max(a, base) })
  }
  return out
}

/** How many chunks a source is stored in (a scratch source: one). */
export function chunkCount(id) {
  if (scratch.has(id)) return 1
  const shape = store?.shape(id)
  if (!shape) throw new UnknownBufferError(id)
  return shape.chunks
}

/** The AudioBuffer of a source's nth chunk, or NULL while it is out of memory. Throws when the source is unknown. */
export function chunkBuffer(id, n) {
  const local = scratch.get(id)
  if (local) return local.buffer
  if (!store?.has(id)) throw new UnknownBufferError(id)
  return store.chunkResident(id, n) ? store.chunk(id, n) : null
}

const settled = Promise.resolve()

// Called when a chunk's disk copy is gone: resolves true once the source's
// audio is back in the store (the editor decodes the opened file again).
let lostHandler = null

/** Install what brings a lost source back: `async (sourceId, err) => boolean`. Returns the one it replaces. */
export function setLostAudioHandler(next) {
  const prev = lostHandler
  lostHandler = next
  return prev
}

async function loadChunks(id, first, last) {
  for (let attempt = 0; ; attempt++) {
    try {
      await store.ensureChunks(id, first, last)
      return
    } catch (err) {
      if (err?.name !== 'BufferLostError' || attempt >= 2 || !lostHandler) throw err
      if (!(await lostHandler(err.bufferId ?? id, err))) throw err
    }
  }
}

/**
 * Hold chunks `first`..`last` of a source for a reader that will need them
 * soon: they are pinned (not evicted once in memory) and loaded. `ready`
 * resolves when all are in memory, and rejects when one cannot be loaded (its
 * disk copy is lost and the source could not be brought back); `release()`
 * lets them go. Loads nothing that is there.
 */
export function holdChunks(id, first, last = first, why = '') {
  if (scratch.has(id)) return { release() {}, ready: settled }
  if (!store?.has(id)) throw new UnknownBufferError(id)
  const release = store.pinChunks(id, first, last, why)
  let resident = true
  for (let n = first; n <= last && resident; n++) resident = store.chunkResident(id, n)
  return { release, ready: resident ? settled : loadChunks(id, first, last) }
}

/** Whether source frames [start, end) are all in memory. */
export function samplesResident(id, start, end) {
  if (scratch.has(id)) return true
  for (const run of chunkRuns(id, start, end)) if (!store.chunkResident(id, run.chunk)) return false
  return true
}

// Loads asked for by drawing code and not yet in, by "<id>:<first>-<last>".
const wanted = new Set()

/**
 * Ask for source frames [start, end) to be brought into memory, without
 * waiting: for drawing code, which draws what it can now and again when the
 * store says the audio has loaded (its 'loaded' event). Asking twice for the
 * same chunks while they load does nothing.
 */
export function wantSamples(id, start, end) {
  const runs = chunkRuns(id, start, end)
  if (!runs.length) return
  const first = runs[0].chunk
  const last = runs[runs.length - 1].chunk
  const key = `${id}:${first}-${last}`
  if (wanted.has(key)) return
  wanted.add(key)
  const held = holdChunks(id, first, last, 'draw')
  held.ready.catch(err => console.warn('Could not load audio to draw:', err)).finally(() => {
    held.release()
    wanted.delete(key)
  })
}

/** The AudioBuffer a segment plays, or null for silence. Throws as `sourceBuffer` does. */
export function segmentBuffer(seg) {
  return isSilence(seg) ? null : sourceBuffer(seg.sourceBufferId)
}

/** Whether a segment's audio is known and out of memory. */
export function isEvictedSegment(seg) {
  return !isSilence(seg) && sourceInfo(seg.sourceBufferId)?.resident === false
}

/**
 * Make `buffer` readable as source `id` until the returned function is called.
 * For a render's own intermediate results; the id must not be a stored one.
 * Holding the same id again (with the same buffer) counts, and it goes when
 * the last hold is released.
 */
export function holdScratchSource(id, buffer) {
  if (!id || !buffer) throw new TypeError('holdScratchSource needs an id and a buffer')
  const entry = scratch.get(id)
  if (entry && entry.buffer !== buffer) throw new Error(`Scratch source "${id}" is already held with other audio`)
  if (entry) entry.holds++
  else scratch.set(id, { buffer, holds: 1 })
  let released = false
  return () => {
    if (released) return
    released = true
    const held = scratch.get(id)
    if (held && --held.holds <= 0) scratch.delete(id)
  }
}
