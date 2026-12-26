/**
 * Sources: the audio a segment names by `sourceBufferId`
 * (design: docs/disk-backed-audio-stage-2.md, step 1).
 *
 * A segment holds no audio. It is `{ id, sourceBufferId, sourceStart,
 * sourceEnd, outputStart }`, or silence: `{ id, sourceBufferId: null,
 * duration, outputStart }`. Everything that needs samples, or a source's rate,
 * channel count or length, asks here.
 *
 * The editor installs its buffer store once (`setSourceStore`); the audio
 * modules stay free of the framework and tests install a store of their own
 * (test/helpers/sources.js).
 *
 * ⚠ `sourceBuffer` THROWS for audio that is out of memory
 * (EvictedBufferError) or unknown (UnknownBufferError); it never returns
 * silence. `sourceInfo` needs no audio in memory.
 *
 * SCRATCH SOURCES are buffers a render makes for its own segment list and
 * never commits (the Effect Chain's running result). They live here, outside
 * the store, so they are never counted, moved to disk, or released as
 * unreferenced while the render that made them still reads them.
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

/** The AudioBuffer of a source. Throws while it is out of memory, or when unknown. */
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
  const meta = id == null ? null : store?.meta(id)
  if (!meta) return null
  return {
    sampleRate: meta.sampleRate,
    channels: meta.channels,
    length: meta.length,
    duration: meta.length / meta.sampleRate,
    resident: meta.resident,
  }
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
