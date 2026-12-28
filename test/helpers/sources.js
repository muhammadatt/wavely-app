/**
 * Segments for tests. A segment names its audio by id (src/audio/sources.js),
 * so a test that hands a reader a buffer of its own registers it first:
 *
 *   const segments = [audioSeg(buffer, { sourceEnd: 2 })]
 *
 * The buffer is held as a scratch source for the rest of the test file, which
 * needs no store and sits beside the editor's own when a test imports that.
 * Anything shaped enough like an AudioBuffer for the code under test will do.
 */
import { holdScratchSource } from '../../src/audio/sources.js'

let seq = 0
const ids = new WeakMap()

/** The id `buffer` is readable under: the same one each time for one buffer. */
export function sourceId(buffer) {
  let id = ids.get(buffer)
  if (!id) {
    id = `test-source-${++seq}`
    ids.set(buffer, id)
    holdScratchSource(id, buffer)
  }
  return id
}

/** An audio segment playing `buffer`. `sourceEnd` defaults to the buffer's duration. */
export function audioSeg(buffer, { id, sourceStart = 0, sourceEnd = buffer.duration, outputStart = 0 } = {}) {
  const seg = { sourceBufferId: sourceId(buffer), sourceStart, sourceEnd, outputStart }
  if (id !== undefined) seg.id = id
  return seg
}

/** A silence segment. */
export function silenceSeg(duration, { id, outputStart = 0 } = {}) {
  const seg = { sourceBufferId: null, duration, outputStart }
  if (id !== undefined) seg.id = id
  return seg
}

const named = new Map()

/**
 * `buffer` readable under an id the test chooses (one a peak cache or a
 * timeline key is keyed on). Naming the id again replaces what it read.
 */
export function namedSource(id, buffer) {
  named.get(id)?.()
  named.set(id, holdScratchSource(id, buffer))
  return id
}

/**
 * Run `fn` with a source store of its own installed, its sources cut into
 * chunks of `chunkFrames` frames (stage 2, step 2), and put back what was
 * installed before. `fn(store)` may be async. Tests use it to read one
 * timeline at several chunk sizes and compare.
 */
export async function withChunkedStore(chunkFrames, fn, options = {}) {
  const { createSourceStore } = await import('../../src/platform/sourceStore.js')
  const { setSourceStore } = await import('../../src/audio/sources.js')
  const { createFakeBuffer } = await import('./fakeOpfs.js')
  const store = createSourceStore({ chunkFrames, createBuffer: createFakeBuffer, ...options })
  const prev = setSourceStore(store)
  try {
    return await fn(store)
  } finally {
    setSourceStore(prev)
  }
}
