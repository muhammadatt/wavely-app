/**
 * The markers / slicer panels use the app's buttons.
 *
 * ⚠ THEY DID NOT (owner, December 2026). These panels shipped a hand-rolled
 * button — a white-to-transparent gradient with a 17 % white outline, an
 * AMBER gradient on hover, a GREEN gradient for the primary and a CORAL one
 * for the destructive — a look used nowhere else in the app. Matching it back
 * by copying hex values is how it drifts again, so the panels use BaseButton
 * and this pins that.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
const PANELS = [
  ['Markers', '../../src/components/panels/MarkersPanel.vue'],
  ['Beat Slicer', '../../src/components/panels/SlicerPanel.vue'],
  ['Export ranges', '../../src/components/panels/ExportRangesDialog.vue'],
]
const base = read('../../src/components/ui/BaseButton.vue')

for (const [name, file] of PANELS) {
  const src = read(file)

  test(`${name} takes its buttons from BaseButton`, () => {
    assert.match(src, /import BaseButton from/)
    assert.match(src, /<BaseButton/)
  })

  test(`${name} has no gradient button of its own`, () => {
    const style = src.slice(src.indexOf('<style'))
    assert.doesNotMatch(style, /linear-gradient/,
      'the invented look was a gradient; the app has none on a button')
  })

  test(`${name} does not re-state the primary fill by hand`, () => {
    // A copied hex is the drift. BaseButton owns the colour.
    const style = src.slice(src.indexOf('<style'))
    assert.doesNotMatch(style, /#86e8ff|#9beeff/i)
  })
}

test('the primary really is the app primary, so the panels inherit it', () => {
  // If BaseButton ever restyles, these panels follow rather than diverge.
  assert.match(base, /'--btn-bg':\s*'#86e8ff'/)
  assert.match(base, /'--btn-fg':\s*'#08161a'/)
})

test('a destructive action is coral TEXT, as Discard for good is', () => {
  // EmptyState's .try-own.danger — the same button, not a red one.
  const empty = read('../../src/components/EmptyState.vue')
  assert.match(empty, /\.try-own\.danger\s*\{\s*color:\s*#ff8a80/)
  // Delete silences moved to its own tool, and took the rule with it.
  const panel = read('../../src/components/panels/RemoveSilencesPanel.vue')
  assert.match(panel, /\.rs-warn\s*\{[^}]*#ff8a80/)
  assert.match(panel, /class="rs-warn"/)
})
