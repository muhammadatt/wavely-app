/**
 * Session autosave's snapshot rules (src/audio/sessionSnapshot.js) and the
 * editor's restoreDocument. The OPFS store and the recovery flow run in a real
 * browser only; see scripts/autosave-check.mjs.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  MANIFEST_VERSION, buildManifest, bufferIdsOf, hasUnsavedEdits, isRestorableManifest,
  orphanedBufferIds, restoreSegments, snapshotDocument,
  holdsUnwritableWork,
  worthKeeping} from '../../src/audio/sessionSnapshot.js'
import { useEditorState } from '../../src/composables/useEditorState.js'
import { namedSource } from '../helpers/sources.js'

const buf = (duration = 4) => ({ duration, sampleRate: 1000, numberOfChannels: 1, length: duration * 1000 })

function doc({ revision = 2, savedRevision = 1, segments } = {}) {
  return {
    id: 'd1', name: 'Ch 04.wav', revision, savedRevision,
    currentFile: { sourceFormat: { container: 'wav' } },
    selection: { start: 1, end: 2 }, playhead: 1.5,
    selectedPreset: 'acx_audiobook', selectedOutputProfile: 'acx',
    segments: segments ?? [
      { id: 's1', sourceBufferId: namedSource('A', buf()), sourceStart: 0, sourceEnd: 2, outputStart: 0 },
      { id: 's2', sourceBufferId: null, duration: 0.5, outputStart: 2 },
      { id: 's3', sourceBufferId: namedSource('B', buf()), sourceStart: 1, sourceEnd: 3, outputStart: 2.5 },
    ],
  }
}

test('a snapshot keeps the timeline by buffer id, without the audio', () => {
  const s = snapshotDocument(doc())
  assert.deepEqual(s.segments[0], { id: 's1', sourceBufferId: 'A', sourceStart: 0, sourceEnd: 2, outputStart: 0 })
  assert.deepEqual(s.segments[1], { id: 's2', silence: true, duration: 0.5, outputStart: 2 })
  assert.equal(JSON.stringify(s).includes('sourceBuffer"'), false, 'no AudioBuffer in the JSON')
  assert.deepEqual(s.selection, { start: 1, end: 2 })
  assert.equal(s.selectedPreset, 'acx_audiobook')
})

test('only files with unsaved edits go into the manifest', () => {
  const saved = { ...doc({ revision: 3, savedRevision: 3 }), id: 'd2' }
  assert.equal(hasUnsavedEdits(saved), false)
  const m = buildManifest({ sessionId: 'x', documents: [doc(), saved], describe: id => ({ kind: 'pcm', id }), now: 5 })
  assert.equal(m.version, MANIFEST_VERSION)
  assert.deepEqual(m.docs.map(d => d.id), ['d1'])
  assert.deepEqual(Object.keys(m.buffers).sort(), ['A', 'B'])
  assert.equal(m.savedAt, 5)
})

test('a manifest naming a buffer it does not describe is not restorable', () => {
  const m = buildManifest({ sessionId: 'x', documents: [doc()], describe: id => ({ kind: 'pcm', id }) })
  assert.equal(isRestorableManifest(m), true)
  delete m.buffers.B
  assert.equal(isRestorableManifest(m), false)
  assert.equal(isRestorableManifest({ ...m, version: 999 }), false)
  assert.equal(isRestorableManifest(null), false)
})

test('restoring puts the buffers back and clamps an edge a re-decode shortened', () => {
  const s = snapshotDocument(doc())
  const A = buf(4)
  const B = buf(2.999)
  const segs = restoreSegments(s, new Map([['A', A], ['B', B]]))
  assert.equal(segs[0].sourceBufferId, 'A')
  assert.equal('sourceBuffer' in segs[0], false)
  assert.equal(segs[1].sourceBufferId, null)
  assert.equal(segs[1].duration, 0.5)
  assert.equal(segs[2].sourceEnd, 2.999)
  assert.throws(() => restoreSegments(s, new Map([['A', A]])), /missing buffer B/)
})

test('a stored buffer is an orphan only when no manifest names it', () => {
  const m1 = { buffers: { A: {} } }
  const m2 = { buffers: { B: {} } }
  assert.deepEqual(orphanedBufferIds(['A', 'B', 'C'], [m1, m2, null]), ['C'])
})

test('bufferIdsOf skips silence', () => {
  assert.deepEqual([...bufferIdsOf([snapshotDocument(doc())])].sort(), ['A', 'B'])
})

// ── The editor ───────────────────────────────────────────────────────────────

test('restoreDocument opens the stored timeline as an unsaved file', () => {
  const editor = useEditorState()
  const snapshot = snapshotDocument(doc())
  const A = buf(4)
  const B = buf(4)
  const file = new File([new Uint8Array(4)], 'Ch 04.wav')
  const id = editor.restoreDocument(snapshot, new Map([['A', A], ['B', B]]), {
    sourceFiles: new Map([['A', file]]), activate: true,
  })
  const restored = editor.getDocument(id)
  assert.equal(restored.name, 'Ch 04.wav')
  assert.equal(editor.documentHasUnsavedWork(id), true, 'edits not on disk read as unsaved')
  assert.equal(editor.totalDuration.value, 4.5)
  assert.deepEqual(restored.selection, { start: 1, end: 2 })
  assert.equal(editor.canUndo.value, false, 'a fresh history')
  assert.equal(editor.bufferPool.get('A'), A)
  assert.equal(editor.getBufferSourceFile('A'), file, 'the stored bytes stand in for the original file')
  assert.equal(editor.getBufferSourceFile('B'), null)
  editor.closeDocument(id)
  assert.equal(editor.bufferPool.has('A'), false)
  assert.equal(editor.getBufferSourceFile('A'), null)
})

test('import passes the file so autosave can keep its bytes', () => {
  const src = readFileSync(new URL('../../src/composables/useFileImport.js', import.meta.url), 'utf8')
  assert.match(src, /sourceFile: file,/)
})

// ── Markers survive a restore ────────────────────────────────────────────────
// Adding a marker bumps the document's revision, so marker work ALONE makes a
// file read as unsaved and autosave keeps it. Before this, the snapshot left
// `markers` out and restoreDocument never set it, so the file came back with
// its timeline intact and every marker silently gone — autosave keeping a file
// because of work it then dropped.

test('a snapshot carries markers, points and ranges alike', () => {
  const d = doc()
  d.markers = [
    { id: 'm1', start: 0.5, end: null, name: 'cue' },
    { id: 'm2', start: 1, end: 3, name: 'Take One' },
  ]
  assert.deepEqual(snapshotDocument(d).markers, [
    { id: 'm1', start: 0.5, end: null, name: 'cue' },
    { id: 'm2', start: 1, end: 3, name: 'Take One' },
  ])
})

test('a document with no markers snapshots an empty list, never undefined', () => {
  assert.deepEqual(snapshotDocument(doc()).markers, [])
})

test('restoreDocument brings the markers back', () => {
  const editor = useEditorState()
  const A = buf()
  const snap = snapshotDocument(Object.assign(doc(), {
    markers: [
      { id: 'm1', start: 0.5, end: null, name: 'cue' },
      { id: 'm2', start: 1, end: 3, name: 'Take One' },
    ],
  }))
  const id = editor.restoreDocument(snap, new Map([['A', A], ['B', buf()]]), { activate: true })
  const back = editor.getDocument(id).markers
  assert.equal(back.length, 2)
  assert.deepEqual(back.map(m => m.name), ['cue', 'Take One'])
  assert.equal(back[1].end, 3, 'a range keeps its end')
  editor.closeDocument(id)
})

test('a marker past the restored end is clamped away, as an imported label is', () => {
  const editor = useEditorState()
  // The timeline is 4.5 s; a marker at 9 belongs to a longer recording.
  const snap = snapshotDocument(Object.assign(doc(), {
    markers: [{ id: 'm1', start: 9, end: null, name: 'gone' }],
  }))
  const id = editor.restoreDocument(snap, new Map([['A', buf()], ['B', buf()]]), { activate: true })
  assert.deepEqual(editor.getDocument(id).markers, [])
  editor.closeDocument(id)
})

test('an older manifest with no markers restores as an empty list', () => {
  const editor = useEditorState()
  const snap = snapshotDocument(doc())
  delete snap.markers
  const id = editor.restoreDocument(snap, new Map([['A', buf()], ['B', buf()]]), { activate: true })
  assert.deepEqual(editor.getDocument(id).markers, [])
  editor.closeDocument(id)
})

// ── Saving audio must not discard marker recovery ───────────────────────────
// Found by Copilot's review of PR #243, and it is a silent data loss: markers
// bump the revision, which is what made autosave keep the file; saving clears
// that signal while writeTo() has written audio only. Add a marker, save,
// reload — the markers were gone, with no unsaved-work warning.

test('a SAVED document holding markers is still worth keeping', () => {
  const saved = { revision: 7, savedRevision: 7, markers: [{ id: 'a', start: 1, end: null, name: '' }] }
  assert.equal(hasUnsavedEdits(saved), false, 'it really is clean')
  assert.equal(holdsUnwritableWork(saved), true)
  assert.equal(worthKeeping(saved), true, 'autosave must not drop it')
})

test('a saved document with no markers is not kept', () => {
  const saved = { revision: 7, savedRevision: 7, markers: [] }
  assert.equal(worthKeeping(saved), false)
  assert.equal(worthKeeping({ revision: 7, savedRevision: 7 }), false, 'markers absent entirely')
})

test('unsaved edits still decide on their own', () => {
  assert.equal(worthKeeping({ revision: 8, savedRevision: 7, markers: [] }), true)
})

test('DIRTINESS IS NOT WIDENED, or a saved file reads as unsaved forever', () => {
  // hasUnsavedEdits drives the tab dot, the close prompt and beforeunload. No
  // save path can ever write markers, so folding them in would mark every
  // saved file with a marker as permanently unsaved.
  const saved = { revision: 7, savedRevision: 7, markers: [{ id: 'a', start: 1, end: null, name: '' }] }
  assert.equal(hasUnsavedEdits(saved), false)
})

test('a slice keeps its kind through a snapshot, so a re-slice after restore still replaces', () => {
  const d = doc()
  d.markers = [{ id: 's', start: 0, end: 1, name: '', kind: 'slice' }, { id: 'p', start: 2, end: null, name: '' }]
  const out = snapshotDocument(d).markers
  assert.equal(out[0].kind, 'slice')
  assert.equal('kind' in out[1], false)
})
