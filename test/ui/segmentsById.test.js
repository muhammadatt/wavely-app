/**
 * Segments name their audio by id (src/audio/sources.js) and hold none of it,
 * so a buffer the store moves out of memory changes nothing in a timeline, an
 * undo step or a clipboard. (The editor's use of that is in
 * windowedResidency.test.js.)
 * Design: docs/disk-backed-audio-stage-2.md (step 1), docs/disk-backed-audio.md.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  setSourceStore, sourceBuffer, sourceInfo, segmentBuffer, isEvictedSegment, holdScratchSource,
} from '../../src/audio/sources.js'
import {
  audioSegment, silenceSegment, isSilence, cloneSegments, getTimelineDuration, splitSegmentsAtTime,
  replaceRegionWithBuffer,
} from '../../src/audio/operations.js'
import { EvictedBufferError, UnknownBufferError } from '../../src/platform/bufferStore.js'
import { createSourceStore } from '../../src/platform/sourceStore.js'
import { createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'

// The store makes an AudioBuffer when it loads one back; Node has none.
globalThis.AudioBuffer ??= class {
  constructor(options) {
    const buffer = createFakeBuffer(options)
    buffer.copyToChannel = (data, channel) => buffer.getChannelData(channel).set(data)
    return buffer
  }
}

// ── Segments and sources ────────────────────────────────────────────────────

test('audioSegment names its source and holds no audio', () => {
  const seg = audioSegment({ bufferId: 'a', duration: 1 })
  assert.deepEqual(Object.keys(seg).sort(), ['id', 'outputStart', 'sourceBufferId', 'sourceEnd', 'sourceStart'])
  assert.equal(seg.sourceBufferId, 'a')
  assert.deepEqual([seg.sourceStart, seg.sourceEnd, seg.outputStart], [0, 1, 0])
  assert.ok(seg.id)
  assert.deepEqual(
    (({ sourceStart, sourceEnd, outputStart, id }) => [sourceStart, sourceEnd, outputStart, id])(
      audioSegment({ id: 'x', bufferId: 'a', sourceStart: 0.25, sourceEnd: 0.5, outputStart: 3 })),
    [0.25, 0.5, 3, 'x'])
  assert.throws(() => audioSegment({ duration: 1 }), /needs a bufferId/)
  assert.throws(() => audioSegment({ bufferId: 'a' }), /needs sourceEnd/)
  assert.equal(isSilence(seg), false)
  assert.equal(isSilence(silenceSegment({ duration: 2 })), true)
  // Every operation that makes segments keeps them free of audio.
  const made = replaceRegionWithBuffer(splitSegmentsAtTime([seg, silenceSegment({ duration: 1, outputStart: 1 })], 0.5), 0.25, 0.75, 'b')
  for (const piece of made) assert.equal('sourceBuffer' in piece, false)
  assert.deepEqual(made.map(piece => piece.sourceBufferId), ['a', 'b', 'a', null])
})

test('readers resolve a segment through the store; evicting changes no segment and refuses the samples', async () => {
  const disk = new Map()
  const store = createSourceStore({
    createBuffer: createFakeBuffer,
    disk: {
      async write(id, chunks) { const parts = []; for await (const c of chunks) parts.push(new Uint8Array(c)); disk.set(id, Buffer.concat(parts)) },
      async read(id, at, n) { const b = disk.get(id).subarray(at, at + n); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) },
      async size(id) { return disk.get(id)?.length ?? null },
      async remove(id) { disk.delete(id) },
    },
  })
  const prev = setSourceStore(store)
  try {
    const a = fakeAudioBuffer(48000, 2, 48000, (c, i) => c + i / 48000)
    store.put('a', a)
    const timeline = [audioSegment({ bufferId: 'a', duration: 1 }), silenceSegment({ duration: 1, outputStart: 1 })]
    const undoStep = cloneSegments(timeline)
    const frozen = JSON.stringify([timeline, undoStep])

    assert.equal(segmentBuffer(timeline[0]), a)
    assert.equal(segmentBuffer(timeline[1]), null)
    assert.deepEqual(sourceInfo('a'), { sampleRate: 48000, channels: 2, length: 48000, duration: 1, resident: true })
    assert.equal(sourceInfo('nope'), null)
    assert.throws(() => sourceBuffer('nope'), UnknownBufferError)

    assert.deepEqual(await store.evict('a'), ['a'])
    assert.equal(JSON.stringify([timeline, undoStep]), frozen, 'no segment was touched')
    assert.equal(isEvictedSegment(timeline[0]), true)
    assert.equal(isEvictedSegment(undoStep[0]), true)
    assert.equal(isEvictedSegment(timeline[1]), false)
    // The shape is still known, so lengths and channel counts need no audio.
    assert.equal(sourceInfo('a').resident, false)
    assert.equal(sourceInfo('a').channels, 2)
    assert.equal(getTimelineDuration(timeline), 2)
    // Samples are refused, never read as silence.
    assert.throws(() => segmentBuffer(timeline[0]), EvictedBufferError)

    await store.ensureResident('a')
    assert.equal(isEvictedSegment(timeline[0]), false)
    assert.equal(segmentBuffer(undoStep[0]).getChannelData(1)[100], a.getChannelData(1)[100])
  } finally {
    setSourceStore(prev)
  }
})

test('a scratch source is readable until its last hold is released, beside the store', () => {
  const x = fakeAudioBuffer(100)
  const release = holdScratchSource('scratch-x', x)
  const again = holdScratchSource('scratch-x', x)
  assert.equal(sourceBuffer('scratch-x'), x)
  assert.equal(sourceInfo('scratch-x').length, 100)
  assert.throws(() => holdScratchSource('scratch-x', fakeAudioBuffer(100)), /already held/)
  release()
  release() // once only
  assert.equal(sourceBuffer('scratch-x'), x)
  again()
  assert.throws(() => sourceBuffer('scratch-x'), UnknownBufferError)
})

// The editor's side of this (file switch, undo, clipboards, edits over audio on
// disk) is in windowedResidency.test.js.
