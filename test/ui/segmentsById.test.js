/**
 * Segments name their audio by id (src/audio/sources.js) and hold none of it,
 * so a buffer the store moves out of memory changes nothing in a timeline, an
 * undo step or a clipboard; and the editor's use of that: other files, older
 * undo steps and other clipboards load from disk when asked for.
 * Design: docs/disk-backed-audio-stage-2.md (step 1), docs/disk-backed-audio.md.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { hotBufferIds } from '../../src/audio/hotBuffers.js'
import {
  setSourceStore, sourceBuffer, sourceInfo, segmentBuffer, isEvictedSegment, holdScratchSource,
} from '../../src/audio/sources.js'
import {
  audioSegment, silenceSegment, isSilence, cloneSegments, getTimelineDuration, splitSegmentsAtTime,
  replaceRegionWithBuffer,
} from '../../src/audio/operations.js'
import { EvictedBufferError, UnknownBufferError } from '../../src/platform/bufferStore.js'
import { chunkIdOf, createSourceStore } from '../../src/platform/sourceStore.js'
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

test('hot buffers: the active timeline, files processing, its newest undo and redo, the current clip', () => {
  const seg = id => [{ sourceBufferId: id }]
  const hot = hotBufferIds({
    documents: [
      { id: 'A', segments: [...seg('a-now'), { sourceBufferId: null, duration: 1 }] },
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
  assert.equal(store.ids().every(inMemory), true)
  assert.equal(store.stats.diskBytes, 0)

  // ── Another file ──
  const before = editor.poolBytes.value
  await editor.residency.evictCold()
  assert.equal(before - editor.poolBytes.value, 3 * bytes)
  assert.equal(isEvictedSegment(docA.segments[0]), true)
  assert.throws(() => editor.bufferPool.get(a.bufferId), EvictedBufferError)
  assert.throws(() => segmentBuffer(docA.segments[0]), EvictedBufferError)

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
  assert.equal(segmentBuffer(docA.segments[0]), store.buffer(a.bufferId))
  assert.ok(Math.abs(segmentBuffer(docA.segments[0]).getChannelData(0)[100] - (1 + 100 / rate)) < 1e-6)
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
  await disk.remove(chunkIdOf(a.bufferId, 0))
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
  await disk.remove(chunkIdOf(idA2, 0))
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
  await disk.remove(chunkIdOf(c.bufferId, 0))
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
  assert.equal(isEvictedSegment(docA.segments[0]), true)
  const release = await editor.holdDocumentAudio(a.docId, 'test')
  assert.equal(isEvictedSegment(docA.segments[0]), false)
  await editor.residency.evictCold()
  assert.equal(isEvictedSegment(docA.segments[0]), false)
  release()
  await editor.residency.evictCold()
  assert.equal(isEvictedSegment(docA.segments[0]), true)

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
