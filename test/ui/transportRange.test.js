/** Where Play starts: the selection, the playhead inside it, or the file. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { playRange } from '../../src/composables/useTransport.js'

const sel = { start: 10, end: 60 }

test('a playhead inside the selection is where Play starts; a repeat goes back to its start', () => {
  assert.deepEqual(playRange(sel, 45, 100), { startFrom: 45, endAt: 60, loopStart: 10 })
})

test('a playhead at an edge or outside plays the selection from its start', () => {
  for (const at of [0, 10, 59.99, 60, 80]) {
    assert.deepEqual(playRange(sel, at, 100), { startFrom: 10, endAt: 60, loopStart: 10 }, `at ${at}`)
  }
})

test('with no selection, the file from the playhead, or from the top at its end', () => {
  assert.deepEqual(playRange(null, 45, 100), { startFrom: 45, endAt: null, loopStart: 0 })
  assert.deepEqual(playRange(null, 100, 100), { startFrom: 0, endAt: null, loopStart: 0 })
})
