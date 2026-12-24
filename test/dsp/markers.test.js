/**
 * The marker model: points and ranges, conversion between them, and how both
 * follow a timeline edit.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MARKER_EPSILON,
  createMarker,
  isRange,
  markerEnd,
  markerLength,
  normalizeMarkers,
  addMarker,
  removeMarker,
  renameMarker,
  moveMarker,
  setMarkerEdge,
  makeRange,
  makePoint,
  mergeMarkers,
  rangesOf,
  markersAfterDelete,
  markersAfterTrimTo,
  markersAfterInsert,
  clampMarkers,
} from '../../src/audio/markers.js'

/** A point with a predictable id. */
const pt = (start, id = `p${start}`, name = '') => ({ id, start, end: null, name })
/** A range with a predictable id. */
const rg = (start, end, id = `r${start}`, name = '') => ({ id, start, end, name })

const starts = ms => ms.map(m => m.start)
const spans = ms => ms.map(m => [m.start, m.end])
const ids = ms => ms.map(m => m.id)

// ── The two shapes ───────────────────────────────────────────────────────────

test('a marker is a point until it is given an end', () => {
  const p = createMarker(2)
  assert.equal(isRange(p), false)
  assert.equal(markerEnd(p), 2, 'a point ends where it starts')
  assert.equal(markerLength(p), 0)

  const r = createMarker(2, { end: 5 })
  assert.equal(isRange(r), true)
  assert.equal(markerEnd(r), 5)
  assert.equal(markerLength(r), 3)
})

test('createMarker gives every marker its own id', () => {
  assert.notEqual(createMarker(1).id, createMarker(1).id)
})

// ── Ordering and collapse ────────────────────────────────────────────────────

test('markers come back in start order', () => {
  assert.deepEqual(starts(normalizeMarkers([pt(5), rg(1, 3), pt(4)])), [1, 4, 5])
})

test('coincident points collapse to one', () => {
  const out = normalizeMarkers([pt(2, 'first'), pt(2 + MARKER_EPSILON / 2, 'second')])
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'first')
})

test('preferId decides which of a colliding pair survives', () => {
  const pair = [pt(2, 'sitting'), pt(2 + MARKER_EPSILON / 2, 'dragged')]
  assert.equal(normalizeMarkers(pair, 'dragged')[0].id, 'dragged')
})

test('⚠ ranges do NOT collapse — two takes may start together, nest or overlap', () => {
  // The points-only model could not express any of these.
  const together = normalizeMarkers([rg(2, 5, 'a'), rg(2, 9, 'b')])
  assert.equal(together.length, 2, 'same start')
  assert.equal(normalizeMarkers([rg(0, 10, 'outer'), rg(3, 4, 'inner')]).length, 2, 'nested')
  assert.equal(normalizeMarkers([rg(0, 6, 'x'), rg(4, 9, 'y')]).length, 2, 'overlapping')
})

test('a range shorter than MARKER_EPSILON is empty and is dropped', () => {
  assert.deepEqual(normalizeMarkers([rg(2, 2 + MARKER_EPSILON / 2)]), [])
  assert.equal(normalizeMarkers([rg(2, 2 + MARKER_EPSILON * 10)]).length, 1)
})

test('a point landing on a range start is not a duplicate of it', () => {
  const out = normalizeMarkers([rg(2, 5, 'range'), pt(2, 'point')])
  assert.deepEqual(ids(out), ['range', 'point'])
})

// ── The small editors ────────────────────────────────────────────────────────

test('every editor is pure', () => {
  const original = [pt(1), rg(3, 6)]
  const frozen = JSON.parse(JSON.stringify(original))

  addMarker(original, pt(2))
  removeMarker(original, 'p1')
  renameMarker(original, 'p1', 'Chapter 1')
  moveMarker(original, 'p1', 9)
  setMarkerEdge(original, 'r3', 'end', 8)
  makeRange(original, 'p1', 10)
  makePoint(original, 'r3')
  mergeMarkers(original, ['p1', 'r3'])

  assert.deepEqual(JSON.parse(JSON.stringify(original)), frozen)
})

test('moving a range carries its length with it', () => {
  const out = moveMarker([rg(2, 5)], 'r2', 6)
  assert.deepEqual(spans(out), [[6, 9]])
})

test('a marker cannot be moved below zero', () => {
  assert.deepEqual(starts(moveMarker([pt(1)], 'p1', -4)), [0])
})

test('dragging an edge past its partner swaps them rather than inverting', () => {
  // Cool Edit p. 89: the second point of a range is always the end.
  const out = setMarkerEdge([rg(2, 5)], 'r2', 'start', 9)
  assert.deepEqual(spans(out), [[5, 9]])
})

test('dragging one edge leaves the other where it was', () => {
  assert.deepEqual(spans(setMarkerEdge([rg(2, 5)], 'r2', 'end', 8)), [[2, 8]])
  assert.deepEqual(spans(setMarkerEdge([rg(2, 5)], 'r2', 'start', 1)), [[1, 5]])
})

// ── Make Range / Make Point ──────────────────────────────────────────────────

test('Make Range runs the new end to the next marker', () => {
  const out = makeRange([pt(2, 'a'), pt(7, 'b')], 'a', 10)
  assert.deepEqual(spans(out), [[2, 7], [7, null]])
})

test('Make Range on the last marker runs to the end of the timeline', () => {
  assert.deepEqual(spans(makeRange([pt(6, 'a')], 'a', 10)), [[6, 10]])
})

test('Make Range at the very end of the timeline does nothing', () => {
  const at = [pt(10, 'a')]
  assert.deepEqual(makeRange(at, 'a', 10), at)
})

test('Make Range on something that is already a range does nothing', () => {
  const r = [rg(2, 5, 'a')]
  assert.deepEqual(makeRange(r, 'a', 10), r)
})

test('Make Point keeps the start and drops the end', () => {
  const out = makePoint([rg(2, 5, 'a', 'Take 1')], 'a')
  assert.equal(isRange(out[0]), false)
  assert.equal(out[0].start, 2)
  assert.equal(out[0].name, 'Take 1', 'the name survives the conversion')
})

test('a point and a range round-trip through both conversions', () => {
  const once = makeRange([pt(2, 'a'), pt(7, 'b')], 'a', 10)
  assert.deepEqual(spans(makePoint(once, 'a')), [[2, null], [7, null]])
})

// ── Merge ────────────────────────────────────────────────────────────────────

test('Merge spans the earliest start and the latest end', () => {
  const out = mergeMarkers([rg(1, 3, 'a'), rg(6, 9, 'b'), pt(12, 'c')], ['a', 'b'])
  assert.deepEqual(spans(out), [[1, 9], [12, null]])
})

test('Merge takes the name of the earliest item', () => {
  // Cool Edit p. 90: "inherits the name from the earliest item chosen".
  const out = mergeMarkers([rg(6, 9, 'b', 'Later'), rg(1, 3, 'a', 'Earlier')], ['a', 'b'])
  assert.equal(out[0].name, 'Earlier')
})

test('Merge turns two points into one range', () => {
  assert.deepEqual(spans(mergeMarkers([pt(2, 'a'), pt(6, 'b')], ['a', 'b'])), [[2, 6]])
})

test('Merging fewer than two markers does nothing', () => {
  const one = [rg(1, 3, 'a')]
  assert.deepEqual(mergeMarkers(one, ['a']), one)
  assert.deepEqual(mergeMarkers(one, []), one)
})

// ── Slices ───────────────────────────────────────────────────────────────────

test('⚠ the slices are the ranges — nothing is derived from the gaps', () => {
  // The points-only model turned these three markers into four slices.
  const out = rangesOf([pt(1), rg(3, 5, 'a'), pt(6), rg(8, 9, 'b')])
  assert.deepEqual(ids(out), ['a', 'b'])
})

test('a file with only points has no slices', () => {
  assert.deepEqual(rangesOf([pt(1), pt(4)]), [])
})

test('three marked takes give three slices, not seven spans', () => {
  const takes = [rg(1, 3, 'a'), rg(10, 14, 'b'), rg(30, 33, 'c')]
  assert.equal(rangesOf(takes).length, 3)
})

// ── Edit-following ───────────────────────────────────────────────────────────

test('a cut before a marker pulls it earlier by the length removed', () => {
  assert.deepEqual(starts(markersAfterDelete([pt(5), pt(8)], 1, 3)), [3, 6])
  assert.deepEqual(spans(markersAfterDelete([rg(5, 8)], 1, 3)), [[3, 6]])
})

test('a cut after a marker leaves it alone', () => {
  assert.deepEqual(starts(markersAfterDelete([pt(1)], 5, 7)), [1])
  assert.deepEqual(spans(markersAfterDelete([rg(1, 3)], 5, 7)), [[1, 3]])
})

test('a point inside a cut goes with the audio it marked', () => {
  const out = markersAfterDelete([pt(2, 'before'), pt(6, 'inside'), pt(9, 'after')], 5, 7)
  assert.deepEqual(ids(out), ['before', 'after'])
  assert.deepEqual(starts(out), [2, 7])
})

test('⚠ a range straddling a cut SHORTENS — the rest of the take is still there', () => {
  // This is the asymmetry that makes points and ranges different objects: a
  // point inside a cut is gone, a range across one survives shorter.
  assert.deepEqual(spans(markersAfterDelete([rg(2, 10)], 4, 6)), [[2, 8]], 'cut inside')
  assert.deepEqual(spans(markersAfterDelete([rg(2, 10)], 1, 4)), [[1, 7]], 'cut over the start')
  assert.deepEqual(spans(markersAfterDelete([rg(2, 10)], 8, 12)), [[2, 8]], 'cut over the end')
})

test('a range wholly inside a cut is gone', () => {
  assert.deepEqual(markersAfterDelete([rg(4, 6)], 2, 9), [])
})

test('a zero-width or inverted cut changes nothing', () => {
  const m = [pt(4), rg(6, 8)]
  assert.deepEqual(markersAfterDelete(m, 2, 2), m)
  assert.deepEqual(markersAfterDelete(m, 6, 2), m)
})

test('trimming keeps what is inside and rebases to zero', () => {
  const out = markersAfterTrimTo([pt(1), pt(4), rg(6, 7), pt(12)], 3, 8)
  assert.deepEqual(starts(out), [1, 3])
})

test('trimming clips a range that hangs over an edge', () => {
  assert.deepEqual(spans(markersAfterTrimTo([rg(1, 9)], 3, 8)), [[0, 5]])
})

test('an insert pushes everything at or after it later', () => {
  assert.deepEqual(starts(markersAfterInsert([pt(1), pt(4), pt(9)], 4, 2)), [1, 6, 11])
})

test('an insert inside a range extends it; one at its edge does not', () => {
  assert.deepEqual(spans(markersAfterInsert([rg(2, 8)], 5, 2)), [[2, 10]], 'inside')
  assert.deepEqual(spans(markersAfterInsert([rg(2, 8)], 2, 2)), [[4, 10]], 'at the start')
  assert.deepEqual(spans(markersAfterInsert([rg(2, 8)], 8, 2)), [[2, 8]], 'at the end')
})

test('an insert of nothing changes nothing', () => {
  assert.deepEqual(starts(markersAfterInsert([pt(4)], 2, 0)), [4])
})

test('clamping drops what fell off and clips what hangs over', () => {
  assert.deepEqual(starts(clampMarkers([pt(-1), pt(2), pt(12)], 10)), [2])
  assert.deepEqual(spans(clampMarkers([rg(8, 14)], 10)), [[8, 10]])
})
