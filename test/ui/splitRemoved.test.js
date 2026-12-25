/**
 * Split is gone, and should stay gone.
 *
 * ⚠ IT WAS A NO-OP (owner, December 2026). Both halves — split at the
 * playhead, split at the selection's edges — cut the EDL's segment list and
 * nothing else. Measured on a 6 s file: 1 segment became 2 (playhead) and 3
 * (edges), and both renders were BIT-IDENTICAL to the unsplit file, same
 * duration and same 264600 samples. Nor were they visible: the waveform
 * renderer reads segments only to compute peaks and never draws a boundary,
 * nothing snaps to a segment edge, zero-crossing search reads straight
 * across them, and no segment count is shown anywhere.
 *
 * Splitting in place means something in an editor where clips are objects
 * you can grab and move. Ours is selection-based — you select a time range
 * and cut it — so there is nothing for a segment boundary to be. Cool Edit's
 * "Split by Markers" meaning is Export ranges, which writes real files.
 *
 * This guards the re-add: it is an obvious-looking gap ("every editor has
 * Split") and the reason it is absent is not obvious from the UI.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')

test('the editor has no split operation left', () => {
  const state = read('../../src/composables/useEditorState.js')
  assert.doesNotMatch(state, /function performSplit\b/)
  assert.doesNotMatch(state, /function performSplitAtSelectionEdges\b/)
  assert.doesNotMatch(state, /function performSplitAtMarkers\b/)
})

test('nothing offers it: no rail tool, no palette entry', () => {
  const registry = read('../../src/ui/registry.js')
  assert.doesNotMatch(registry, /id: 'split'/)
  assert.doesNotMatch(registry, /SplitPanel/)
})

test('and no selection action, on either shell', () => {
  // The phone had its own Split button, behind the dev flag.
  const actions = read('../../src/composables/useSelectionActions.js')
  assert.doesNotMatch(actions, /\bsplit\b/)
  const mobile = read('../../src/components/mobile/MobileSelectionBar.vue')
  assert.doesNotMatch(mobile, /mobile-split|@click="split"/)
})

test('splitAtPlayhead itself stays — real edits are built on it', () => {
  // Cut and trim split segments as a step; it is the user-facing operation
  // that had nothing to show for itself, not the primitive.
  const ops = read('../../src/audio/operations.js')
  assert.match(ops, /export function splitAtPlayhead/)
})
