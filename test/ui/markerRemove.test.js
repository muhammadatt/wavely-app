/**
 * Removing one marker.
 *
 * ⚠ THE ONLY ROUTE WAS HIDDEN (owner, December 2026, asking whether one
 * existed at all). The per-row ✕ was `opacity: 0` until the row was hovered,
 * so deleting a single marker was something you had to already know about —
 * and on a touch screen, where there is no hover, it could not be reached.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { DROP_OUT_PX, inMarkerLane, isDropOut } from '../../src/audio/markerDrag.js'

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
const panel = read('../../src/components/panels/MarkersPanel.vue')
const waveform = read('../../src/components/WaveformArea.vue')

const GUTTER = 18

// ── The row button ──────────────────────────────────────────────────────────

test('the per-row delete is always drawn, not revealed on hover', () => {
  const css = panel.slice(panel.indexOf('.mk-del {'))
  const block = css.slice(0, css.indexOf('}'))
  assert.doesNotMatch(block, /opacity:\s*0\b/, 'a touch screen has no hover')
  assert.doesNotMatch(panel, /\.mk-row:hover \.mk-del/)
})

test('and it is still wired to one marker, not all of them', () => {
  assert.match(panel, /class="mk-del"[\s\S]{0,120}deleteMarker\(m\.id\)/)
})

// ── Dragging it out of the lane ─────────────────────────────────────────────

test('a drag ending inside the lane is a move, never a removal', () => {
  for (const y of [0, 1, GUTTER / 2, GUTTER]) {
    assert.ok(inMarkerLane(y, GUTTER), `y=${y} is in the lane`)
    assert.equal(isDropOut(y, GUTTER), false, `y=${y} must not remove`)
  }
})

test('nor is a small slip below it — a nudge wanders', () => {
  assert.equal(isDropOut(GUTTER + 1, GUTTER), false)
  assert.equal(isDropOut(GUTTER + DROP_OUT_PX, GUTTER), false, 'the threshold is exclusive')
})

test('DRAGGED CLEAR OF THE LANE IT IS REMOVED, either way out', () => {
  // TwistedWave: "Remove a marker by drag and dropping it out of the ruler"
  // (manual §11.1).
  assert.equal(isDropOut(GUTTER + DROP_OUT_PX + 1, GUTTER), true, 'down into the waveform')
  assert.equal(isDropOut(-DROP_OUT_PX - 1, GUTTER), true, 'up off the top')
})

test('the threshold is well clear of the lane itself', () => {
  assert.ok(DROP_OUT_PX > GUTTER * 2,
    'a threshold near the lane height would delete on an ordinary nudge')
})

// ── Wiring ──────────────────────────────────────────────────────────────────

test('the removal previews itself — the marker vanishes as it leaves', () => {
  // A destructive gesture with no warning is not one worth having, and the
  // honest warning is the result: drag back and it returns.
  const fn = waveform.slice(waveform.indexOf('const displayMarkers'))
  const body = fn.slice(0, fn.indexOf('\n})'))
  assert.match(body, /markerDragOut\.value.*filter/s)
})

test('releasing clear of the lane deletes instead of moving', () => {
  const fn = waveform.slice(waveform.indexOf('function handleMarkerUp'))
  const body = fn.slice(0, fn.indexOf('\n}\n'))
  const del = body.indexOf('deleteMarker')
  const move = body.indexOf('setMarkerEdgeTime')
  assert.ok(del > -1 && move > -1 && del < move, 'the removal branch returns first')
})

test('a CANCELLED drag out does not delete — a cancel is not a drop', () => {
  const fn = waveform.slice(waveform.indexOf('function handleMarkerUp'))
  const body = fn.slice(0, fn.indexOf('\n}\n'))
  assert.match(body, /if \(!cancelled\)\s*\{\s*\n?\s*deleteMarker/)
})
