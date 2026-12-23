/** The five clipboards, and a clip or selection opened as a file of its own. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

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

const { addClip, clipsWithinBudget, clipFileName, MAX_KEPT_CLIPS } = await import('../../src/audio/clips.js')
const { renderRegionToBuffer } = await import('../../src/audio/processing.js')
const { useEditorState } = await import('../../src/composables/useEditorState.js')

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
