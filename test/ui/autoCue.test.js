/**
 * Auto-Cue's editor-state half: marking found phrases as ranges, and the
 * settings store the detector shares with Delete Silence.
 *
 * The scan itself runs on a worker and the composable that drives it needs a
 * browser, so what is checked here is the part that touches the document:
 * `addPhraseRanges`. The detector's own behaviour is in
 * test/dsp/phraseDetect.test.js; `npm run smoke` opens the panel.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { useEditorState } from '../../src/composables/useEditorState.js'
import { edgeSettings } from '../../src/composables/edgeSettings.js'
import { PHRASE_DEFAULTS } from '../../src/audio/dsp/phraseDetect.js'

function fakeBuffer(duration = 10) {
  return {
    duration, sampleRate: 1000, numberOfChannels: 1, length: duration * 1000,
    getChannelData: () => new Float32Array(duration * 1000),
  }
}

function freshDocument(editor, name, duration = 10) {
  const { docId } = editor.createDocument(name, fakeBuffer(duration))
  edgeSettings.snapZero = false
  return docId
}

const spans = editor => editor.state.markers.map(m => [m.start, m.end])

// ── Marking found phrases ───────────────────────────────────────────────────

test('each phrase becomes a range', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'phrases.wav')
  const added = editor.addPhraseRanges([
    { start: 1, end: 2 },
    { start: 3.5, end: 4.25 },
  ])
  assert.equal(added, 2)
  assert.deepEqual(spans(editor), [[1, 2], [3.5, 4.25]])
  editor.closeDocument(id)
})

test('the ranges are left UNNAMED, so an export is not named twice', () => {
  // A range's name is appended to the exported file name; "Phrase 1" would
  // turn `ch04 1.wav` into `ch04 1 Phrase 1.wav`.
  const editor = useEditorState()
  const id = freshDocument(editor, 'named.wav')
  editor.addPhraseRanges([{ start: 1, end: 2 }])
  assert.equal(editor.state.markers[0].name, '')
  editor.closeDocument(id)
})

test('they are ranges, not points — only ranges become files', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'ranges.wav')
  editor.addPhraseRanges([{ start: 1, end: 2 }])
  assert.equal(editor.state.markers[0].end, 2)
  assert.equal(editor.ranges.value.length, 1)
  editor.closeDocument(id)
})

test('one scan is one undo step, however many phrases it found', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'undo.wav')
  editor.addPhraseRanges([
    { start: 1, end: 2 }, { start: 3, end: 4 }, { start: 5, end: 6 },
  ])
  assert.equal(spans(editor).length, 3)
  editor.undo()
  assert.deepEqual(spans(editor), [], 'one undo takes the whole scan')
  editor.closeDocument(id)
})

test('a scan KEEPS hand-made markers elsewhere in the file', () => {
  // Cool Edit adds to the Cue List; it does not replace it.
  const editor = useEditorState()
  const id = freshDocument(editor, 'keep.wav')
  editor.dropMarker(8)
  editor.addPhraseRanges([{ start: 1, end: 2 }])
  assert.equal(editor.state.markers.length, 2)
  assert.ok(editor.state.markers.some(m => m.end === null && m.start === 8),
    'the hand-made point survived')
  editor.closeDocument(id)
})

test('RE-SCANNING THE SAME STRETCH ADDS NOTHING, and costs no undo step', () => {
  // Tuning the detector means scanning again and again. A plain add would
  // pile up a duplicate set per scan.
  const editor = useEditorState()
  const id = freshDocument(editor, 'rescan.wav')
  const found = [{ start: 1, end: 2 }, { start: 3, end: 4 }]
  assert.equal(editor.addPhraseRanges(found), 2)
  assert.equal(editor.addPhraseRanges(found), 0, 'the second scan adds nothing')
  assert.equal(spans(editor).length, 2, 'and leaves no duplicates')
  editor.undo()
  assert.deepEqual(spans(editor), [], 'one undo reaches past the no-op to the scan')
  editor.closeDocument(id)
})

test('a re-scan that found one new phrase adds only that one', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'partial.wav')
  editor.addPhraseRanges([{ start: 1, end: 2 }])
  const added = editor.addPhraseRanges([{ start: 1, end: 2 }, { start: 3, end: 4 }])
  assert.equal(added, 1)
  assert.deepEqual(spans(editor), [[1, 2], [3, 4]])
  editor.closeDocument(id)
})

test('a zero-length phrase is dropped rather than stored as a dud range', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'zero.wav')
  assert.equal(editor.addPhraseRanges([{ start: 2, end: 2 }]), 0)
  assert.deepEqual(spans(editor), [])
  editor.closeDocument(id)
})

test('phrases are clamped to the file, never left past its end', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'clamp.wav', 5)
  editor.addPhraseRanges([{ start: 4, end: 9 }])
  const [[, end]] = spans(editor)
  assert.ok(end <= 5, `end ${end} is inside the 5 s file`)
  editor.closeDocument(id)
})

test('nothing found means no undo step', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'none.wav')
  assert.equal(editor.addPhraseRanges([]), 0)
  assert.equal(editor.canUndo.value, false)
  editor.closeDocument(id)
})

test('marking is refused while the file is processing', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'busy.wav')
  editor.startProcessing('mastering', id)
  assert.equal(editor.addPhraseRanges([{ start: 1, end: 2 }]), 0)
  assert.deepEqual(spans(editor), [])
  editor.endProcessing(id)
  assert.equal(editor.addPhraseRanges([{ start: 1, end: 2 }]), 1)
  editor.closeDocument(id)
})

test('the ranges land on the sample grid, so two pieces can meet exactly', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'grid.wav')       // 1000 Hz: 1 ms a sample
  editor.addPhraseRanges([{ start: 1.00049, end: 2.00049 }])
  for (const t of spans(editor)[0]) {
    assert.equal(t, Math.round(t * 1000) / 1000, `${t} is off the grid`)
  }
  editor.closeDocument(id)
})

// ── The shared settings store ───────────────────────────────────────────────

test('the detector settings are a module of their own, shared by both features', () => {
  // Cool Edit shows the same four fields in Auto-Cue Settings (p. 76) and
  // Delete Silence (p. 73). Keeping them outside either composable is what
  // makes a narrator's tuning carry from one to the other, and is why the
  // module exists before Delete Silence does.
  const src = readFileSync(
    new URL('../../src/composables/phraseSettings.js', import.meta.url), 'utf8')
  assert.match(src, /wavely:phrase-settings/, 'kept per browser')
  assert.match(src, /normalizePhraseSettings/, 'what is read back is validated')
})

test('Auto-Cue does not carry its own copy of the settings', () => {
  const src = readFileSync(
    new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  assert.match(src, /from '\.\/phraseSettings\.js'/)
  assert.doesNotMatch(src, /silenceMs:\s*\d/, 'no second set of defaults here')
})

test('the scan offsets region-local phrases back into timeline time', () => {
  // The worker measures a rendered region and reports from its start. Without
  // the offset every range would land at the top of the file whenever the
  // user had selected a passage further in.
  const src = readFileSync(
    new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  assert.match(src, /start: span\.start \+ p\.start/)
  assert.match(src, /end: span\.start \+ p\.end/)
})

test('the scan pins its document, since it commits after an await', () => {
  const src = readFileSync(
    new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  const mark = src.slice(src.indexOf('function findPhrasesAndMark'))
  const pin = mark.indexOf('pinActiveDocument')
  const check = mark.indexOf('pin.check()')
  const commit = mark.indexOf('addPhraseRanges(')
  assert.ok(pin > -1 && check > pin && commit > check,
    'pinned, then checked after the await, then committed')
})

test('there is no separate Find Beats command, and the reason is recorded', () => {
  // Not "deliberately absent because this is a voice product" — the editor is
  // not voice-only, and that was the wrong reason. The real one is that Cool
  // Edit documents no beat-specific parameter and one settings dialog for both
  // commands, which differ in the cue type they tag; the scan itself is the
  // same, and test/dsp/phraseDetect.test.js shows ours marking a drum loop.
  const src = readFileSync(
    new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /function findBeats/)
  assert.match(src, /no\s+\*\s+separate algorithm to build/,
    'the reason is the absent algorithm, not the audience')
  assert.match(src, /WHAT IT WILL NOT DO/,
    'and the limit of a level detector on dense music is stated')
  assert.doesNotMatch(src, /this product is for voice/,
    'the editor is a general audio editor; only the marketing is voice-led')
})

test('the defaults the panel starts from are the detector\'s own', () => {
  assert.equal(PHRASE_DEFAULTS.silenceMs, 140)
  assert.equal(PHRASE_DEFAULTS.validMs, 25)
})
