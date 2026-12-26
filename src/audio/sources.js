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
 *   sourcePieces(id, start, end)                     the chunk AudioBuffers of a range, for playback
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
