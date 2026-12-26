/**
 * Windowed residency (docs/disk-backed-audio-stage-2.md, step 4): a long open
 * file keeps a few chunks in memory (round the playhead, the selection's
 * edges and a loop), everything that reads more loads what it reads
 * (`withRegionAudio`), and switching files, undo, redo and choosing a
 * clipboard are pointer changes that wait for nothing.
 *
 * The editor here runs on 1,000-frame chunks, so a 40 s file at 8 kHz is 320
 * of them.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'

globalThis.__wavelyTestChunkFrames = 1000
// The store makes an AudioBuffer when it loads one back; Node has none.
globalThis.AudioBuffer ??= class {
  constructor(options) {
    const buffer = createFakeBuffer(options)
    buffer.copyToChannel = (data, channel) => buffer.getChannelData(channel).set(data)
    return buffer
  }
}

const { hotWindows, addTimelineRange, EDGE_MARGIN_S, LOOP_WHOLE_MAX_S } = await import('../../src/audio/hotWindows.js')
const {
  regionChunks, regionResident, withRegionAudio, withSpansAudio, whenRegionAudio, readIfLoaded, readRegion, afterAudio,
} = await import('../../src/audio/regionAudio.js')
const { renderRegionToBuffer } = await import('../../src/audio/regionRender.js')
const { zeroCrossingIfLoaded, zeroCrossingNear } = await import('../../src/audio/zeroCross.js')
const { peakColumns } = await import('../../src/audio/renderer.js')
const { getTimelineDuration } = await import('../../src/audio/operations.js')
const { chunkIdOf } = await import('../../src/platform/sourceStore.js')
const { openSpillStore } = await import('../../src/platform/spillStore.js')
const { useEditorState, setResidentBudgetBytes } = await import('../../src/composables/useEditorState.js')

const until = async (done, what) => {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.ok(done(), `timed out waiting for ${what}`)
}

// ── Which chunks are kept ───────────────────────────────────────────────────

const shapes = (rate, chunkFrames, lengths) => (id) => {
  const length = lengths[id]
  return length ? { sampleRate: rate, length, chunkFrames, chunks: Math.ceil(length / chunkFrames) } : null
}
const seg = (id, sourceStart, sourceEnd, outputStart) => ({ sourceBufferId: id, sourceStart, sourceEnd, outputStart })
const sorted = set => [...(set ?? [])].sort((a, b) => a - b)

test('windows: a chunk behind the playhead and two ahead, and nothing else of a long file', () => {
  // 100 chunks of one second each.
  const shapeOf = shapes(1000, 1000, { a: 100000 })
  const doc = { id: 'A', segments: [seg('a', 0, 100, 0)], playhead: 50.5, selection: null, isLooping: false }
  const { sources, chunks } = hotWindows({ documents: [doc], activeDocumentId: 'A', shapeOf })
  assert.equal(sources.size, 0)
  // 49.5 to 52.5, and the margin an edit's crossfade reads either side.
  assert.deepEqual(sorted(chunks.get('a')), [49, 50, 51, 52])
  // A file that is not the active one keeps nothing.
  assert.equal(hotWindows({ documents: [doc], activeDocumentId: null, shapeOf }).chunks.size, 0)
})

test('windows: the selection\'s edges, through a cut in the timeline to the audio either side', () => {
  const shapeOf = shapes(1000, 1000, { a: 100000, b: 100000 })
  // Seconds 10 to 20 of `a`, then seconds 70 to 90 of `b`.
  const segments = [seg('a', 10, 20, 0), seg('b', 70, 90, 10)]
  const doc = { id: 'A', segments, playhead: 0, selection: { start: 5.5, end: 10 }, isLooping: false }
  const { chunks } = hotWindows({ documents: [doc], activeDocumentId: 'A', shapeOf })
  // The playhead (0 to 2 s → source 10 to 12, and the margin before it), the
  // start edge (source 15.5, a quarter second and the margin either side), and the end edge, which sits on the join: the
  // end of `a` with what follows it in the source, and the start of `b` with
  // what comes before.
  assert.deepEqual(sorted(chunks.get('a')), [9, 10, 11, 12, 15, 16, 19, 20])
  assert.deepEqual(sorted(chunks.get('b')), [69, 70])
  assert.ok(EDGE_MARGIN_S >= 0.1, 'covers a zero-crossing search and the join crossfade')
})

test('windows: a short loop whole, a long one only where it starts', () => {
  const shapeOf = shapes(1000, 1000, { a: 1000000 })
  const segments = [seg('a', 0, 1000, 0)]
  const short = hotWindows({
    documents: [{ id: 'A', segments, playhead: 500, selection: { start: 100, end: 110 }, isLooping: true }],
    activeDocumentId: 'A', shapeOf,
  }).chunks.get('a')
  for (let n = 100; n < 110; n++) assert.ok(short.has(n), `chunk ${n} of the loop`)
  const long = hotWindows({
    documents: [{ id: 'A', segments, playhead: 500, selection: { start: 100, end: 100 + LOOP_WHOLE_MAX_S + 50 }, isLooping: true }],
    activeDocumentId: 'A', shapeOf,
  }).chunks.get('a')
  assert.ok(long.has(100) && long.has(101))
  assert.equal(long.has(150), false)
  // The same selection, not looping: its edges only.
  const plain = hotWindows({
    documents: [{ id: 'A', segments, playhead: 500, selection: { start: 100, end: 110 }, isLooping: false }],
    activeDocumentId: 'A', shapeOf,
  }).chunks.get('a')
  assert.equal(plain.has(105), false)
})

test('windows: the current clipboard\'s edges, and no other clipboard', () => {
  const shapeOf = shapes(1000, 1000, { a: 100000, b: 100000 })
  const { chunks } = hotWindows({
    documents: [], activeDocumentId: null, shapeOf, clipId: 'k1',
    clips: [{ id: 'k1', segments: [seg('a', 30.5, 60.5, 0)] }, { id: 'k2', segments: [seg('b', 0, 5, 0)] }],
  })
  assert.deepEqual(sorted(chunks.get('a')), [30, 60])
  assert.equal(chunks.has('b'), false)
  // addTimelineRange clamps to the source.
  const out = addTimelineRange(new Map(), shapeOf, [seg('a', 99, 100, 0)], 0, 1, 5)
  assert.deepEqual(sorted(out.get('a')), [94, 95, 96, 97, 98, 99])
})

// ── Reading a region ────────────────────────────────────────────────────────

const ramp = (frames, rate) => fakeAudioBuffer(frames, 1, rate, (c, i) => i / frames)

async function coldStore(chunkFrames, fn) {
  const tab = createFakeOrigin().openTab()
  try {
    await withChunkedStore(chunkFrames, async (store) => {
      store.attachDisk(await openSpillStore({ sessionId: `cold-${chunkFrames}`, nav: tab.nav, createWorker: tab.createWorker }))
      await fn(store)
    })
  } finally {
    tab.close()
  }
}

test('regionChunks: the chunks a region plays, with a pre-roll and what a join reads beyond a piece', async () => {
  await withChunkedStore(100, (store) => {
    store.put('a', ramp(1000, 100)) // 10 s, a chunk a second
    store.put('b', ramp(1000, 100))
    const segments = [seg('a', 2, 4, 0), { sourceBufferId: null, duration: 1, outputStart: 2 }, seg('b', 5, 9, 3)]
    assert.deepEqual([...regionChunks(segments, 0.5, 1.5)], [['a', [2, 3]]])
    // Timeline 3 to 5 is source 5 to 7 of b (with a frame to spare at each
    // end, for the reader's own rounding); silence needs nothing.
    assert.deepEqual([...regionChunks(segments, 2.2, 5)], [['b', [4, 5, 6, 7]]])
    assert.deepEqual([...regionChunks(segments, 2.2, 2.8)], [])
    // A render's pre-roll and tail are timeline time: they reach other pieces.
    assert.deepEqual([...regionChunks(segments, 3.5, 4, { lead: 2, tail: 0.5 })], [['a', [3, 4]], ['b', [4, 5, 6]]])
    // `beyond` is source time past a piece's own ends.
    assert.deepEqual([...regionChunks(segments, 0, 0, { beyond: 0.5 })], [['a', [1, 2]]])
    assert.equal(regionResident(segments, 0, 7), true)
  })
})

test('withRegionAudio: at once when the audio is in memory, a promise when it is on disk; pinned meanwhile', async () => {
  await coldStore(100, async (store) => {
    store.put('a', ramp(1000, 100))
    const segments = [seg('a', 0, 10, 0)]
    const read = () => renderRegionToBuffer(segments, 3, 5, 100, 1)
    const expected = read()[0].slice()

    // In memory: synchronous, the value itself.
    const now = withRegionAudio(segments, 3, 5, read)
    assert.equal(typeof now.then, 'undefined')
    assert.deepEqual(now[0], expected)

    store.setHot([])
    await store.evict(['a'])
    assert.equal(store.meta('a').residentChunks, 0)
    assert.equal(regionResident(segments, 3, 5), false)
    assert.throws(read, { name: 'EvictedBufferError' })

    // On disk: a promise; only the chunks the region plays come back.
    let pinnedDuring = null
    const later = withRegionAudio(segments, 3, 5, () => {
      pinnedDuring = store.meta('a').pins
      return read()
    })
    assert.equal(typeof later.then, 'function')
    assert.deepEqual((await later)[0], expected)
    assert.ok(pinnedDuring > 0)
    assert.equal(store.meta('a').pins, 0)
    assert.ok(store.meta('a').residentChunks >= 2 && store.meta('a').residentChunks <= 4)
    assert.equal(store.chunkResident('a', 8), false)

    // An async reader keeps its audio until its promise settles.
    await store.evict(['a'])
    let release
    const held = withRegionAudio(segments, 3, 5, () => new Promise((resolve) => { release = resolve }))
    await until(() => release, 'the reader to start')
    await store.evict(['a'])
    assert.equal(store.chunkResident('a', 3), true, 'still pinned')
    release('done')
    assert.equal(await held, 'done')
    await store.evict(['a'])
    assert.equal(store.chunkResident('a', 3), false)

    // Several spans: only those spans load.
    const parts = await withSpansAudio(segments, [[0, 0.5], [9, 9.5]], () => [0, 9].map(t => renderRegionToBuffer(segments, t, t + 0.5, 100, 1)))
    assert.equal(parts.length, 2)
    assert.equal(store.chunkResident('a', 5), false)
    assert.deepEqual((await readRegion(segments, 3, 5, 100, 1))[0], expected)

    // A reader that throws still lets go.
    assert.throws(() => withRegionAudio(segments, 3, 5, () => { throw new Error('reader') }), /reader/)
    assert.equal(store.meta('a').pins, 0)
  })
})

test('whenRegionAudio: use() now, or when loaded and still wanted; readIfLoaded never waits', async () => {
  await coldStore(100, async (store) => {
    store.put('a', ramp(1000, 100))
    const segments = [seg('a', 0, 10, 0)]
    let got = null
    assert.equal(whenRegionAudio(segments, 1, 2, () => 'x', (v) => { got = v }), undefined)
    assert.equal(got, 'x')

    store.setHot([])
    await store.evict(['a'])
    got = null
    const waiting = whenRegionAudio(segments, 1, 2, () => 'y', (v) => { got = v })
    assert.equal(got, null)
    await waiting
    assert.equal(got, 'y')

    // No longer wanted by the time it loads: dropped.
    await store.evict(['a'])
    got = null
    let wanted = true
    const stale = whenRegionAudio(segments, 1, 2, () => 'z', (v) => { got = v }, { current: () => wanted })
    wanted = false
    await stale
    assert.equal(got, null)

    // Drawing: null now, the callback once when the audio is in, and asking
    // again meanwhile asks for nothing more.
    await store.evict(['a'])
    let loaded = 0
    assert.equal(readIfLoaded(segments, 4, 5, () => 'drawn', () => { loaded++ }), null)
    assert.equal(readIfLoaded(segments, 4, 5, () => 'drawn', () => { loaded++ }), null)
    await until(() => loaded > 0, 'the audio to load')
    assert.equal(loaded, 1)
    assert.equal(readIfLoaded(segments, 4, 5, () => 'drawn'), 'drawn')

    // afterAudio: a value now, a promise's value later.
    assert.equal(afterAudio(2, v => v * 2), 4)
    assert.equal(await afterAudio(Promise.resolve(2), v => v * 2), 4)
  })
})

test('a lost chunk: the handler may bring the source back; otherwise the read fails, and is never silence', async () => {
  const { setLostAudioHandler } = await import('../../src/audio/sources.js')
  const tab = createFakeOrigin().openTab()
  let prev
  try {
    await withChunkedStore(100, async (store) => {
      const disk = await openSpillStore({ sessionId: 'lost', nav: tab.nav, createWorker: tab.createWorker })
      store.attachDisk(disk)
      const original = ramp(1000, 100)
      store.put('a', original)
      const segments = [seg('a', 0, 10, 0)]
      store.setHot([])
      await store.evict(['a'])
      await disk.remove(chunkIdOf('a', 4))

      const asked = []
      prev = setLostAudioHandler(async (id) => { asked.push(id); return false })
      await assert.rejects(Promise.resolve(readRegion(segments, 4, 5, 100, 1)), { name: 'BufferLostError' })
      assert.deepEqual(asked, ['a'])
      assert.equal(store.meta('a').pins, 0)

      // Decoded again from the opened file: the read goes through.
      setLostAudioHandler(async (id) => { store.put(id, original); return true })
      const back = await readRegion(segments, 4, 5, 100, 1)
      assert.ok(Math.abs(back[0][50] - 0.45) < 1e-6)
    })
  } finally {
    setLostAudioHandler(prev)
    tab.close()
  }
})

test('pictures and snapping make do without loading a whole file', async () => {
  await coldStore(256, async (store) => {
    const rate = 8000
    const frames = rate * 8
    const buffer = fakeAudioBuffer(frames, 1, rate, (c, i) => Math.sin(i / 7) * (0.2 + 0.8 * (i / frames)))
    store.put('a', buffer)
    const segments = [seg('a', 0, 8, 0)]
    // A peak cache as the editor builds one: min and max per 256 samples.
    const buckets = Math.ceil(frames / 256)
    const peaks = new Float32Array(buckets * 2)
    const data = buffer.getChannelData(0)
    for (let b = 0; b < buckets; b++) {
      let lo = Infinity
      let hi = -Infinity
      for (let i = b * 256; i < Math.min(frames, (b + 1) * 256); i++) { lo = Math.min(lo, data[i]); hi = Math.max(hi, data[i]) }
      peaks[b * 2] = lo
      peaks[b * 2 + 1] = hi
    }
    const caches = new Map([['a', { samplesPerPx: 256, channels: [peaks] }]])
    const exact = peakColumns(segments, caches, rate, 8, 100)

    store.setHot([])
    await store.evict(['a'])
    // With the samples on disk the cache's buckets stand in: never lower than
    // the truth, and at most the neighbouring bucket's worth higher.
    const cold = peakColumns(segments, caches, rate, 8, 100)
    assert.equal(store.meta('a').residentChunks, 0, 'nothing was loaded for the picture')
    for (let c = 0; c < 100; c++) {
      assert.ok(cold[c] >= exact[c] - 1e-6, `column ${c}`)
      assert.ok(cold[c] <= exact[c] + 0.15, `column ${c}`)
    }

    // A drag's snap: nothing to offer until the audio there is in, then the crossing.
    const opts = { sampleRate: rate, duration: 8 }
    assert.equal(zeroCrossingIfLoaded(segments, 4, 'nearest', opts), null)
    await until(() => regionResident(segments, 3.9, 4.1), 'the audio round the pointer')
    assert.equal(zeroCrossingIfLoaded(segments, 4, 'nearest', opts), zeroCrossingNear(segments, 4, 'nearest', opts))
    assert.ok(store.meta('a').residentChunks < 12)
  })
})

// ── In the editor ───────────────────────────────────────────────────────────

test('the editor: a long file costs a few chunks; switching, undo and clipboards wait for nothing; edits wait only for their edges', async () => {
  const editor = useEditorState()
  const store = editor.bufferStore
  const { appState } = editor
  const tab = createFakeOrigin().openTab()
  const disk = await openSpillStore({ sessionId: 'editor', nav: tab.nav, createWorker: tab.createWorker })
  store.attachDisk(disk)

  const rate = 8000
  const seconds = 40
  const frames = rate * seconds
  const chunkOf = t => Math.floor(t * rate / 1000)
  const make = seed => fakeAudioBuffer(frames, 1, rate, (c, i) => seed + i / frames)
  const residentChunks = id => store.meta(id).residentChunks
  const inMemory = (id, t) => store.chunkResident(id, chunkOf(t))

  const a = editor.createDocument('a.wav', make(1))
  const docA = editor.getDocument(a.docId)
  assert.equal(store.shape(a.bufferId).chunks, 320)
  assert.equal(residentChunks(a.bufferId), 320)

  // ── What stays ──
  await editor.residency.evictCold()
  assert.ok(residentChunks(a.bufferId) <= 6, `${residentChunks(a.bufferId)} chunks kept round the playhead`)
  assert.equal(inMemory(a.bufferId, 0), true)
  assert.equal(inMemory(a.bufferId, 20), false)

  // The playhead's window follows it, and loads.
  editor.setPlayhead(20)
  await until(() => inMemory(a.bufferId, 20) && inMemory(a.bufferId, 20.2), 'the audio at the playhead')
  await editor.residency.evictCold()
  assert.equal(inMemory(a.bufferId, 20), true)
  assert.equal(inMemory(a.bufferId, 0), false, 'the old window was let go')
  assert.ok(residentChunks(a.bufferId) <= 8)

  // ── Reading ──
  const segments = docA.segments
  assert.throws(() => renderRegionToBuffer(segments, 30, 31, rate, 1), { name: 'EvictedBufferError' })
  const read = await readRegion(segments, 30, 31, rate, 1)
  assert.ok(Math.abs(read[0][0] - (1 + 30 / seconds)) < 1e-6)
  assert.equal(store.meta(a.bufferId).pins, 0)
  await editor.residency.evictCold()
  assert.equal(inMemory(a.bufferId, 30.5), false, 'a read keeps nothing afterwards')

  // ── Edits ──
  // A selection's edges load when it is made; the cut is then immediate.
  editor.setSelection(10, 12)
  await until(() => inMemory(a.bufferId, 10) && inMemory(a.bufferId, 12), 'the selection\'s edges')
  assert.equal(inMemory(a.bufferId, 11), false, 'not what lies between them')
  assert.equal(editor.performCut(), true)
  assert.equal(getTimelineDuration(docA.segments), 38)
  const clipFromA = appState.clipId

  // Times typed in and cut at once, before their audio has arrived: the cut
  // lands when it has.
  await editor.residency.evictCold()
  editor.setSelection(30, 31)
  const cutting = editor.performCut()
  assert.equal(typeof cutting.then, 'function')
  assert.equal(getTimelineDuration(docA.segments), 38, 'not yet')
  assert.equal(await cutting, true)
  assert.equal(getTimelineDuration(docA.segments), 37)

  // An edit that got there first wins: the waiting one is dropped.
  await editor.residency.evictCold()
  editor.setSelection(5, 6)
  const overtaken = editor.performSilence()
  assert.equal(typeof overtaken.then, 'function')
  editor.pushUndo('another edit')
  assert.equal(await overtaken, false)
  assert.equal(docA.undoCount, 3)
  assert.equal(editor.undo(), true)

  // ── Undo and redo: pointer changes ──
  await editor.residency.evictCold()
  assert.equal(editor.undo(), true)
  assert.equal(getTimelineDuration(docA.segments), 38)
  assert.equal(editor.undo(), true)
  assert.equal(getTimelineDuration(docA.segments), 40)
  assert.equal(editor.undo(), false)
  assert.equal(editor.redo(), true)
  assert.equal(editor.redo(), true)
  assert.equal(getTimelineDuration(docA.segments), 37)

  // ── Another file: a pointer change ──
  const b = editor.createDocument('b.wav', make(5))
  const docB = editor.getDocument(b.docId)
  await editor.residency.evictCold()
  // A quarter second either side of each edge: five 125 ms chunks an edge.
  assert.ok(residentChunks(a.bufferId) <= 10, `${residentChunks(a.bufferId)} chunks: only the current clipboard's two edges`)
  assert.equal(editor.setActiveDocument(a.docId), true)
  assert.equal(appState.activeDocumentId, a.docId)
  assert.equal(editor.setActiveDocument(b.docId), true)
  assert.equal(editor.setActiveDocument('nope'), false)

  // ── Clipboards ──
  editor.setSelection(20, 22)
  await until(() => inMemory(b.bufferId, 20) && inMemory(b.bufferId, 22), 'the selection\'s edges')
  editor.performCopy()
  const clipFromB = appState.clipId
  assert.notEqual(clipFromB, clipFromA)
  await editor.residency.evictCold()
  // The other clipboard's audio is on disk. Choosing it waits for nothing, and
  // a paste made at once lands when its edges are in.
  assert.equal(editor.selectClip(clipFromA), true)
  assert.equal(editor.hasClipboard.value, true)
  editor.setPlayhead(0)
  const pasting = editor.performPaste(0)
  assert.equal(await pasting, true)
  assert.equal(getTimelineDuration(docB.segments), 42)
  assert.equal(docB.segments[0].sourceBufferId, a.bufferId)
  // Loaded by now: the same paste again is immediate.
  assert.equal(editor.performPaste(0), true)
  assert.equal(editor.undo(), true)
  assert.equal(editor.performPasteToNew() !== null, true)
  editor.closeDocument(appState.activeDocumentId)

  // ── A loop is kept whole ──
  editor.setActiveDocument(b.docId)
  editor.setSelection(30, 31)
  editor.toggleLoop()
  // Timeline 30 to 31 is source 28 to 29 of b: two seconds were pasted before it.
  await until(() => inMemory(b.bufferId, 28.5), 'the loop\'s audio')
  await editor.residency.evictCold()
  for (let t = 28.05; t < 29; t += 0.125) assert.equal(inMemory(b.bufferId, t), true, `loop audio at ${t}`)
  editor.toggleLoop()

  // ── The budget ──
  // Over it, what no window covers leaves by itself.
  editor.setSelection(0, 0.01)
  editor.setPlayhead(0)
  await readRegion(docB.segments, 0, 42, rate, 1)
  assert.ok(residentChunks(b.bufferId) > 300)
  const prevBudget = setResidentBudgetBytes(1000 * 4 * 20)
  await editor.residency.run()
  assert.ok(residentChunks(b.bufferId) <= 20, `${residentChunks(b.bufferId)} chunks`)
  setResidentBudgetBytes(prevBudget)

  // ── Audio that cannot be brought back ──
  // (No file was opened here, so there is nothing to decode again.)
  await editor.residency.evictCold()
  editor.setActiveDocument(a.docId)
  editor.setSelection(0, 40)
  editor.setPlayhead(0)
  // The timeline plays `a` from 0 to 10 and from 12 on; this replaces it all.
  editor.replaceRegion(0, 37, make(9), 'an apply')
  await editor.residency.evictCold()
  await disk.remove(chunkIdOf(a.bufferId, chunkOf(35)))
  const toasts = appState.toasts.length
  assert.equal(docA.undoCount > 0, true)
  const undoSteps = docA.undoCount
  // Something reads it (here: a render of the undo step's timeline would).
  const { sourceInfo } = await import('../../src/audio/sources.js')
  assert.equal(sourceInfo(a.bufferId).length, frames)
  await assert.rejects(Promise.resolve(readRegion([seg(a.bufferId, 0, 40, 0)], 34.9, 35.2, rate, 1)), { name: 'BufferLostError' })
  // The undo steps that need it are gone, with the clipboard cut from it.
  assert.ok(docA.undoCount < undoSteps)
  assert.equal(appState.clips.some(c => c.id === clipFromA), false)
  assert.ok(appState.toasts.length > toasts)

  editor.closeDocument(a.docId)
  editor.closeDocument(b.docId)
  tab.close()
})

test('the editor: closing the active file hands over to the next one at once', async () => {
  const editor = useEditorState()
  const { appState } = editor
  const make = seed => fakeAudioBuffer(8000, 1, 8000, (c, i) => seed + i / 8000)
  const a = editor.createDocument('a.wav', make(1))
  const b = editor.createDocument('b.wav', make(2), { activate: false })
  const c = editor.createDocument('c.wav', make(3), { activate: false })
  await editor.residency.evictCold()
  // The Files panel closing the active file and the one beside it together.
  editor.closeDocuments([a.docId, b.docId])
  assert.deepEqual(appState.documents.map(d => d.name), ['c.wav'])
  assert.equal(appState.activeDocumentId, c.docId)
  editor.closeDocument(c.docId)
  assert.equal(appState.activeDocumentId, null)
})
