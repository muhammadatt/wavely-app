/**
 * The export plan's row state — found in review of PR #243.
 *
 * ⚠ ONE FLAG MEANT TWO THINGS. `edited` was set both when a name was typed
 * and when a checkbox was ticked, and `planExport` keeps an edited row's old
 * name — so ticking a row froze its name, and All / None froze every row,
 * which made the Name field appear to do nothing at all.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

const HOOKS = `
const SRC = ${JSON.stringify(new URL('../../src/', import.meta.url).href)}
export async function resolve(s, c, n) {
  if (/\\?(worker|url|raw)\\b/.test(s)) return { url: 'data:text/javascript,export default "x"', shortCircuit: true }
  return n(s, c)
}
export async function load(u, c, n) {
  const o = await n(u, c)
  if (u.startsWith(SRC) && o.format === 'module') o.source = 'if (!import.meta.env) import.meta.env = {};\\n' + String(o.source)
  return o
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS))

const { useEditorState } = await import('../../src/composables/useEditorState.js')
const { useMarkers } = await import('../../src/composables/useMarkers.js')

const SR = 44100
class FB {
  constructor(ch, sr = SR) {
    this.data = ch; this.numberOfChannels = ch.length; this.length = ch[0].length
    this.sampleRate = sr; this.duration = this.length / sr
  }
  getChannelData(c) { return this.data[c] }
  copyToChannel(s, c) { this.data[c].set(s) }
}
globalThis.AudioBuffer = function ({ length, numberOfChannels, sampleRate }) {
  return new FB(Array.from({ length: numberOfChannels }, () => new Float32Array(length)), sampleRate)
}

/** A 10 s document carrying three ranges. */
function threeRanges() {
  const editor = useEditorState()
  editor.createDocument('take.wav', new FB([new Float32Array(SR * 10)]))
  const m = useMarkers()
  for (const [s, e] of [[1, 2], [3, 4], [5, 6]]) {
    editor.setSelection(s, e)
    editor.addRangeFromSelection()
  }
  editor.setSelection(null, null)
  m.prefix.value = 'take'
  m.seqStart.value = 1
  m.planExport()
  return m
}

const names = m => m.exportRows.value.map(r => r.name)
const included = m => m.exportRows.value.map(r => r.include)

test('a fresh plan names every range from the prefix', () => {
  const m = threeRanges()
  assert.deepEqual(names(m), ['take 1', 'take 2', 'take 3'])
  assert.deepEqual(included(m), [true, true, true])
})

test('TICKING A ROW DOES NOT FREEZE ITS NAME', () => {
  const m = threeRanges()
  const id = m.exportRows.value[1].id
  m.setRowIncluded(id, false)
  m.prefix.value = 'scene'
  m.planExport()
  assert.deepEqual(names(m), ['scene 1', 'scene 2', 'scene 3'],
    'row 2 kept its old name, so it would export out of step with the rest')
})

test('but the row stays unticked through the rename', () => {
  const m = threeRanges()
  m.setRowIncluded(m.exportRows.value[1].id, false)
  m.prefix.value = 'scene'
  m.planExport()
  assert.deepEqual(included(m), [true, false, true])
})

test('ALL / NONE DOES NOT KILL THE NAME FIELD', () => {
  // This was the worst of it: two clicks flagged every row, and typing in
  // Name then changed nothing at all.
  const m = threeRanges()
  m.setAllIncluded(false)
  m.setAllIncluded(true)
  m.prefix.value = 'chapter'
  m.planExport()
  assert.deepEqual(names(m), ['chapter 1', 'chapter 2', 'chapter 3'])
})

test('a name the user typed DOES survive a re-plan', () => {
  const m = threeRanges()
  m.setRowName(m.exportRows.value[0].id, 'Opening')
  m.prefix.value = 'scene'
  m.planExport()
  assert.deepEqual(names(m), ['Opening', 'scene 2', 'scene 3'])
})

test('and it survives a tick as well as a rename', () => {
  const m = threeRanges()
  m.setRowName(m.exportRows.value[0].id, 'Opening')
  m.setRowIncluded(m.exportRows.value[2].id, false)
  m.prefix.value = 'scene'
  m.planExport()
  assert.deepEqual(names(m), ['Opening', 'scene 2', 'scene 3'])
  assert.deepEqual(included(m), [true, true, false])
})

test('START AT 0 NUMBERS FROM 0, not 1', () => {
  // `Math.round(x) || 1` treats 0 as missing, so the field showed 0 and the
  // rows numbered from 1.
  const m = threeRanges()
  m.seqStart.value = 0
  m.planExport()
  assert.deepEqual(names(m), ['take 0', 'take 1', 'take 2'])
})

test('an empty or unparseable Start at still falls back to 1', () => {
  const m = threeRanges()
  for (const bad of ['', null, undefined, NaN, -3]) {
    m.seqStart.value = bad
    m.planExport()
    assert.equal(names(m)[0], 'take 1', `${String(bad)} should fall back`)
  }
})

// ── The dialog and the document must not drift apart ───────────────────────

test('EXPORT NEVER DOES NOTHING IN SILENCE', async () => {
  // `sliceCount` is live and `exportRows` is a snapshot. When they disagree
  // this returned with no toast and no state change — a primary button that
  // did nothing and said nothing.
  const editor = useEditorState()
  const m = threeRanges()
  assert.equal(m.exportRows.value.length, 3)

  editor.clearMarkers()                     // the ranges the rows describe
  const before = editor.appState.toasts.length
  await m.exportRanges()

  assert.ok(editor.appState.toasts.length > before, 'it must say why nothing happened')
  assert.match(editor.appState.toasts.at(-1).message, /gone|nothing/i)
  assert.equal(m.exportOpen.value, false, 'and stop offering a list that is not there')
})
