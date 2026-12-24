/**
 * Grabbing a marker handle in the waveform's ruler gutter.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hitMarker, inMarkerLane, MARKER_GRAB_PX } from '../../src/audio/markerDrag.js'
import { RULER_GUTTER_HEIGHT } from '../../src/audio/renderer.js'

const pt = (start, id = `p${start}`) => ({ id, start, end: null, name: '' })
const rg = (start, end, id = `r${start}`) => ({ id, start, end, name: '' })

// At 100 px/s with the view at the start of the file, a time in seconds is
// its x in hundreds of pixels.
const VIEW = { scrollLeft: 0, pixelsPerSecond: 100 }
const hit = (markers, xPx, opts = {}) => hitMarker({ markers, xPx, ...VIEW, ...opts })

test('a point is grabbable at its own position, and answers "start"', () => {
  assert.deepEqual(hit([pt(2)], 200), { id: 'p2', edge: 'start' })
})

test('⚠ a range answers WHICH EDGE, so dragging its end leaves its start', () => {
  const r = [rg(2, 5)]
  assert.deepEqual(hit(r, 200), { id: 'r2', edge: 'start' })
  assert.deepEqual(hit(r, 500), { id: 'r2', edge: 'end' })
})

test('the middle of a range is not a handle', () => {
  assert.equal(hit([rg(2, 5)], 350), null)
})

test('the grab radius reaches either side, and stops', () => {
  assert.ok(hit([pt(2)], 200 + MARKER_GRAB_PX))
  assert.ok(hit([pt(2)], 200 - MARKER_GRAB_PX))
  assert.equal(hit([pt(2)], 200 + MARKER_GRAB_PX + 1), null)
  assert.equal(hit([pt(2)], 200 - MARKER_GRAB_PX - 1), null)
})

test('empty space grabs nothing', () => {
  assert.equal(hit([pt(2), pt(5)], 350), null)
})

test('two handles inside one grab radius are still individually reachable', () => {
  // 4 px apart at this zoom — closer than the radius, so both are in range of
  // a click between them. Aiming at one has to get that one.
  const close = [pt(3, 'left'), pt(3.04, 'right')]
  assert.equal(hit(close, 300).id, 'left')
  assert.equal(hit(close, 304).id, 'right')
})

test('a range end and a neighbouring point are told apart', () => {
  const ms = [rg(1, 3, 'range'), pt(3.05, 'point')]
  assert.deepEqual(hit(ms, 300), { id: 'range', edge: 'end' })
  assert.deepEqual(hit(ms, 305), { id: 'point', edge: 'start' })
})

test('no markers, no zoom and no array all return null rather than throwing', () => {
  assert.equal(hit([], 10), null)
  assert.equal(hitMarker({ markers: undefined, xPx: 10, ...VIEW }), null)
  assert.equal(hitMarker({ markers: [pt(2)], xPx: 10, scrollLeft: 0, pixelsPerSecond: 0 }), null)
})

test('scrolling the view moves the handles with the markers', () => {
  const scrolled = { markers: [rg(2, 5)], scrollLeft: 1, pixelsPerSecond: 100 }
  assert.deepEqual(hitMarker({ ...scrolled, xPx: 100 }), { id: 'r2', edge: 'start' })
  assert.deepEqual(hitMarker({ ...scrolled, xPx: 400 }), { id: 'r2', edge: 'end' })
  assert.equal(hitMarker({ ...scrolled, xPx: 200 }), null)
})

test('the marker lane is the ruler gutter and nothing below it', () => {
  assert.equal(inMarkerLane(0, RULER_GUTTER_HEIGHT), true)
  assert.equal(inMarkerLane(RULER_GUTTER_HEIGHT, RULER_GUTTER_HEIGHT), true)
  assert.equal(inMarkerLane(RULER_GUTTER_HEIGHT + 1, RULER_GUTTER_HEIGHT), false)
  // Above the canvas is not the lane either — a drag that ran off the top
  // must not read as still being in the gutter.
  assert.equal(inMarkerLane(-1, RULER_GUTTER_HEIGHT), false)
})

// ── A click is not a drop ────────────────────────────────────────────────────
// The drag begins on pointerdown over a handle, so a plain click on a flag —
// reading its time, or missing a neighbour — reaches the release having moved
// nothing. Committing that recorded an undo step that changed nothing, and the
// history is capped at 50 and budgeted by bytes, so those empty steps evict
// real work. These read the component source: the rule lives in a handler that
// needs a canvas and a pointer, which this suite has neither of.

import { readFileSync } from 'node:fs'
const waveformArea = readFileSync(
  new URL('../../src/components/WaveformArea.vue', import.meta.url), 'utf8')

test('the release commits only when the edge actually moved', () => {
  assert.match(
    waveformArea,
    /if \(!cancelled && draggingMarkerTime\.value !== d\.at\) \{/,
    'handleMarkerUp must compare against where the edge started')
})

test('the drag remembers where the edge started', () => {
  // Without `at` the release has nothing to compare against, so the guard
  // above would read undefined and commit every time.
  assert.match(waveformArea, /draggingMarker\.value = \{ \.\.\.grabbed, at \}/)
})

test('a cancelled drag still commits nothing', () => {
  // pointercancel abandons the marker where it was: a cancel is not a drop,
  // and that rule must survive the no-op guard being added beside it.
  assert.match(waveformArea, /handleMarkerUp\(e\.type === 'pointercancel'\)/)
})
