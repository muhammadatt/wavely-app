/**
 * Where the export's naming lives.
 *
 * ⚠ IT WAS IN THE RAIL (owner, December 2026: the Name and Start at fields
 * "don't seem like they belong in the sidebar"). They describe the files in
 * the export list, so they belong above that list — where you can see the
 * names you are choosing instead of imagining them. The rail keeps one
 * Export button.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
const panel = read('../../src/components/panels/MarkersPanel.vue')
const dialog = read('../../src/components/panels/ExportRangesDialog.vue')

test('the rail has no naming fields, just the button', () => {
  assert.doesNotMatch(panel, /mk-prefix|mk-seq/)
  assert.doesNotMatch(panel, /\bprefix\b/, 'the panel does not read the prefix at all')
  assert.match(panel, /@click="openExport"/)
})

test('the dialog owns them', () => {
  assert.match(dialog, /prefix, seqStart, planExport/)
  assert.match(dialog, /v-model="prefix"/)
  assert.match(dialog, /v-model\.number="seqStart"/)
})

test('TYPING A NAME RE-PLANS THE LIST, or the fields would describe nothing', () => {
  assert.match(dialog, /watch\(\[prefix, seqStart\], \(\) => planExport\(\)\)/)
})

test('and a re-plan keeps a row the user renamed', () => {
  // Otherwise changing the prefix after renaming two rows throws those two
  // away. planExport carries edits across by marker id.
  const markers = read('../../src/composables/useMarkers.js')
  const fn = markers.slice(markers.indexOf('function planExport'))
  const body = fn.slice(0, fn.indexOf('\n  }\n'))
  assert.match(body, /r\.edited/)
  assert.match(body, /edited\.get\(row\.id\)/)
})
