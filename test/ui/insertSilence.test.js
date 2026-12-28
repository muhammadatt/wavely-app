import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getTimelineDuration, insertSilence, selectionAfterInsert } from '../../src/audio/operations.js'
import { useEditorState } from '../../src/composables/useEditorState.js'
import { useInsertSilence } from '../../src/composables/useInsertSilence.js'
import { namedSource } from '../helpers/sources.js'

globalThis.window ??= new EventTarget()
globalThis.CustomEvent ??= class extends Event { constructor(t, o) { super(t); this.detail = o?.detail } }

const buffer = { duration: 4, sampleRate: 48000, numberOfChannels: 1 }
const clip = [{ id: 'a', sourceBufferId: namedSource('b', buffer), sourceStart: 0, sourceEnd: 4, outputStart: 0 }]
const shape = segs => segs.map(s => (s.sourceBufferId
  ? [s.outputStart, s.sourceStart, s.sourceEnd] : [s.outputStart, 'silence', s.duration]))

test('silence splits the audio it lands in and moves the rest later', () => {
  const out = insertSilence(clip, 1.5, 2)
  assert.deepEqual(shape(out), [[0, 0, 1.5], [1.5, 'silence', 2], [3.5, 1.5, 4]])
  assert.equal(getTimelineDuration(out), 6)
})

test('silence at the start and the end leaves the audio in one piece', () => {
  assert.deepEqual(shape(insertSilence(clip, 0, 1)), [[0, 'silence', 1], [1, 0, 4]])
  assert.deepEqual(shape(insertSilence(clip, 4, 1)), [[0, 0, 4], [4, 'silence', 1]])
  assert.deepEqual(shape(insertSilence([], 0, 1)), [[0, 'silence', 1]])
  assert.equal(insertSilence(clip, 1, 0), clip)
})

test('a selection keeps covering the audio it covered', () => {
  const sel = { start: 1, end: 2 }
  assert.deepEqual(selectionAfterInsert(sel, 0, 3), { start: 4, end: 5 })
  assert.deepEqual(selectionAfterInsert(sel, 1, 3), { start: 4, end: 5 })
  assert.deepEqual(selectionAfterInsert(sel, 1.5, 3), { start: 1, end: 5 })
  assert.deepEqual(selectionAfterInsert(sel, 2, 3), { start: 1, end: 2 })
  assert.equal(selectionAfterInsert(null, 1, 3), null)
})

test('the tool inserts where it says, and one undo takes it back', () => {
  const editor = useEditorState()
  editor.createDocument('pause.wav', buffer)
  editor.state.playhead = 2
  const tool = useInsertSilence()
  tool.lengthS.value = 0.5
  assert.equal(tool.apply(), true)
  assert.equal(editor.state.segments[1].outputStart, 2)
  assert.equal(editor.totalDuration.value, 4.5)
  assert.equal(editor.state.playhead, 2)

  tool.place.value = 'end'
  assert.equal(tool.apply(), true)
  assert.equal(editor.totalDuration.value, 5)
  assert.equal(editor.state.playhead, 4.5)

  editor.undo()
  editor.undo()
  assert.equal(editor.totalDuration.value, 4)
})

test('a length that is empty, zero or too long is refused', () => {
  const editor = useEditorState()
  editor.createDocument('bad.wav', buffer)
  const tool = useInsertSilence()
  for (const bad of ['', 0, -1, 601, NaN]) {
    tool.lengthS.value = bad
    assert.equal(tool.canApply.value, false, String(bad))
    assert.equal(tool.apply(), false, String(bad))
  }
  assert.equal(editor.totalDuration.value, 4)
})
