/**
 * Working with markers on the waveform itself (December 2026 review): a
 * flag's own menu, renaming in place, picking a range up by its span, and a
 * finger-sized target.
 *
 * The geometry is tested directly; the handlers need a canvas and a pointer,
 * so their wiring is read from the source. `npm run smoke` opens the panels.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  hitMarker, hitMarkerBody, MARKER_GRAB_PX,
  TOUCH_MARKER_GRAB_PX, TOUCH_MARKER_LANE_PX,
} from '../../src/audio/markerDrag.js'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const area = read('../../src/components/WaveformArea.vue')
const menu = read('../../src/components/WaveformContextMenu.vue')

const view = { scrollLeft: 0, pixelsPerSecond: 100 }
const range = (id, start, end) => ({ id, start, end, name: '' })
const point = (id, start) => ({ id, start, end: null, name: '' })

// ── Picking a range up by its span ──────────────────────────────────────────

test('the lane over a range answers that range, as a body grab', () => {
  const markers = [range('a', 1, 3)]
  assert.deepEqual(hitMarkerBody({ markers, xPx: 200, ...view }), { id: 'a', edge: 'body' })
  assert.equal(hitMarkerBody({ markers, xPx: 350, ...view }), null, 'outside it, nothing')
})

test('the smallest range under the pointer is the one picked up', () => {
  const markers = [range('bar', 0, 4), range('slice', 1, 2)]
  assert.equal(hitMarkerBody({ markers, xPx: 150, ...view }).id, 'slice')
  assert.equal(hitMarkerBody({ markers, xPx: 300, ...view }).id, 'bar')
})

test('a point has no span to hold', () => {
  assert.equal(hitMarkerBody({ markers: [point('p', 1)], xPx: 100, ...view }), null)
})

test('a handle wins over the span, and a plain click over a range still seeks', () => {
  assert.match(area, /hitMarker\(\{[\s\S]*?\}\)\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*\?\? hitMarkerBody\(/,
    'the body is only asked when no handle answered')
  const up = area.slice(area.indexOf('function handleMarkerUp'), area.indexOf('function beginMarkerDrag'))
  assert.match(up, /d\.edge === 'body'\) setMarkerTime\(d\.id/, 'a body drag moves the range whole')
  assert.match(up, /!d\.moved && d\.seek[\s\S]*setPlayhead\(d\.clickTime\)/, 'and an unmoved press is the old seek')
})

test('a moved range keeps its length inside the file', () => {
  assert.match(area, /totalDuration\.value - d\.length/)
})

// ── A finger ────────────────────────────────────────────────────────────────

test('a finger gets a wider and deeper target than the mouse', () => {
  assert.ok(TOUCH_MARKER_GRAB_PX >= MARKER_GRAB_PX * 3)
  assert.ok(TOUCH_MARKER_LANE_PX >= 36)
  const markers = [point('p', 1)]
  assert.equal(hitMarker({ markers, xPx: 118, ...view }), null, 'out of a mouse\'s reach')
  assert.equal(hitMarker({ markers, xPx: 118, ...view, grabPx: TOUCH_MARKER_GRAB_PX }).id, 'p')
})

test('touch can drag a flag and long-press it for its menu', () => {
  const down = area.slice(area.indexOf('function touchDown'), area.indexOf('function touchMove'))
  assert.match(down, /grabPx: TOUCH_MARKER_GRAB_PX/)
  assert.match(down, /openContextMenu\(clientX, clientY, \{ markerId: flag\?\.id \?\? null \}\)/)
  assert.match(area, /kind: 'marker'/)
  const up = area.slice(area.indexOf('function touchUp'))
  assert.match(up, /g\?\.kind === 'marker'[\s\S]*?handleMarkerUp\(cancelled\)/,
    'a cancelled touch abandons the marker where it was')
})

// ── The flag's menu and renaming in place ───────────────────────────────────

test('a right click on a flag opens that marker\'s menu, elsewhere the edit menu', () => {
  const body = area.slice(area.indexOf('function handleContextMenu'), area.indexOf('function markerHandleAt'))
  assert.match(body, /openContextMenu\(e\.clientX, e\.clientY, \{ markerId: flag\?\.id \?\? null \}\)/)
  for (const label of ['Rename', 'Select range', 'Play range', 'Make point', 'Make range', 'Delete']) {
    assert.ok(menu.includes(`'${label}'`), `the menu offers ${label}`)
  }
})

test('a double click on a flag renames it in place', () => {
  const body = area.slice(area.indexOf('function handleDoubleClick'), area.indexOf('function handleMarkerMove'))
  assert.match(body, /if \(flag\) beginMarkerRename\(flag\.id\)/)
  assert.match(area, /class="marker-rename"/)
})

test('the rename field is focused by hand and keeps its keys from the shortcuts', () => {
  // `autofocus` is ignored on an element Vue inserts later; unfocused, typing
  // "m" in a name dropped a marker and Space started playback.
  assert.match(area, /renameInput\.value\?\.focus\(\)/)
  assert.match(area, /@keydown\.stop/)
  assert.match(area, /@keydown\.esc\.prevent\.stop="endMarkerRename"/)
})

test('a rename that changes nothing costs no undo step', () => {
  assert.match(area, /\(m\.name \?\? ''\) !== renameDraft\.value\) renameMarkerById\(/)
})
