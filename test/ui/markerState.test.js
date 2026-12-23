/**
 * Markers as document state: that they survive undo, that they follow the
 * timeline when it is edited underneath them, and that points and ranges
 * follow it differently.
 *
 * The transforms themselves are covered in test/dsp/markers.test.js; what
 * this checks is that every `perform*` actually calls the right one. A
 * transform that is correct and never invoked looks identical from the unit
 * tests.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { useEditorState } from '../../src/composables/useEditorState.js'
import { edgeSettings } from '../../src/composables/edgeSettings.js'
import { isRange } from '../../src/audio/markers.js'

/** What makeDocument reads off an AudioBuffer, plus silent sample data. */
function fakeBuffer(duration = 10) {
  const sampleRate = 48000
  const data = new Float32Array(Math.round(duration * sampleRate))
  return {
    duration, sampleRate, numberOfChannels: 1,
    getChannelData: () => data,
  }
}

/**
 * A document with zero-crossing snapping off.
 *
 * Snapping would move every marker these tests place to somewhere they did
 * not ask for; it is covered in the lovelace selection-edge suite and in
 * test/dsp/zeroCross.test.js.
 */
function freshDocument(editor, name, duration = 10) {
  const { docId } = editor.createDocument(name, fakeBuffer(duration))
  edgeSettings.snapZero = false
  return docId
}

const starts = editor => editor.state.markers.map(m => m.start)
const spans = editor => editor.state.markers.map(m => [m.start, m.end])

// ── State and undo ───────────────────────────────────────────────────────────

test('a new document opens with no markers', () => {
  const editor = useEditorState()
  freshDocument(editor, 'fresh.wav')
  assert.deepEqual(editor.state.markers, [])
})

test('dropping a point puts it at the playhead and is undoable', () => {
  const editor = useEditorState()
  freshDocument(editor, 'drop.wav')

  editor.setPlayhead(3)
  editor.dropMarker()
  assert.deepEqual(starts(editor), [3])
  assert.equal(isRange(editor.state.markers[0]), false)

  editor.undo()
  assert.deepEqual(starts(editor), [])
  editor.redo()
  assert.deepEqual(starts(editor), [3])
})

test('a selection becomes ONE range, not two points', () => {
  const editor = useEditorState()
  freshDocument(editor, 'range.wav')

  editor.setSelection(2, 6)
  const id = editor.addRangeFromSelection('Take 1')
  assert.ok(id)
  assert.equal(editor.state.markers.length, 1)
  assert.deepEqual(spans(editor), [[2, 6]])
  assert.equal(editor.state.markers[0].name, 'Take 1')
})

test('dropping a point where one sits does nothing, and costs no undo step', () => {
  const editor = useEditorState()
  freshDocument(editor, 'dupe.wav')

  editor.dropMarker(4)
  const depth = editor.state.undoCount
  assert.equal(editor.dropMarker(4), null)
  assert.equal(editor.state.markers.length, 1)
  assert.equal(editor.state.undoCount, depth)
})

test('markers are per-document, not global', () => {
  const editor = useEditorState()
  const a = freshDocument(editor, 'a.wav')
  editor.dropMarker(2)

  const b = freshDocument(editor, 'b.wav')
  assert.deepEqual(starts(editor), [])

  editor.setActiveDocument(a)
  assert.deepEqual(starts(editor), [2])
  editor.setActiveDocument(b)
})

// ── Make Range / Make Point / Merge through the state ────────────────────────

test('Make Range and Make Point round-trip, and each is one undo step', () => {
  const editor = useEditorState()
  freshDocument(editor, 'convert.wav')

  const id = editor.dropMarker(3)
  editor.dropMarker(7)

  assert.equal(editor.convertToRange(id), true)
  assert.deepEqual(spans(editor), [[3, 7], [7, null]], 'the end ran to the next marker')

  assert.equal(editor.convertToPoint(id), true)
  assert.deepEqual(spans(editor), [[3, null], [7, null]])

  editor.undo()
  assert.deepEqual(spans(editor), [[3, 7], [7, null]])
})

test('converting something that cannot convert does nothing and costs nothing', () => {
  const editor = useEditorState()
  freshDocument(editor, 'noconvert.wav')
  const id = editor.dropMarker(5)
  const depth = editor.state.undoCount

  assert.equal(editor.convertToPoint(id), false, 'already a point')
  editor.convertToRange(id)
  assert.equal(editor.convertToRange(id), false, 'already a range')
  assert.equal(editor.state.undoCount, depth + 1, 'only the one real conversion')
})

test('Merge makes one range out of two markers', () => {
  const editor = useEditorState()
  freshDocument(editor, 'merge.wav')

  const a = editor.dropMarker(2)
  const b = editor.dropMarker(6)
  assert.equal(editor.mergeMarkerIds([a, b]), true)
  assert.deepEqual(spans(editor), [[2, 6]])
})

// ── Following the timeline ───────────────────────────────────────────────────

test('cutting before a marker pulls it earlier, and undo restores it', () => {
  const editor = useEditorState()
  freshDocument(editor, 'cut.wav')

  editor.dropMarker(6)
  editor.setSelection(1, 3)
  editor.performCut()
  assert.deepEqual(starts(editor), [4])

  editor.undo()
  assert.deepEqual(starts(editor), [6])
})

test('a point inside a cut goes with the audio it marked', () => {
  const editor = useEditorState()
  freshDocument(editor, 'inside.wav')

  editor.dropMarker(2)
  editor.dropMarker(5)
  editor.setSelection(4, 7)
  editor.performCut()
  assert.deepEqual(starts(editor), [2])

  editor.undo()
  assert.deepEqual(starts(editor), [2, 5])
})

test('⚠ a range across a cut SHORTENS where a point inside one is deleted', () => {
  // The asymmetry that makes points and ranges one object with two shapes
  // rather than one shape: the rest of a take survives a cut through it.
  const editor = useEditorState()
  freshDocument(editor, 'straddle.wav')

  editor.setSelection(2, 9)
  editor.addRangeFromSelection('Take')
  editor.dropMarker(5)
  assert.equal(editor.state.markers.length, 2)

  editor.setSelection(4, 6)
  editor.performCut()

  assert.equal(editor.state.markers.length, 1, 'the point at 5 is gone')
  assert.deepEqual(spans(editor), [[2, 7]], 'the range kept its remaining audio')
})

test('pasting inside a range extends it; pasting before one moves it', () => {
  const editor = useEditorState()
  freshDocument(editor, 'paste.wav')

  editor.setSelection(4, 8)
  editor.addRangeFromSelection()
  editor.setSelection(0, 2)
  editor.performCopy()

  editor.performPaste(6)
  assert.deepEqual(spans(editor), [[4, 10]], 'inserted inside the take')

  editor.undo()
  editor.performPaste(1)
  assert.deepEqual(spans(editor), [[6, 10]], 'inserted before it')
})

test('inserting silence moves what follows it', () => {
  const editor = useEditorState()
  freshDocument(editor, 'silence.wav')

  editor.dropMarker(6)
  editor.performInsertSilence(2, 3)
  assert.deepEqual(starts(editor), [9])
})

test('trimming keeps the markers inside and rebases them', () => {
  const editor = useEditorState()
  freshDocument(editor, 'trim.wav')

  editor.dropMarker(1)
  editor.dropMarker(5)
  editor.dropMarker(9)
  editor.setSelection(3, 8)
  editor.performTrimToSelection()
  assert.deepEqual(starts(editor), [2])
})

test('silencing a region leaves markers exactly where they were', () => {
  const editor = useEditorState()
  freshDocument(editor, 'mute.wav')

  editor.dropMarker(2)
  editor.dropMarker(8)
  editor.setSelection(4, 6)
  editor.performSilence()
  assert.deepEqual(starts(editor), [2, 8])
})

// ── Slices and splitting ─────────────────────────────────────────────────────

test('only ranges are slices', () => {
  const editor = useEditorState()
  freshDocument(editor, 'slices.wav')

  editor.dropMarker(1)
  editor.setSelection(3, 6)
  editor.addRangeFromSelection('Take')
  editor.dropMarker(8)

  assert.equal(editor.ranges.value.length, 1)
  assert.equal(editor.ranges.value[0].name, 'Take')
})

test('splitting cuts at every marker edge and does not move the markers', () => {
  const editor = useEditorState()
  freshDocument(editor, 'split.wav')

  editor.dropMarker(3)
  editor.setSelection(5, 8)
  editor.addRangeFromSelection()
  assert.equal(editor.state.segments.length, 1)

  // One point and one range: three distinct cut points, so four segments.
  assert.equal(editor.performSplitAtMarkers(), 3)
  assert.equal(editor.state.segments.length, 4)
  assert.deepEqual(spans(editor), [[3, null], [5, 8]], 'a split changes no durations')

  editor.undo()
  assert.equal(editor.state.segments.length, 1)
})

test('a split that cuts nothing costs no undo step', () => {
  const editor = useEditorState()
  freshDocument(editor, 'nocut.wav')
  editor.dropMarker(0)
  const depth = editor.state.undoCount
  assert.equal(editor.performSplitAtMarkers(), 0)
  assert.equal(editor.state.undoCount, depth)
})

test('setMarkers reports what it kept, not what it was handed', () => {
  const editor = useEditorState()
  freshDocument(editor, 'clamp.wav', 5)

  const far = [2, 8, 15].map(t => ({ id: `m${t}`, start: t, end: null, name: '' }))
  assert.equal(editor.setMarkers(far), 1)
  assert.deepEqual(starts(editor), [2])
})

// ── Placement ────────────────────────────────────────────────────────────────

test('a marker lands on a sample, because a cut can only happen at one', () => {
  const editor = useEditorState()
  freshDocument(editor, 'grid.wav')
  editor.dropMarker(1.000_012_345)
  const t = editor.state.markers[0].start
  assert.equal(t * 48000, Math.round(t * 48000), `${t} is not a whole sample`)
})

test('zero-crossing snapping rides on the shared edge setting', () => {
  const editor = useEditorState()
  const sampleRate = 48000
  const duration = 1
  const data = new Float32Array(sampleRate * duration)
  // 100 Hz: crossings every 10 ms.
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.sin((2 * Math.PI * 100 * i) / sampleRate)
  }
  editor.createDocument('snap.wav', {
    duration, sampleRate, numberOfChannels: 1, getChannelData: () => data,
  })

  edgeSettings.snapZero = false
  editor.dropMarker(0.0503)
  const unsnapped = editor.state.markers[0].start
  // Half a sample is the most onGrid may move it; a zero crossing here is
  // 300 µs away, fifteen times that, so this distinguishes the two.
  assert.ok(Math.abs(unsnapped - 0.0503) <= 0.5 / sampleRate, `off: ${unsnapped}`)

  editor.clearMarkers()
  edgeSettings.snapZero = true
  editor.dropMarker(0.0503)
  const snapped = editor.state.markers[0].start
  assert.ok(Math.abs(snapped - 0.05) < 1e-3, `on: expected ~0.05, got ${snapped}`)

  edgeSettings.snapZero = false
})

// ── A refused edit is not "there is already a marker here" ───────────────────
// dropMarker returns null both for a duplicate and for an edit refused while
// the file is processing, and setMarkers returns 0 the same way. Read off the
// null, the panel reported the wrong cause — and reported it SECOND, under the
// correct toast editBlockedByProcessing raises itself. The callers now ask
// about processing first.

import { readFileSync } from 'node:fs'
const useMarkersSrc = readFileSync(
  new URL('../../src/composables/useMarkers.js', import.meta.url), 'utf8')
const shellSrc = readFileSync(
  new URL('../../src/composables/editorShell.js', import.meta.url), 'utf8')

test('editBlockedByProcessing says its own piece, so callers must not add one', () => {
  const src = readFileSync(
    new URL('../../src/composables/useEditorState.js', import.meta.url), 'utf8')
  assert.match(src, /function editBlockedByProcessing\(\)[\s\S]{0,160}showToast\(/,
    'the premise of the fix: the refusal already reports itself')
})

test('addPoint asks about processing before reading the null', () => {
  const body = useMarkersSrc.slice(useMarkersSrc.indexOf('function addPoint'))
  const guard = body.indexOf('editBlockedByProcessing()')
  const read = body.indexOf('dropMarker() === null')
  assert.ok(guard > -1, 'addPoint checks for a refused edit')
  assert.ok(guard < read, 'and checks it BEFORE the null, or the message is wrong')
})

test('the M shortcut does the same', () => {
  const body = shellSrc.slice(shellSrc.indexOf("key === 'm'"))
  const guard = body.indexOf('editBlockedByProcessing()')
  const read = body.indexOf('dropMarker() === null')
  assert.ok(guard > -1 && guard < read)
})

test('importLabels does too, so a refusal is not read as rows past the end', () => {
  const body = useMarkersSrc.slice(useMarkersSrc.indexOf('async function importLabels'))
  const guard = body.indexOf('editBlockedByProcessing()')
  const parse = body.indexOf('parseAudacityLabels')
  assert.ok(guard > -1 && guard < parse,
    'checked before the file is even parsed')
})

test('a marker is still refused while the file is processing', () => {
  // The behaviour the guard reports on, at the state layer.
  const editor = useEditorState()
  const id = freshDocument(editor, 'proc.wav')
  editor.startProcessing('mastering', id)
  assert.equal(editor.dropMarker(2), null, 'no marker lands mid-process')
  assert.equal(editor.state.markers.length, 0)
  editor.endProcessing(id)
  assert.ok(editor.dropMarker(2), 'and lands once it is over')
  assert.equal(editor.state.markers.length, 1)
  editor.closeDocument(id)
})

// ── Moving a marker nowhere costs nothing ────────────────────────────────────
// The component guard catches a release that never moved, but it cannot see
// the case where SNAPPING pulls a real drag back to the crossing it started
// from. The chokepoint catches all of them, the panel's typed value included.

test('setting a marker to the time it already has records no undo step', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'unmoved.wav')
  editor.dropMarker(2)
  const mid = editor.state.markers[0].id
  const depth = () => editor.canUndo.value
  assert.equal(editor.setMarkerTime(mid, 2), false, 'refused as a no-op')
  assert.deepEqual(starts(editor), [2])
  // Undo once: it must take the marker itself, not an empty step before it.
  editor.undo()
  assert.deepEqual(starts(editor), [], 'one undo reaches past the no-op to the drop')
  assert.equal(depth(), false)
  editor.closeDocument(id)
})

test('an edge set to its own time records no undo step either', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'unmoved-edge.wav')
  editor.setMarkers([{ start: 1, end: 3, name: 'Take One' }])
  const mid = editor.state.markers[0].id
  assert.equal(editor.setMarkerEdgeTime(mid, 'end', 3), false)
  assert.equal(editor.setMarkerEdgeTime(mid, 'start', 1), false)
  assert.deepEqual(spans(editor), [[1, 3]])
  editor.undo()
  assert.deepEqual(spans(editor), [], 'one undo reaches the setMarkers call')
  editor.closeDocument(id)
})

test('a real move still commits', () => {
  const editor = useEditorState()
  const id = freshDocument(editor, 'moved.wav')
  editor.setMarkers([{ start: 1, end: 3, name: 'Take One' }])
  const mid = editor.state.markers[0].id
  assert.equal(editor.setMarkerEdgeTime(mid, 'end', 4), true)
  assert.deepEqual(spans(editor), [[1, 4]])
  editor.undo()
  assert.deepEqual(spans(editor), [[1, 3]], 'the move is its own step')
  editor.closeDocument(id)
})
