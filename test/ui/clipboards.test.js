/** The five clipboards, and a clip or selection opened as a file of its own. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { namedSource } from '../helpers/sources.js'

const HOOKS = `
const SRC = ${JSON.stringify(new URL('../../src/', import.meta.url).href)}
export async function resolve(specifier, context, next) {
  if (/\\?(worker|url|raw)\\b/.test(specifier)) {
    return { url: 'data:text/javascript,export default "stub:asset"', shortCircuit: true }
  }
  return next(specifier, context)
}
export async function load(url, context, next) {
  const out = await next(url, context)
  if (url.startsWith(SRC) && out.format === 'module') {
    out.source = 'if (!import.meta.env) import.meta.env = {};\\n' + String(out.source)
  }
  return out
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS))

const { addClip, clipsWithinBudget, compactClips, clipFileName, MAX_KEPT_CLIPS } = await import('../../src/audio/clips.js')
const { renderRegionToBuffer } = await import('../../src/audio/processing.js')
const { useEditorState, setHistoryBudgetBytes } = await import('../../src/composables/useEditorState.js')

const SR = 1000
class FakeBuffer {
  get [Symbol.toStringTag]() { return 'AudioBuffer' }

  constructor(channels) {
    this.data = channels
    this.numberOfChannels = channels.length
    this.length = channels[0].length
    this.sampleRate = SR
    this.duration = this.length / SR
  }
  getChannelData(ch) { return this.data[ch] }
  copyToChannel(src, ch) { this.data[ch].set(src) }
}
const ramp = () => Float32Array.from({ length: 2 * SR }, (_, i) => i / SR)

test('five clips, newest first, and a kept one is not pushed out', () => {
  let clips = []
  for (let i = 0; i < 7; i++) clips = addClip(clips, { id: i, kept: i === 1 })
  assert.deepEqual(clips.map(c => c.id), [6, 5, 4, 3, 1])
  const full = [1, 2, 3, 4].map(id => ({ id, kept: true }))
  assert.equal(MAX_KEPT_CLIPS, 4)
  assert.deepEqual(addClip([{ id: 0 }, ...full], { id: 9 }).map(c => c.id), [9, 1, 2, 3, 4])
})

test('old clips let go of audio nothing else plays once it passes the budget', () => {
  const clip = (id, buf, kept) => ({ id, kept, segments: [{ sourceBufferId: buf }] })
  const fit = (clips, live = []) => clipsWithinBudget(clips, {
    currentId: 'a', liveIds: new Set(live), bytesOf: () => 10, budgetBytes: 20,
  }).map(c => c.id)
  assert.deepEqual(fit([clip('a', 1), clip('b', 2), clip('c', 3)]), ['a', 'b'])
  assert.deepEqual(fit([clip('a', 1), clip('b', 2), clip('c', 3, true)]), ['a', 'c'], 'kept ones stay')
  assert.deepEqual(fit([clip('a', 1), clip('b', 2), clip('c', 3)], [1]), ['a', 'b', 'c'], 'an open file holds it anyway')
  assert.deepEqual(fit([clip('a', 1), clip('b', 1), clip('c', 1)]), ['a', 'b', 'c'], 'one buffer counts once')
})

test('a clip’s file name keeps the extension and never repeats', () => {
  assert.equal(clipFileName('Ch 04.wav', []), 'Ch 04 (clip).wav')
  assert.equal(clipFileName('Ch 04.wav', ['Ch 04 (clip).wav']), 'Ch 04 (clip 2).wav')
  assert.equal(clipFileName('Ch 04 (clip 2).flac', []), 'Ch 04 (clip).flac')
  assert.equal(clipFileName('Take', []), 'Take (clip).wav')
})

test('paste inserts the clip picked, and copying picks the new one', () => {
  const editor = useEditorState()
  editor.createDocument('a.wav', new FakeBuffer([ramp()]))
  editor.setSelection(0, 0.25)
  editor.performCopy()
  editor.setSelection(0, 0.5)
  editor.performCopy()
  const [second, first] = editor.appState.clips
  assert.equal(editor.appState.clipId, second.id)
  editor.performPaste(0)
  assert.equal(editor.totalDuration.value, 2.5)
  editor.selectClip(first.id)
  editor.performPaste(0)
  assert.equal(editor.totalDuration.value, 2.75)
})

test('copy to a new file: the audio, format and channels, unsaved, and the clipboard untouched', () => {
  const editor = useEditorState()
  const { docId } = editor.createDocument('Take.flac', new FakeBuffer([ramp()]), { sourceFormat: { container: 'flac' } })
  // Stereo over a mono clip: the count is the file's, not its audio's.
  editor.performMakeStereo()
  editor.setSelection(0.5, 1.25)
  const clips = editor.appState.clips
  const made = editor.performCopyToNew()
  assert.equal(editor.appState.clips, clips)
  assert.equal(editor.state.name, 'Take (clip).flac')
  assert.equal(editor.appState.activeDocumentId, made)
  assert.equal(editor.state.currentFile.channels, 2)
  assert.equal(editor.state.currentFile.sampleRate, SR)
  assert.deepEqual(editor.state.currentFile.sourceFormat, { container: 'flac' })
  assert.equal(editor.documentHasUnsavedWork(made), true)
  const [x] = renderRegionToBuffer(editor.state.segments, 0, 0.75, SR, 1)
  assert.deepEqual([...x], [...ramp().subarray(500, 1250)])

  // Its audio outlives the file it came from.
  const id = editor.state.segments[0].sourceBufferId
  editor.closeDocument(docId)
  assert.ok(editor.getBuffer(id))
})

test('paste to a new file works after its source closed, silence included', () => {
  const editor = useEditorState()
  const { docId } = editor.createDocument('Take.wav', new FakeBuffer([ramp()]))
  editor.setSelection(0.5, 1)
  editor.performSilence()
  editor.setSelection(0.5, 1)
  editor.performCopy()
  editor.closeDocument(docId)
  const made = editor.performPasteToNew()
  assert.equal(editor.totalDuration.value, 0.5)
  assert.equal(editor.getDocument(made).currentFile.sampleRate, SR, 'a silent clip keeps its rate')
})

test('a short clip of audio only clips hold is copied out; a long one is left alone', () => {
  const src = new FakeBuffer([ramp()])
  const clip = (start, end) => ({ segments: [{ sourceBufferId: namedSource('s', src), sourceStart: start, sourceEnd: end, outputStart: 0 }] })
  const makeBuffer = (channels, length) => new FakeBuffer(Array.from({ length: channels }, () => new Float32Array(length)))
  // As the editor does: the new buffers are stored before the clips are read.
  const run = (clips, held = []) => {
    const added = compactClips(clips, { heldIds: new Set(held), makeBuffer })
    for (const { id, buffer } of added) namedSource(id, buffer)
    return added
  }

  const c = clip(0.5, 0.75)
  const [made] = run([c])
  assert.equal(made.buffer.length, 270, 'with 10 ms to spare on each side for a paste’s crossfade')
  assert.equal(c.segments[0].sourceBufferId, made.id)
  const [x] = renderRegionToBuffer(c.segments, 0, 0.25, SR, 1)
  assert.deepEqual([...x], [...ramp().subarray(500, 750)])

  assert.deepEqual(run([clip(0, 1.5)]), [])
  assert.deepEqual(run([clip(0.5, 0.75)], ['s']), [], 'a file still holds it')
  assert.equal(run([clip(0.5, 0.75), clip(0.5, 0.75)]).length, 1, 'the same piece twice is copied once')
})

test('closing a file lets go of it though a clip of it stays, and clipboards can be removed', (t) => {
  const editor = useEditorState()
  globalThis.AudioBuffer = class extends FakeBuffer {
    constructor({ numberOfChannels, length }) { super(Array.from({ length: numberOfChannels }, () => new Float32Array(length))) }
  }
  t.after(() => { delete globalThis.AudioBuffer })
  for (const d of [...editor.appState.documents]) editor.closeDocument(d.id)
  editor.clearClips()
  assert.equal(editor.poolBytes.value, 0)

  const { docId } = editor.createDocument('Ch.wav', new FakeBuffer([ramp()]))
  editor.setSelection(0.5, 0.75)
  editor.performCopy()
  assert.equal(editor.clipOnlyBytes(), 0, 'the open file plays it')
  editor.setSelection(1, 1.25)
  editor.performCopy()
  editor.closeDocument(docId)
  assert.equal(editor.poolBytes.value, 2 * 270 * 4)
  assert.equal(editor.clipOnlyBytes(), 2 * 270 * 4)

  const [newest, older] = editor.appState.clips
  editor.removeClip(newest.id)
  assert.equal(editor.appState.clipId, older.id)
  editor.removeClip(older.id)
  assert.equal(editor.hasClipboard.value, false)
  assert.equal(editor.poolBytes.value, 0)
})

test('old clipboards and undo history share one allowance', (t) => {
  const editor = useEditorState()
  for (const d of [...editor.appState.documents]) editor.closeDocument(d.id)
  editor.clearClips()
  const bytes = 2 * SR * 4
  const prev = setHistoryBudgetBytes(2 * bytes)
  t.after(() => setHistoryBudgetBytes(prev))
  const { docId } = editor.createDocument('Ch.wav', new FakeBuffer([ramp()]))
  let most = 0
  for (let i = 0; i < 6; i++) {
    editor.selectAll()
    editor.performCopy()
    editor.replaceRegion(0, 2, new FakeBuffer([ramp()]), 'gain', docId, null)
    most = Math.max(most, editor.poolBytes.value)
  }
  // The file, the current clip, and the shared allowance of two.
  assert.ok(most <= 4 * bytes, `${most / bytes} files' worth of audio`)
})
