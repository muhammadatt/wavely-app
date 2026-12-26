/**
 * The placeholder swap (src/audio/segmentBuffers.js) and the editor's use of
 * it: a buffer the store moves out of memory is replaced by its placeholder in
 * every timeline, undo step and clipboard, and put back when it is loaded.
 * Design: docs/disk-backed-audio.md, section 3 and step 3 of section 8.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  swapSegmentBuffers, evictedBufferIds, isEvictedSegment, hotBufferIds,
} from '../../src/audio/segmentBuffers.js'
import { audioSegment, cloneSegments, getTimelineDuration, splitSegmentsAtTime } from '../../src/audio/operations.js'
import { EvictedBufferError } from '../../src/platform/bufferStore.js'
import { openSpillStore } from '../../src/platform/spillStore.js'
import { useEditorState } from '../../src/composables/useEditorState.js'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'

// The store makes an AudioBuffer when it loads one back; Node has none.
globalThis.AudioBuffer ??= class {
  constructor(options) {
    const buffer = createFakeBuffer(options)
    buffer.copyToChannel = (data, channel) => buffer.getChannelData(channel).set(data)
    return buffer
  }
}

const placeholderOf = buffer => Object.freeze({
  evicted: true, sampleRate: buffer.sampleRate, numberOfChannels: buffer.numberOfChannels,
  length: buffer.length, duration: buffer.duration,
})

// ── The pure walk ───────────────────────────────────────────────────────────

test('audioSegment plays the whole buffer unless told otherwise, and refuses no buffer', () => {
  const buffer = fakeAudioBuffer(48000)
  const seg = audioSegment({ buffer, bufferId: 'a' })
  assert.equal(seg.sourceBuffer, buffer)
  assert.equal(seg.sourceBufferId, 'a')
  assert.deepEqual([seg.sourceStart, seg.sourceEnd, seg.outputStart], [0, 1, 0])
  assert.ok(seg.id)
  assert.deepEqual(
    (({ sourceStart, sourceEnd, outputStart, id }) => [sourceStart, sourceEnd, outputStart, id])(
      audioSegment({ id: 'x', buffer, bufferId: 'a', sourceStart: 0.25, sourceEnd: 0.5, outputStart: 3 })),
    [0.25, 0.5, 3, 'x'])
  assert.throws(() => audioSegment({ buffer: null, bufferId: 'a' }), /needs a buffer/)
})

test('the swap reaches every list, leaves other buffers and silence alone, and goes back', () => {
  const a = fakeAudioBuffer(48000)
  const b = fakeAudioBuffer(48000)
  const silence = { id: 's', sourceBuffer: null, duration: 1, outputStart: 1 }
  const timeline = [audioSegment({ buffer: a, bufferId: 'a' }), silence, audioSegment({ buffer: b, bufferId: 'b', outputStart: 2 })]
  const undoStep = cloneSegments(timeline)
  const clip = splitSegmentsAtTime([audioSegment({ buffer: a, bufferId: 'a' })], 0.5)
  const lists = [timeline, undoStep, clip]
  const ghost = placeholderOf(a)

  assert.equal(swapSegmentBuffers(lists, 'a', ghost), 4)
  assert.equal(swapSegmentBuffers(lists, 'a', ghost), 0) // nothing left to change
  assert.deepEqual([...evictedBufferIds(lists)], ['a'])
  assert.equal(isEvictedSegment(timeline[0]), true)
  assert.equal(isEvictedSegment(timeline[1]), false)
  assert.equal(timeline[1].sourceBuffer, null)
  assert.equal(timeline[2].sourceBuffer, b)
  // Lengths come from the segment and the placeholder's metadata.
  assert.equal(getTimelineDuration(timeline), 3)
  // A list made from a cold one is cold too, and goes back with the rest.
  const later = cloneSegments(clip)
  lists.push(later)
  assert.equal(swapSegmentBuffers(lists, 'a', a), 6)
  assert.equal(evictedBufferIds(lists).size, 0)
  assert.equal(later[1].sourceBuffer, a)
})

test('hot buffers: the active timeline, files processing, its newest undo and redo, the current clip', () => {
  const seg = id => [{ sourceBufferId: id, sourceBuffer: {} }]
  const hot = hotBufferIds({
    documents: [
      { id: 'A', segments: [...seg('a-now'), { sourceBuffer: null, duration: 1 }] },
      { id: 'B', segments: seg('b-now') },
      { id: 'C', segments: seg('c-now'), isProcessing: true },
    ],
    activeDocumentId: 'A',
    history: new Map([
      ['A', { undo: [{ segments: seg('a-old') }, { segments: seg('a-undo') }], redo: [{ segments: seg('a-redo-far') }, { segments: seg('a-redo') }] }],
      ['B', { undo: [{ segments: seg('b-undo') }], redo: [] }],
    ]),
    clips: [{ id: 'k1', segments: seg('clip-now') }, { id: 'k2', segments: seg('clip-old') }],
    clipId: 'k1',
  })
  assert.deepEqual([...hot].sort(), ['a-now', 'a-redo', 'a-undo', 'c-now', 'clip-now'])
  // No active file, no history, no clipboard.
  assert.equal(hotBufferIds({ documents: [], activeDocumentId: null, history: new Map(), clips: [], clipId: null }).size, 0)
})

// ── In the editor ───────────────────────────────────────────────────────────

test('the editor: evicted audio becomes placeholders in timelines, undo steps and clipboards, and comes back', async () => {
  const editor = useEditorState()
  const store = editor.bufferStore
  const tab = createFakeOrigin().openTab()
  store.attachDisk(await openSpillStore({ sessionId: 'editor', nav: tab.nav, createWorker: tab.createWorker }))

  const rate = 48000
  const make = seed => fakeAudioBuffer(rate, 1, rate, (c, i) => seed + i / rate)
  const bufA = make(1)
  const a = editor.createDocument('a.wav', bufA)
  const idA2 = editor.replaceRegion(0, 1, make(2), 'first apply')
  const idA3 = editor.replaceRegion(0, 1, make(3), 'second apply')
  editor.setSelection(0.25, 0.75)
  editor.performCopy()
  const b = editor.createDocument('b.wav', make(9))
  const docA = editor.getDocument(a.docId)
  const docB = editor.getDocument(b.docId)

  // File A is in the background: only its audio on the clipboard must stay.
  const hot = editor.hotBufferIds()
  assert.deepEqual([...hot].sort(), [idA3, b.bufferId].sort())
  store.setHot(hot)
  const cold = store.ids().filter(id => !hot.has(id))
  assert.deepEqual(cold.sort(), [a.bufferId, idA2].sort())
  assert.equal(await store.persist(cold), true)
  const before = editor.poolBytes.value
  assert.deepEqual((await store.evict(cold)).sort(), cold.sort())
  assert.equal(before - editor.poolBytes.value, 2 * rate * 4)

  // The timelines play buffers still in memory; the undo steps do not.
  assert.equal(evictedBufferIds([docA.segments, docB.segments]).size, 0)
  assert.deepEqual([...evictedBufferIds(editor.allSegmentLists())].sort(), cold.sort())
  assert.equal(editor.bufferPool.get(a.bufferId).evicted, true)

  // Undo on the background file once it is active: the step it lands on is cold.
  editor.setActiveDocument(a.docId)
  editor.undo()
  const [seg] = docA.segments
  assert.equal(seg.sourceBufferId, idA2)
  assert.equal(seg.sourceBuffer.evicted, true)
  assert.equal(getTimelineDuration(docA.segments), 1)
  assert.equal(seg.sourceBuffer.sampleRate, rate)
  assert.throws(() => seg.sourceBuffer.getChannelData(0), EvictedBufferError)
  // What undo put on the redo stack plays the buffer that stayed in memory.
  assert.equal(evictedBufferIds(editor.allSegmentLists()).has(idA3), false)

  // Loaded: the timeline (a reactive list) and the undo step get real audio.
  await store.ensureResident([idA2])
  const live = docA.segments[0].sourceBuffer
  assert.equal(live.evicted, undefined)
  // (Vue wraps this stand-in buffer, a plain object; a real AudioBuffer is left as it is.)
  assert.equal(live.getChannelData(0), store.resident(idA2).getChannelData(0))
  assert.ok(Math.abs(live.getChannelData(0)[100] - (2 + 100 / rate)) < 1e-6)
  assert.deepEqual([...evictedBufferIds(editor.allSegmentLists())], [a.bufferId])

  // The oldest step, still cold, loads when asked and plays the original.
  await store.ensureResident([a.bufferId])
  editor.undo()
  assert.equal(docA.segments[0].sourceBufferId, a.bufferId)
  assert.ok(Math.abs(docA.segments[0].sourceBuffer.getChannelData(0)[100] - (1 + 100 / rate)) < 1e-6)
  assert.equal(evictedBufferIds(editor.allSegmentLists()).size, 0)

  // A clipboard evicted while another is current is a placeholder too, and a
  // paste of the current one is unaffected.
  editor.redo(); editor.redo()
  editor.setSelection(0, 0.5)
  editor.performCopy() // a second clip of A3: both clips play it
  store.setHot(new Set())
  assert.equal(await store.persist([idA2]), true)
  assert.deepEqual(await store.evict([idA2]), [idA2])
  assert.equal(editor.performPaste(1), true)
  assert.equal(evictedBufferIds([docA.segments]).size, 0)

  editor.closeDocument(a.docId)
  editor.closeDocument(b.docId)
  editor.clearClips?.()
  tab.close()
})
