/**
 * Applies are pinned to the document they started on.
 *
 * File tabs stay usable while an apply renders, and `state` follows the active
 * tab, so the state API's docId defaults (the active document) would commit a
 * render into the file the user switched to and leave the original stuck on
 * "processing". Every apply passes the docId it captured; the plugins' applies
 * also refuse to commit at all if the active file changed (pinActiveDocument),
 * because their measurements and renders may have read either file.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { useEditorState, DocumentSwitchedError } from '../../src/composables/useEditorState.js'

const fakeBuffer = () => ({ duration: 4, sampleRate: 48000, numberOfChannels: 1 })

test('a pinned job passes while its document is active and refuses once the user switches', () => {
  const editor = useEditorState()
  const { docId: a } = editor.createDocument('a.wav', fakeBuffer())
  const pin = editor.pinActiveDocument('HF Limiter')
  assert.equal(pin.docId, a)
  pin.check()
  const { docId: b } = editor.createDocument('b.wav', fakeBuffer())
  assert.equal(editor.appState.activeDocumentId, b)
  assert.throws(() => pin.check(), (err) => {
    assert.ok(err instanceof DocumentSwitchedError)
    assert.equal(err.message, 'HF Limiter was not applied: you switched files while it rendered')
    return true
  })
  // Back on the original file it still refuses: a render that ran while B
  // was active may have read B.
  editor.setActiveDocument(a)
  assert.throws(() => pin.check(), DocumentSwitchedError)
})

test('a switch away and back refuses even when no check ran in between', () => {
  const editor = useEditorState()
  const { docId: a } = editor.createDocument('round-a.wav', fakeBuffer())
  const { docId: b } = editor.createDocument('round-b.wav', fakeBuffer(), { activate: false })
  const pin = editor.pinActiveDocument('PHATaSS')
  editor.setActiveDocument(b)
  editor.setActiveDocument(a)
  assert.equal(editor.appState.activeDocumentId, a)
  assert.throws(() => pin.check(), DocumentSwitchedError)
})

test('closing the active document is a switch; staying put is not', () => {
  const editor = useEditorState()
  const { docId: a } = editor.createDocument('close-a.wav', fakeBuffer())
  const { docId: c } = editor.createDocument('close-c.wav', fakeBuffer(), { activate: false })
  const stay = editor.pinActiveDocument('Stay')
  editor.setActiveDocument(a) // already active: not a change
  editor.closeDocument(c) // closing a background tab moves nothing
  stay.check()
  editor.closeDocument(a)
  assert.throws(() => stay.check(), DocumentSwitchedError)
})

test('processing status lands on the pinned document, not the active one', () => {
  const editor = useEditorState()
  const { docId: a } = editor.createDocument('status-a.wav', fakeBuffer())
  editor.startProcessing('Applying...', a)
  const { docId: b } = editor.createDocument('status-b.wav', fakeBuffer())
  editor.endProcessing(a)
  assert.equal(editor.getDocument(a).isProcessing, false)
  assert.equal(editor.getDocument(b).isProcessing, false)
})

const ROOT = new URL('../../', import.meta.url).pathname
function sources(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return sources(p)
    return /\.(js|vue)$/.test(e.name) ? [p] : []
  })
}

test('a pinned apply holds its file active until it ends; an unpinned job does not', () => {
  const editor = useEditorState()
  const { docId: a } = editor.createDocument('hold-a.wav', fakeBuffer())
  const { docId: b } = editor.createDocument('hold-b.wav', fakeBuffer())
  editor.setActiveDocument(a)
  const pin = editor.pinActiveDocument('VoxPressor')
  editor.startProcessing('Applying...', pin.docId, pin)
  // A switch is refused, and so is a new file taking over as the active one:
  // either would make the apply refuse to commit when it finishes.
  assert.equal(editor.setActiveDocument(b), false)
  const { docId: c } = editor.createDocument('hold-c.wav', fakeBuffer())
  assert.equal(editor.appState.activeDocumentId, a)
  assert.ok(editor.getDocument(c), 'the new file is open, behind the held one')
  pin.check()
  editor.endProcessing(pin.docId)
  assert.equal(editor.setActiveDocument(b), true)

  // A job that names its document throughout (server mastering) holds nothing.
  editor.startProcessing('Mastering...', b)
  assert.equal(editor.setActiveDocument(a), true)
  editor.endProcessing(b)
})

test('every pinned apply hands its pin to startProcessing', () => {
  for (const file of sources('src/composables')) {
    const text = readFileSync(join(ROOT, file), 'utf8')
    text.split('\n').forEach((line, i) => {
      if (!/\bstartProcessing\(/.test(line) || /^\s*(\*|\/\/)/.test(line) || /function startProcessing\b/.test(line)) return
      if (/pin\.docId\)/.test(line)) assert.fail(`${file}:${i + 1} starts a pinned apply without holding its file (pass the pin)`)
    })
  }
})


test('no apply commits or clears status through the active-document default', () => {
  const offenders = []
  for (const f of sources('src')) {
    if (f.endsWith('useEditorState.js')) continue
    const src = readFileSync(join(ROOT, f), 'utf8')
    // Every call names its document: the line carries a docId (`docId`,
    // `pin.docId`, or a job's own id). A call without one relies on the default.
    const lines = src.split('\n')
    lines.forEach((line, i) => {
      if (!/\b(startProcessing|endProcessing|replaceRegion)\(/.test(line)) return
      if (/^\s*(\*|\/\/)/.test(line) || /function (startProcessing|endProcessing|replaceRegion)\b/.test(line)) return
      // A call broken over lines ends on the line that closes it.
      let call = line
      for (let j = i + 1; j < lines.length && /\($|,$/.test(call.trimEnd()); j++) call += lines[j]
      if (!/docId/i.test(call)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(offenders, [])
})

test('every apply passes the selection it started on, so Undo can put it back', () => {
  // replaceRegion falls back to the LIVE selection when none is passed, which
  // by commit time can be whatever the user selected while the render ran.
  const offenders = []
  for (const f of sources('src')) {
    if (f.endsWith('useEditorState.js')) continue
    const lines = readFileSync(join(ROOT, f), 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (!/\breplaceRegion\(/.test(line)) return
      if (/^\s*(\*|\/\/)/.test(line) || /function replaceRegion\b/.test(line)) return
      let call = line
      for (let j = i + 1; j < lines.length && /\($|,$/.test(call.trimEnd()); j++) call += lines[j]
      if (!/selection/i.test(call)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(offenders, [])
})

// ── Awaited scans are pinned too ────────────────────────────────────────────
// Copilot's review of PR #243 found three unpinned awaits: the phrase/silence
// scan, the label import's file read, and the transient-hit scan. Each could
// publish one file's results into another, and Delete them would then cut at
// those positions. A scan is not an "apply", so these are not caught by the
// docId rule above; they are caught here.

const srcOf = n => readFileSync(new URL(`../../src/composables/${n}`, import.meta.url), 'utf8')

/** The body of `name` in `src`, up to its closing brace at that indent. */
function bodyOf(src, name) {
  const i = src.indexOf(name)
  assert.ok(i !== -1, `${name} not found`)
  const rest = src.slice(i)
  const end = rest.search(/\n  \}\n/)
  return rest.slice(0, end === -1 ? rest.length : end)
}

test('the phrase/silence scan pins the document around its worker', () => {
  // findPhrasesAndMark pinned and findSilences did not, so Find silences
  // could publish spans for a file the user had switched away from.
  const body = bodyOf(srcOf('useAutoCue.js'), 'async function scan(')
  assert.match(body, /pinActiveDocument\(/, 'pinned where the await is')
  const pinAt = body.indexOf('pinActiveDocument(')
  const awaitAt = body.indexOf('await findRegionPhrases')
  const checkAt = body.indexOf('pin.check()')
  assert.ok(pinAt < awaitAt, 'pinned before the await')
  assert.ok(checkAt > awaitAt, 'checked after it, before anything is returned')
  assert.ok(body.indexOf('return {') > checkAt, 'nothing is published before the check')
})

test('the label import pins the document around reading the file', () => {
  const body = bodyOf(srcOf('useMarkers.js'), 'async function importLabels(')
  const pinAt = body.indexOf('pinActiveDocument(')
  const readAt = body.indexOf('await file.text()')
  const checkAt = body.indexOf('pin.check()')
  const commitAt = body.indexOf('setMarkers(')
  assert.ok(pinAt !== -1 && pinAt < readAt, 'pinned before the read')
  assert.ok(checkAt > readAt, 'checked after it')
  assert.ok(commitAt > checkAt, 'and nothing replaces the markers before the check')
})

test('hit navigation pins, and tells an aborted scan from an empty one', () => {
  // ensureHits returned [] for a FAILED scan, and the ends of the file count
  // as stops — so a failure jumped the playhead to the end of the file.
  const src = srcOf('useTransientNav.js')
  for (const fn of ['async function step(', 'async function extend(']) {
    const body = bodyOf(src, fn)
    assert.match(body, /pinActiveDocument\(/, `${fn} pins`)
    assert.match(body, /!list \|\| !documentStillPinned\(pin\)/, `${fn} refuses both`)
  }
  const ensure = src.slice(src.indexOf('const promise = (async ()'))
  assert.match(ensure.slice(0, ensure.indexOf('finally')), /return null/,
    'a failed scan answers null, never an empty hit list')
})
