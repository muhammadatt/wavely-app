/**
 * The export dialog is a modal, and the shell has to know that.
 *
 * ⚠ IT DID NOT (found reviewing PR #243). `modalOpen` listed the command
 * palette, context menu, files panel, save dialog, effects menu and floating
 * windows — not this one — so every editor shortcut reached the document
 * underneath it. Measured: with the dialog open, four presses of Ctrl+Z took
 * the markers to 0 while it went on listing three rows and offering to
 * export them, and M added a range the list could never show.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
const shell = read('../../src/composables/editorShell.js')
const dialog = read('../../src/components/panels/ExportRangesDialog.vue')

test('it counts as a modal, so shortcuts stop at it', () => {
  const expr = shell.slice(shell.indexOf('const modalOpen ='))
  assert.match(expr.slice(0, expr.indexOf('\n\n')), /exportOpen\.value/)
})

test('and it is on the Escape ladder with the other dialogs', () => {
  const fn = shell.slice(shell.indexOf('function closeTopModal'))
  const body = fn.slice(0, fn.indexOf('\n  }\n'))
  assert.match(body, /exportOpen\.value.*closeExport/s)
})

test('Escape does not close it mid-write', () => {
  // A half-written archive is worse than a dialog that will not close.
  const fn = shell.slice(shell.indexOf('function closeTopModal'))
  const body = fn.slice(0, fn.indexOf('\n  }\n'))
  assert.match(body, /!isExporting\.value.*closeExport/s)
})

test('ONE MECHANISM: the dialog keeps no Escape listener of its own', () => {
  // Its private capture listener did the closing while hiding the dialog
  // from modalOpen — which is exactly how the bug stayed invisible.
  assert.doesNotMatch(dialog, /addEventListener\('keydown'/)
  assert.doesNotMatch(dialog, /key === 'Escape'/)
})
