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
import {
  useEditorState, setResidentBudgetBytes, setHistoryBudgetBytes, setDiskHistoryBudgetBytes,
} from '../../src/composables/useEditorState.js'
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

const until = async (done, what) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.ok(done(), `timed out waiting for ${what}`)
}

test('the editor: older undo steps, other clipboards and other files load from disk when asked for', async () => {
  const editor = useEditorState()
  const store = editor.bufferStore
  const tab = createFakeOrigin().openTab()
  const disk = await openSpillStore({ sessionId: 'editor', nav: tab.nav, createWorker: tab.createWorker })
  store.attachDisk(disk)
  const { appState } = editor
  const inMemory = id => store.meta(id)?.resident === true

  const rate = 48000
  const bytes = rate * 4
  const make = seed => fakeAudioBuffer(rate, 1, rate, (c, i) => seed + i / rate)
  const a = editor.createDocument('a.wav', make(1))
  const idA2 = editor.replaceRegion(0, 1, make(2), 'first apply')
  const idA3 = editor.replaceRegion(0, 1, make(3), 'second apply')
  const docA = editor.getDocument(a.docId)

  // The active file keeps its timeline and its newest undo step in memory.
  assert.deepEqual([...editor.hotBufferIds()].sort(), [idA2, idA3].sort())
  const b = editor.createDocument('b.wav', make(9))
  const docB = editor.getDocument(b.docId)
  assert.deepEqual([...editor.hotBufferIds()], [b.bufferId])

  // Under the budget nothing leaves memory, and nothing is written.
  await editor.residency.run()
  assert.equal(evictedBufferIds(editor.allSegmentLists()).size, 0)
  assert.equal(store.stats.diskBytes, 0)

  // ── Another file ──
  const before = editor.poolBytes.value
  await editor.residency.evictCold()
  assert.equal(before - editor.poolBytes.value, 3 * bytes)
  assert.equal(docA.segments[0].sourceBuffer.evicted, true)
  assert.throws(() => editor.bufferPool.get(a.bufferId).getChannelData(0), EvictedBufferError)

  // Switching to A waits for its timeline: B stays active meanwhile.
  const switching = editor.setActiveDocument(a.docId)
  assert.equal(typeof switching.then, 'function')
  assert.equal(appState.activeDocumentId, b.docId)
  assert.equal(appState.loadingDocumentId, a.docId)
  assert.equal(editor.loadingDocument.value.name, 'a.wav')
  assert.equal(await switching, true)
  assert.equal(appState.activeDocumentId, a.docId)
  assert.equal(appState.loadingDocumentId, null)
  assert.equal(inMemory(idA3), true)
  // Its newest undo step follows in the background; older ones stay on disk.
  await until(() => inMemory(idA2), 'the newest undo step')
  assert.equal(inMemory(a.bufferId), false)

  // ── Undo and redo ──
  // The newest step is in memory: immediate.
  assert.equal(editor.undo(), true)
  assert.equal(docA.segments[0].sourceBufferId, idA2)
  // The next one down has only just started loading: this Undo waits for it.
  const undoing = editor.undo()
  assert.equal(typeof undoing.then, 'function')
  assert.equal(appState.historyLoading, 'undo')
  assert.equal(docA.segments[0].sourceBufferId, idA2)
  assert.equal(editor.undo(), undoing)
  assert.equal(editor.redo(), false)
  assert.equal(await undoing, true)
  assert.equal(appState.historyLoading, null)
  assert.equal(docA.segments[0].sourceBufferId, a.bufferId)
  // (Vue wraps this stand-in buffer, a plain object; a real AudioBuffer is left as it is.)
  assert.equal(docA.segments[0].sourceBuffer.getChannelData(0), store.resident(a.bufferId).getChannelData(0))
  assert.ok(Math.abs(docA.segments[0].sourceBuffer.getChannelData(0)[100] - (1 + 100 / rate)) < 1e-6)
  assert.equal(getTimelineDuration(docA.segments), 1)
  assert.equal(docA.undoCount, 0)
  assert.equal(editor.redo(), true)
  assert.equal(editor.redo(), true)
  assert.equal(docA.segments[0].sourceBufferId, idA3)

  // An edit made while a step loads wins: the step is not applied.
  await editor.residency.evictCold()
  assert.equal(inMemory(a.bufferId), false)
  assert.equal(editor.undo(), true)
  const overtaken = editor.undo()
  assert.equal(appState.historyLoading, 'undo')
  editor.pushUndo('edit')
  assert.equal(await overtaken, false)
  assert.equal(appState.historyLoading, null)
  assert.equal(docA.segments[0].sourceBufferId, idA2)
  assert.equal(docA.undoCount, 2)
  assert.equal(editor.undo(), true)

  // A step whose audio has gone from disk is dropped with everything under it.
  const idA4 = editor.replaceRegion(0, 1, make(4), 'third apply')
  await editor.residency.evictCold()
  assert.equal(inMemory(a.bufferId), false)
  await disk.remove(a.bufferId)
  let toasts = appState.toasts.length
  assert.equal(editor.undo(), true) // the newest step; loading the one under it fails
  await until(() => docA.undoCount === 0, 'the lost step to be dropped')
  assert.match(appState.toasts.at(-1).message, /undo steps could not be loaded/)
  assert.equal(docA.redoCount, 1)
  assert.equal(store.has(a.bufferId), false)

  // The same when the user asks for it before the background load has failed.
  editor.replaceRegion(0, 1, make(5), 'fourth apply')
  const idA6 = editor.replaceRegion(0, 1, make(6), 'fifth apply')
  await editor.residency.evictCold()
  assert.equal(inMemory(idA2), false)
  await disk.remove(idA2)
  assert.equal(editor.undo(), true)
  assert.equal(await editor.undo(), false)
  assert.equal(docA.undoCount, 0)
  assert.equal(appState.historyLoading, null)
  assert.equal(editor.redo(), true)
  assert.equal(docA.segments[0].sourceBufferId, idA6)
  assert.ok(idA4)

  // ── Clipboards ──
  editor.setSelection(0, 1)
  editor.performCopy()
  const clipA = appState.clipId
  const c = editor.createDocument('c.wav', make(7))
  editor.setSelection(0, 1)
  editor.performCopy()
  const clipC = appState.clipId
  assert.equal(await editor.setActiveDocument(b.docId), true)
  editor.setSelection(0, 1)
  editor.performCopy()
  const clipB = appState.clipId
  assert.deepEqual([...editor.hotBufferIds()], [b.bufferId])
  await editor.residency.evictCold()
  assert.equal(inMemory(idA6), false)
  assert.equal(editor.clipLoading.value, false)
  assert.equal(editor.hasClipboard.value, true)

  // Choosing a clipboard whose audio is on disk: Paste waits for it.
  const picking = editor.selectClip(clipA)
  assert.equal(typeof picking.then, 'function')
  assert.equal(editor.clipLoading.value, true)
  assert.equal(editor.hasClipboard.value, false)
  assert.equal(editor.performPaste(0), false)
  assert.equal(editor.performPasteToNew(), null)
  assert.equal(await picking, true)
  assert.equal(editor.clipLoading.value, false)
  assert.equal(editor.hasClipboard.value, true)
  assert.equal(editor.selectClip(clipB), true)

  // A clipboard whose audio has gone from disk is removed, and we say so.
  await disk.remove(c.bufferId)
  toasts = appState.toasts.length
  assert.equal(await editor.selectClip(clipC), false)
  assert.equal(appState.clips.some(clip => clip.id === clipC), false)
  assert.match(appState.toasts[toasts].message, /clipboard could not be loaded/)
  assert.notEqual(appState.clipId, clipC)

  await editor.selectClip(clipA)
  assert.equal(editor.performPaste(0), true)
  assert.equal(getTimelineDuration(docB.segments), 2)
  assert.equal(docB.segments[0].sourceBufferId, idA6)

  // ── Making room for an import ──
  // Everything cold goes to disk on request; a clipboard on disk holds no memory.
  assert.equal(editor.selectClip(clipB), true)
  const d = editor.createDocument('d.wav', make(8))
  assert.equal(editor.setActiveDocument(b.docId), true)
  assert.equal(inMemory(d.bufferId), true)
  const held = editor.poolBytes.value
  assert.equal(editor.clipOnlyBytes(), 0)
  assert.equal(await editor.freeMemory(), held - bytes)
  assert.equal(editor.poolBytes.value, held - bytes)
  assert.equal(inMemory(d.bufferId), false)
  assert.equal(inMemory(idA6), true, 'the active file plays it since the paste')
  editor.closeDocument(d.docId)
  assert.ok(editor.diskBytes.value > 0)
  assert.equal(editor.diskBytes.value, store.stats.diskBytes)

  // ── How much undo is kept ──
  // With a working disk the allowance is the disk's, not memory's.
  const prevRam = setHistoryBudgetBytes(bytes)
  const prevDisk = setDiskHistoryBudgetBytes(20 * bytes)
  const steps = docB.undoCount
  for (let i = 0; i < 4; i++) editor.replaceRegion(0, 1, make(20 + i), 'apply')
  assert.equal(docB.undoCount, steps + 4)
  setDiskHistoryBudgetBytes(bytes)
  editor.replaceRegion(0, 1, make(30), 'apply')
  assert.ok(docB.undoCount < steps + 5)
  setHistoryBudgetBytes(prevRam)
  setDiskHistoryBudgetBytes(prevDisk)

  // ── Jobs on a background file ──
  editor.clearClips()
  await editor.residency.evictCold()
  assert.equal(docA.segments[0].sourceBuffer.evicted, true)
  const release = await editor.holdDocumentAudio(a.docId, 'test')
  assert.equal(docA.segments[0].sourceBuffer.evicted, undefined)
  await editor.residency.evictCold()
  assert.equal(docA.segments[0].sourceBuffer.evicted, undefined)
  release()
  await editor.residency.evictCold()
  assert.equal(docA.segments[0].sourceBuffer.evicted, true)

  // Over the resident budget, cold audio leaves by itself.
  await editor.holdDocumentAudio(a.docId, 'test').then(letGo => letGo())
  assert.equal(inMemory(idA6), true)
  const prevBudget = setResidentBudgetBytes(bytes)
  await editor.residency.run()
  assert.equal(inMemory(idA6), false)
  setResidentBudgetBytes(prevBudget)

  // A switch abandoned for another file never lands.
  const abandoned = editor.setActiveDocument(a.docId)
  assert.equal(appState.loadingDocumentId, a.docId)
  assert.equal(editor.setActiveDocument(b.docId), true)
  assert.equal(appState.loadingDocumentId, null)
  assert.equal(await abandoned, false)
  assert.equal(appState.activeDocumentId, b.docId)

  // A disk copy that has gone missing: the switch fails and says so.
  toasts = appState.toasts.length
  assert.equal(await editor.setActiveDocument(c.docId), false)
  assert.equal(appState.activeDocumentId, b.docId)
  assert.equal(appState.loadingDocumentId, null)
  assert.match(appState.toasts[toasts].message, /Couldn't open c\.wav/)
  editor.closeDocument(c.docId)

  // Closing the active file: no file is active until the next one has loaded.
  await editor.residency.evictCold()
  editor.closeDocument(b.docId)
  assert.equal(appState.activeDocumentId, null)
  assert.equal(appState.loadingDocumentId, a.docId)
  assert.equal(await editor.setActiveDocument(a.docId), true)
  assert.equal(appState.activeDocumentId, a.docId)

  editor.closeDocument(a.docId)
  tab.close()
})

test('the editor: closing the file a switch was waiting on, with none active, opens the next one', async () => {
  const editor = useEditorState()
  const store = editor.bufferStore
  const { appState } = editor
  const tab = createFakeOrigin().openTab()
  // The test above leaves its disk attached; alone, this one brings its own.
  if (store.stats.diskState === 'unavailable') {
    store.attachDisk(await openSpillStore({ sessionId: 'closing', nav: tab.nav, createWorker: tab.createWorker }))
  }
  const make = seed => fakeAudioBuffer(48000, 1, 48000, (c, i) => seed + i / 48000)
  const a = editor.createDocument('a.wav', make(1))
  const b = editor.createDocument('b.wav', make(2), { activate: false })
  const c = editor.createDocument('c.wav', make(3), { activate: false })
  await editor.residency.evictCold()
  assert.equal(store.meta(b.bufferId).resident, false)
  assert.equal(store.meta(c.bufferId).resident, false)

  // The Files panel closing the active file and the one beside it together:
  // closing A starts loading B, and closing B must hand over to C.
  editor.closeDocuments([a.docId, b.docId])
  assert.deepEqual(appState.documents.map(d => d.name), ['c.wav'])
  assert.equal(appState.activeDocumentId, null)
  assert.equal(appState.loadingDocumentId, c.docId)
  await until(() => appState.activeDocumentId === c.docId, 'the file left open to become active')
  assert.equal(appState.loadingDocumentId, null)

  editor.closeDocument(c.docId)
  tab.close()
})
