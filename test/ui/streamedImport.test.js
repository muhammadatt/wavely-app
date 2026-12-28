/**
 * Streaming import (docs/disk-backed-audio-stage-2.md, step 5): a file decoded
 * a chunk at a time into the source store, each chunk on disk and out of
 * memory before the next is decoded; what happens when the disk is full, the
 * import is cancelled or the file is not one the decoders read; a lost chunk
 * decoded again from the file; and the same in the editor.
 *
 * The worker is run in-process (test/helpers/inlineImportWorker.js), the disk
 * is the fake OPFS, and chunks are 1,000 frames.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createFakeOrigin, createFakeBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'
import { asDecoded, inlineImportWorker, testSignal, wavBytes } from '../helpers/inlineImportWorker.js'

globalThis.__wavelyTestChunkFrames = 1000
globalThis.AudioBuffer ??= class {
  constructor(options) {
    const buffer = createFakeBuffer(options)
    buffer.copyToChannel = (data, channel) => buffer.getChannelData(channel).set(data)
    return buffer
  }
}
const RATE = 8000
globalThis.AudioContext ??= class {
  sampleRate = RATE
  state = 'running'
  addEventListener() {}
  removeEventListener() {}
  resume() { return Promise.resolve() }
}

const { importStreamed, rewriteLostChunks, streamKindOf } = await import('../../src/audio/import/importFile.js')
const { chunkIdOf } = await import('../../src/platform/sourceStore.js')
const { openSpillStore } = await import('../../src/platform/spillStore.js')
const { resample } = await import('../../src/audio/dsp/resample.js')
const { readRegion } = await import('../../src/audio/regionAudio.js')
const {
  shouldStreamImport, storageRoomFor, storageMessage, STREAM_IMPORT_SHARE, checkImport,
} = await import('../../src/platform/memoryBudget.js')
const { useEditorState, setImportEnv, setResidentBudgetBytes } = await import('../../src/composables/useEditorState.js')

const env = { createWorker: inlineImportWorker(), createBuffer: createFakeBuffer }
const wavFile = (signal, rate, name = 'take.wav', options = { bits: 16 }) => new File([wavBytes(signal, rate, options)], name, { type: 'audio/wav' })
const readAll = async (store, id) => {
  const { length, channels } = store.shape(id)
  const out = []
  for (let c = 0; c < channels; c++) out.push(await store.read(id, c, 0, length))
  return out
}
async function withDisk(fn, { quotaBytes = Infinity, sessionId = 'import' } = {}) {
  const tab = createFakeOrigin({ quotaBytes }).openTab()
  try {
    await withChunkedStore(1000, async (store) => {
      const disk = await openSpillStore({ sessionId, nav: tab.nav, createWorker: tab.createWorker })
      store.attachDisk(disk)
      await fn(store, disk)
    })
  } finally {
    tab.close()
  }
}

// ── When a file is streamed ─────────────────────────────────────────────────

test('shouldStreamImport: a file that would be warned about or refused, or is a quarter of the budget decoded', () => {
  const budgetBytes = 1024 ** 3
  const at = share => ({ action: 'ok', newBytes: budgetBytes * share, budgetBytes })
  assert.equal(STREAM_IMPORT_SHARE, 0.25)
  assert.equal(shouldStreamImport(at(0.2)), false)
  assert.equal(shouldStreamImport(at(0.26)), true)
  assert.equal(shouldStreamImport({ action: 'warn', newBytes: 1, budgetBytes }), true)
  assert.equal(shouldStreamImport({ action: 'refuse', newBytes: 1, budgetBytes }), true)
  // A length that could not be read: the old way finds out.
  assert.equal(shouldStreamImport({ action: 'ok', newBytes: null, budgetBytes }), false)
  // A desktop keeps a file that needs resampling in memory up to 40 % of the budget.
  const desk = (share, more) => shouldStreamImport({ ...at(share), mobile: false, ...more })
  assert.equal(desk(0.39, { resampled: true }), false)
  assert.equal(desk(0.41, { resampled: true }), true)
  assert.equal(desk(0.26, { resampled: false }), true)
  assert.equal(desk(0.26, {}), true)
  assert.equal(shouldStreamImport({ ...at(0.26), mobile: true, resampled: true }), true)
  assert.equal(shouldStreamImport({ action: 'warn', newBytes: 1, budgetBytes, mobile: false, resampled: true }), true)
  // With the real arithmetic: an hour of stereo on a phone is refused, so it streams.
  const hour = 3600 * 48000 * 2 * 4
  assert.equal(shouldStreamImport({ ...checkImport({ newBytes: hour, poolBytes: 0, budgetBytes, mobile: true }), newBytes: hour, budgetBytes }), true)
})

test('storageRoomFor: refuses only when the browser says there is not room', async () => {
  const nav = (quota, usage) => ({ storage: { estimate: async () => ({ quota, usage }) } })
  assert.deepEqual(await storageRoomFor(1000, nav(10000, 2000)), { ok: true, freeBytes: 8000 })
  assert.deepEqual(await storageRoomFor(8000, nav(10000, 2000)), { ok: false, freeBytes: 8000 })
  assert.deepEqual(await storageRoomFor(8000, {}), { ok: true, freeBytes: null })
  assert.deepEqual(await storageRoomFor(8000, { storage: { estimate: async () => { throw new Error('no') } } }), { ok: true, freeBytes: null })
  assert.deepEqual(await storageRoomFor(null, nav(10, 0)), { ok: true, freeBytes: null })
  const text = storageMessage({ fileName: 'book.wav', newBytes: 3e9, freeBytes: 1e9 })
  assert.match(text, /book\.wav is too long to open here/)
  assert.match(text, /3\.00 GB.*1\.00 GB/s)
})

// ── Into the store ──────────────────────────────────────────────────────────

test('importStreamed: the file lands in chunks on disk, none of it left in memory, with its peak cache', async () => {
  await withDisk(async (store) => {
    const signal = testSignal(10500, 2)
    const progress = []
    let mostResident = 0
    const off = store.on('stats', (stats) => { mostResident = Math.max(mostResident, stats.residentBytes) })
    const result = await importStreamed(wavFile(signal, RATE), { store, id: 'a', targetRate: RATE, onProgress: f => progress.push(f), ...env })
    off()
    assert.equal(result.ok, true, result.message)
    assert.deepEqual([result.length, result.sampleRate, result.channels, result.sourceRate, result.kind], [10500, RATE, 2, RATE, 'pcm'])
    assert.deepEqual(store.shape('a'), { sampleRate: RATE, channels: 2, length: 10500, chunkFrames: 1000, chunks: 11 })
    const meta = store.meta('a')
    assert.deepEqual([meta.residentChunks, meta.onDisk, meta.lost], [0, true, false])
    assert.equal(store.stats.residentBytes, 0)
    // Never more than the chunk being written.
    assert.ok(mostResident <= 1000 * 2 * 4, `${mostResident} bytes in memory at most`)
    assert.equal(progress.at(-1), 1)

    const back = await readAll(store, 'a')
    const stored = asDecoded(signal, 16)
    assert.deepEqual(back[0], stored[0])
    assert.deepEqual(back[1], stored[1])
    assert.equal(result.peaks.channels.length, 2)
    assert.equal(result.peaks.channels[0].length, Math.ceil(10500 / 256) * 2)
    // Before it finished nothing named the source; the id is taken now.
    await assert.rejects(importStreamed(wavFile(signal, RATE), { store, id: 'a', targetRate: RATE, ...env }).then((r) => { if (!r.ok) throw new Error(r.message) }))
    assert.equal(store.has('a'), true, 'a failed second import leaves the first alone')
  })
})

test('importStreamed: a file at another rate is stored at the editor\'s, as resample() of the whole', async () => {
  await withDisk(async (store) => {
    const signal = testSignal(9000, 1)
    const result = await importStreamed(wavFile(signal, 11025, 'take.wav', { bits: 24 }), { store, id: 'r', targetRate: RATE, ...env })
    assert.equal(result.ok, true, result.message)
    const want = resample(signal[0], 11025, RATE)
    assert.deepEqual([result.length, result.sourceRate], [want.length, 11025])
    assert.deepEqual((await readAll(store, 'r'))[0], want)
  })
})

test('importStreamed: unsupported, cancelled, a broken file and a full disk all leave nothing behind', async () => {
  // Not a format the decoders read.
  await withDisk(async (store) => {
    const ogg = new File([Uint8Array.from('OggS' + '\0'.repeat(60), c => c.charCodeAt(0))], 'a.ogg')
    assert.equal(await streamKindOf(ogg), null)
    assert.equal((await importStreamed(ogg, { store, id: 'x', targetRate: RATE, ...env })).reason, 'unsupported')
    // A WAV the PCM reader does not take (ADPCM): found in the worker.
    const bytes = wavBytes(testSignal(3000, 1), RATE)
    new DataView(bytes.buffer).setUint16(20, 2, true)
    const adpcm = await importStreamed(new File([bytes], 'a.wav'), { store, id: 'x', targetRate: RATE, ...env })
    assert.equal(adpcm.reason, 'unsupported')
    // MP3 with no AudioDecoder (Node, and older browsers).
    const mp3 = new File([new Uint8Array([0xff, 0xfb, 0x90, 0x00, ...new Uint8Array(2000)])], 'a.mp3')
    assert.equal((await importStreamed(mp3, { store, id: 'x', targetRate: RATE, ...env })).reason, 'unsupported')
    assert.equal(store.has('x'), false)
    assert.equal(store.stats.count, 0)
  })

  // Cancelled part way.
  await withDisk(async (store, disk) => {
    const abort = new AbortController()
    let chunks = 0
    const off = store.on('stats', () => { if (++chunks === 6) abort.abort() })
    const result = await importStreamed(wavFile(testSignal(40000, 1), RATE), { store, id: 'c', targetRate: RATE, signal: abort.signal, ...env })
    off()
    assert.equal(result.reason, 'cancelled')
    assert.equal(store.has('c'), false)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(store.stats.residentBytes, 0)
    assert.equal(store.stats.diskBytes, 0, 'the chunks already written are deleted')
    assert.equal(await disk.size(chunkIdOf('c', 0)), null)
    // Already cancelled before it starts.
    const before = await importStreamed(wavFile(testSignal(4000, 1), RATE), { store, id: 'c', targetRate: RATE, signal: abort.signal, ...env })
    assert.equal(before.reason, 'cancelled')
  })

  // The disk fills part way: 'disk', and the chunks written so far go.
  await withDisk(async (store) => {
    const result = await importStreamed(wavFile(testSignal(40000, 1), RATE), { store, id: 'f', targetRate: RATE, ...env })
    assert.equal(result.reason, 'disk', result.message)
    assert.equal(store.has('f'), false)
    assert.equal(store.stats.residentBytes, 0)
  }, { quotaBytes: 30000, sessionId: 'full' })
})

test('a lost chunk of a streamed source is decoded again from the file, and only that chunk is written', async () => {
  await withDisk(async (store, disk) => {
    const signal = testSignal(6500, 1)
    const file = wavFile(signal, RATE)
    assert.equal((await importStreamed(file, { store, id: 'a', targetRate: RATE, ...env })).ok, true)
    await disk.remove(chunkIdOf('a', 3))
    await assert.rejects(store.read('a', 0, 3000, 1000))
    assert.equal(store.chunkLost('a', 3), true)
    assert.equal(store.meta('a').lost, true)

    assert.equal(await rewriteLostChunks(file, { store, id: 'a', ...env }), true)
    assert.equal(store.meta('a').lost, false)
    assert.equal(store.stats.residentBytes, 0, 'back on disk, not left in memory')
    assert.deepEqual((await readAll(store, 'a'))[0], asDecoded(signal, 16)[0])

    // Another file under the same name does not pass for it.
    await disk.remove(chunkIdOf('a', 2))
    await assert.rejects(store.read('a', 0, 2000, 1000))
    assert.equal(await rewriteLostChunks(wavFile(testSignal(6500, 2), RATE), { store, id: 'a', ...env }), false)
    assert.equal(await rewriteLostChunks(wavFile(testSignal(900, 1), RATE), { store, id: 'a', ...env }), false)
    assert.equal(await rewriteLostChunks(file, { store, id: 'nope', ...env }), false)
  })
})

// ── In the editor ───────────────────────────────────────────────────────────

test('the editor: a streamed file opens as a document, plays from disk, edits, and survives a lost chunk', async () => {
  const editor = useEditorState()
  const store = editor.bufferStore
  const tab = createFakeOrigin().openTab()
  store.attachDisk(await openSpillStore({ sessionId: 'editor-import', nav: tab.nav, createWorker: tab.createWorker }))
  const prevEnv = setImportEnv(env)
  const prevBudget = setResidentBudgetBytes(1000 * 4 * 8)
  try {
    assert.equal(await editor.canStreamImport(), true)
    const signal = testSignal(RATE * 30, 1)
    const stored = asDecoded(signal, 16)[0]
    const file = wavFile(signal, RATE, 'chapter.wav')
    const progress = []
    const opened = await editor.importStreamedDocument(file, { onProgress: f => progress.push(f), sourceFormat: { container: 'wav', bitDepth: 16 } })
    assert.equal(opened.ok, true, opened.message)
    const doc = editor.getDocument(opened.docId)
    assert.equal(editor.appState.activeDocumentId, opened.docId)
    assert.deepEqual([doc.name, doc.currentFile.duration, doc.currentFile.sampleRate, doc.currentFile.channels], ['chapter.wav', 30, RATE, 1])
    assert.equal(doc.segments.length, 1)
    assert.equal(doc.segments[0].sourceBufferId, opened.bufferId)
    assert.equal(doc.savedRevision, doc.revision, 'an opened file is not unsaved work')
    assert.equal(editor.isStreamedSource(opened.bufferId), true)
    assert.equal(editor.getBufferSourceFile(opened.bufferId), file)
    assert.ok(editor.getPeakCache(opened.bufferId)?.channels[0].length > 0, 'the waveform draws without a decode')
    assert.equal(progress.at(-1), 1)
    // 240 chunks, and only the playhead's few are ever in memory.
    assert.equal(store.shape(opened.bufferId).chunks, 240)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.ok(store.meta(opened.bufferId).residentChunks <= 8, `${store.meta(opened.bufferId).residentChunks} chunks in memory`)

    // A read anywhere loads its region.
    const part = await readRegion(doc.segments, 20, 20.5, RATE, 1)
    assert.deepEqual(part[0], stored.subarray(20 * RATE, 20.5 * RATE))

    // A chunk lost from the disk comes back from the file.
    const id = opened.bufferId
    await store.evict([id])
    const lostIndex = 100
    assert.equal(store.chunkResident(id, lostIndex), false)
    await tab.nav.storage.getDirectory()
      .then(root => root.getDirectoryHandle('wavely-spill'))
      .then(dir => dir.getDirectoryHandle('editor-import'))
      .then(dir => dir.removeEntry(`${chunkIdOf(id, lostIndex)}.f32`))
    const again = await readRegion(doc.segments, 12.4, 12.7, RATE, 1)
    assert.deepEqual(again[0], stored.subarray(12.4 * RATE, 12.7 * RATE))
    assert.equal(store.meta(id).lost, false)

    // Closing the file forgets it.
    editor.closeDocument(opened.docId)
    assert.equal(store.has(id), false)
    assert.equal(editor.isStreamedSource(id), false)

    // A file the decoders do not read: nothing is opened, and the caller falls back.
    const count = editor.appState.documents.length
    const not = await editor.importStreamedDocument(new File([new Uint8Array(64)], 'a.ogg'))
    assert.deepEqual([not.ok, not.reason], [false, 'unsupported'])
    assert.equal(editor.appState.documents.length, count)
  } finally {
    setImportEnv(prevEnv)
    setResidentBudgetBytes(prevBudget)
    tab.close()
  }
})

// ── AIFF: decoded by us, whatever its length ────────────────────────────────

test('AIFF: a short file is decoded whole by our decoder, never by decodeAudioData', async () => {
  const { decodeAudioFile, isAiffFile, isSupportedFormat } = await import('../../src/audio/loader.js')
  const { aiffBytes } = await import('../helpers/inlineImportWorker.js')
  const { readSourceFormat } = await import('../../src/audio/sourceFormat.js')
  const { estimateDecodedBytes } = await import('../../src/platform/memoryBudget.js')
  const signal = testSignal(2500, 2)
  const ctx = { sampleRate: RATE, decodeAudioData: () => { throw new Error('the browser was asked to decode an AIFF') } }
  for (const [name, options] of [['take.aiff', { bits: 16 }], ['take.aif', { bits: 24 }], ['take.aiff', { compression: 'sowt', bits: 16 }], ['take.aiff', { compression: 'fl32' }]]) {
    const file = new File([aiffBytes(signal, RATE, options)], name)
    assert.equal(isSupportedFormat(file), true)
    assert.equal(await isAiffFile(file), true)
    // Several chunks, joined into one buffer.
    const buffer = await decodeAudioFile(file, ctx, { ...env, chunkFrames: 1000 })
    assert.deepEqual([buffer.length, buffer.numberOfChannels, buffer.sampleRate], [2500, 2, RATE])
    const want = options.compression === 'fl32' ? signal : asDecoded(signal, options.bits)
    for (let c = 0; c < 2; c++) assert.deepEqual(buffer.getChannelData(c), want[c], `${name} ${JSON.stringify(options)} ch ${c}`)
  }

  // At another rate it is converted, as a streamed file is.
  const file = new File([aiffBytes(signal, RATE / 2, { bits: 16 })], 'half.aiff')
  const buffer = await decodeAudioFile(file, ctx, env)
  assert.deepEqual(buffer.getChannelData(0), resample(asDecoded(signal, 16)[0], RATE / 2, RATE))

  // Its length comes from the header: no audio element is asked.
  const format = await readSourceFormat(file)
  assert.equal(format.durationSec, 2500 / (RATE / 2))
  const bytes = await estimateDecodedBytes(file, { sourceFormat: format, sampleRate: RATE, probe: () => { throw new Error('probed') } })
  assert.equal(bytes, 2 * 5000 * 4)
})

test('AIFF: a compression or a file we cannot read is left to the browser; other formats are untouched', async () => {
  const { decodeAudioFile } = await import('../../src/audio/loader.js')
  const { aiffBytes } = await import('../helpers/inlineImportWorker.js')
  const signal = testSignal(500, 1)
  const asked = []
  const ctx = { sampleRate: RATE, decodeAudioData: async (bytes) => { asked.push(bytes.byteLength); return 'browser' } }
  const ulaw = new File([aiffBytes(signal, RATE, { compression: 'ulaw', bits: 16 })], 'phone.aiff')
  assert.equal(await decodeAudioFile(ulaw, ctx, env), 'browser')
  assert.equal(await decodeAudioFile(wavFile(signal, RATE), ctx, env), 'browser')
  assert.equal(asked.length, 2)
  const bytes = aiffBytes(signal, RATE, { bits: 16 })
  // Cut off inside its header: the browser gets it, and its refusal is the import's.
  const cut = new File([bytes.slice(0, 30)], 'cut.aiff')
  await assert.rejects(decodeAudioFile(cut, { sampleRate: RATE, decodeAudioData: async () => { throw new Error('EncodingError') } }, env), /EncodingError/)
})
