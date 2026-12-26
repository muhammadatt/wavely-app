/**
 * Stepping by hit (src/audio/transientNav.js) — TwistedWave's "Move Cursor to
 * Transient" and its Shift-Tab (manual §4.8), on `]` `[` `}` `{`.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { SAME_HIT_S, hitFrom, stepTarget, extendTarget } from '../../src/audio/transientNav.js'

const HITS = [0.5, 1.0, 1.5, 2.0]
const DUR = 4

// ── hitFrom ─────────────────────────────────────────────────────────────────

test('it finds the hit either side', () => {
  assert.equal(hitFrom(HITS, 0.7, 1), 1.0)
  assert.equal(hitFrom(HITS, 0.7, -1), 0.5)
})

test('THE HIT YOU ARE STANDING ON IS SKIPPED, or stepping would stop dead', () => {
  // Step onto 1.0, step again: without the epsilon the second press finds 1.0
  // itself, because the playhead is now exactly there.
  assert.equal(hitFrom(HITS, 1.0, 1), 1.5)
  assert.equal(hitFrom(HITS, 1.0, -1), 0.5)
  // And just off it, by less than the epsilon, behaves the same way.
  assert.equal(hitFrom(HITS, 1.0 + SAME_HIT_S / 2, 1), 1.5)
})

test('past the last hit there is nothing that way', () => {
  assert.equal(hitFrom(HITS, 3, 1), null)
  assert.equal(hitFrom(HITS, 0.1, -1), null)
  assert.equal(hitFrom([], 1, 1), null)
})

// ── stepTarget ──────────────────────────────────────────────────────────────

test('stepping walks the hits in order', () => {
  let at = 0
  const seen = []
  for (let i = 0; i < 4; i++) { at = stepTarget(HITS, at, 1, DUR); seen.push(at) }
  assert.deepEqual(seen, [0.5, 1.0, 1.5, 2.0])
})

test('THE ENDS OF THE FILE ARE STOPS — the last slice is reachable', () => {
  // Without this, stepping forward from the final hit returns nothing and the
  // last slice (final hit → end of file) can never be selected by stepping.
  assert.equal(stepTarget(HITS, 2.0, 1, DUR), DUR)
  assert.equal(stepTarget(HITS, 0.5, -1, DUR), 0)
})

test('a step that would not move returns null', () => {
  assert.equal(stepTarget(HITS, DUR, 1, DUR), null)
  assert.equal(stepTarget(HITS, 0, -1, DUR), null)
  assert.equal(stepTarget([], 0, -1, DUR), null)
})

// ── extendTarget ────────────────────────────────────────────────────────────

const ext = (selection, dir, playhead = 0) =>
  extendTarget(HITS, { selection, playhead, dir, duration: DUR })

test('with nothing selected it runs from the playhead to the next hit', () => {
  assert.deepEqual(ext(null, 1, 0.7), { start: 0.7, end: 1.0 })
  assert.deepEqual(ext(null, -1, 0.7), { start: 0.5, end: 0.7 })
})

test('IT GROWS AN EXISTING SELECTION, so presses take in slice after slice', () => {
  let sel = ext(null, 1, 0.5)
  assert.deepEqual(sel, { start: 0.5, end: 1.0 })
  sel = ext(sel, 1)
  assert.deepEqual(sel, { start: 0.5, end: 1.5 }, 'the far edge moved, the near one stayed')
  sel = ext(sel, 1)
  assert.deepEqual(sel, { start: 0.5, end: 2.0 })
})

test('and the backward press moves the START, not the end', () => {
  // Otherwise a back press after a forward one turns the selection inside out
  // instead of extending it the other way.
  const sel = ext({ start: 1.0, end: 1.5 }, -1)
  assert.deepEqual(sel, { start: 0.5, end: 1.5 })
})

test('extending to the end of the file works, and then stops', () => {
  const sel = ext({ start: 1.5, end: 2.0 }, 1)
  assert.deepEqual(sel, { start: 1.5, end: DUR })
  assert.equal(ext(sel, 1), null)
})

test('a zero-length result is refused rather than clearing the selection', () => {
  // setSelection nulls itself when start === end, so returning one would wipe
  // the selection the user is building.
  assert.equal(extendTarget([0.5], { selection: null, playhead: 0.5, dir: 1, duration: 0.5 }), null)
})

// ── Play this slice (December 2026 review) ──────────────────────────────────

import { sliceAround } from '../../src/audio/transientNav.js'

test('the slice round a time runs from the hit before it to the hit after', () => {
  assert.deepEqual(sliceAround([1, 2, 3], 2.4, 4), { start: 2, end: 3 })
})

test('on a hit, it is the slice that hit starts', () => {
  assert.deepEqual(sliceAround([1, 2, 3], 2, 4), { start: 2, end: 3 })
})

test('the ends of the file stand in where there is no hit', () => {
  assert.deepEqual(sliceAround([1, 2], 0.5, 4), { start: 0, end: 1 })
  assert.deepEqual(sliceAround([1, 2], 3, 4), { start: 2, end: 4 })
  assert.deepEqual(sliceAround([], 3, 4), { start: 0, end: 4 })
  assert.equal(sliceAround([1], 0, 0), null)
})
