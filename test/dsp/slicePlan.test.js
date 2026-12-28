/**
 * Turning marked ranges into exportable documents.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  sliceName,
  prefixFromFileName,
  resolvePrefix,
  sliceDocuments,
  DEFAULT_PREFIX,
  MAX_SLICES,
  slicePlan, sliceDocumentsFromPlan,
  sanitizeFileName} from '../../src/audio/slicePlan.js'
import { createMarker } from '../../src/audio/markers.js'
import { getTimelineDuration } from '../../src/audio/operations.js'
import { namedSource } from '../helpers/sources.js'
import { segmentBuffer } from '../../src/audio/sources.js'

/** A ten-second document over one buffer. */
function doc(markers, { duration = 10, name = 'chapter-03.wav', ...rest } = {}) {
  const buffer = {
    duration, sampleRate: 48000, numberOfChannels: 1,
    getChannelData: () => new Float32Array(1),
  }
  return {
    markers,
    currentFile: { name, duration, sampleRate: 48000, channels: 1 },
    segments: [{
      id: 's', sourceBufferId: namedSource('b', buffer),
      sourceStart: 0, sourceEnd: duration, outputStart: 0,
    }],
    ...rest,
  }
}

const range = (start, end, name = '') => createMarker(start, { end, name })
const names = d => sliceDocuments(d).map(s => s.name)

// ── Naming ───────────────────────────────────────────────────────────────────

test('a slice is the prefix and a number, plus the range name when it has one', () => {
  assert.equal(sliceName('chapter-03', 0, 3, 1, 'Intro'), 'chapter-03 1 Intro')
  assert.equal(sliceName('chapter-03', 1, 3, 1, ''), 'chapter-03 2')
})

test('the number is padded to the width of the run, so files sort in order', () => {
  assert.equal(sliceName('ch', 0, 12), 'ch 01')
  assert.equal(sliceName('ch', 9, 12), 'ch 10')
  assert.equal(sliceName('ch', 0, 100), 'ch 001')
})

test('Seq. Start moves the first number, and the padding follows it', () => {
  // Cool Edit p. 90: the dialog's "Seq. Start" field.
  assert.equal(sliceName('ch', 0, 3, 7), 'ch 7')
  assert.equal(sliceName('ch', 0, 3, 99), 'ch 099')
  assert.deepEqual(
    [0, 1, 2].map(i => sliceName('ch', i, 3, 9)),
    ['ch 09', 'ch 10', 'ch 11']
  )
})

test('path separators cannot make a directory inside the zip', () => {
  assert.equal(sliceName('book', 0, 1, 1, 'Act 1/Scene 2'), 'book 1 Act 1-Scene 2')
  assert.equal(sliceName('book', 0, 1, 1, 'a\\b'), 'book 1 a-b')
})

test('characters a file system refuses become spaces, not deletions', () => {
  assert.equal(sliceName('bad:name', 0, 1), 'bad name 1')
  assert.equal(sliceName('ch', 0, 1, 1, 'tab\there'), 'ch 1 tab here')
  // Legal characters inside the junk survive — only the illegal ones go.
  assert.equal(sliceName('ch', 0, 1, 1, 'q?"<>|*'), 'ch 1 q')
})

test('an unusable prefix or range name still produces a file name', () => {
  assert.equal(sliceName('', 0, 1), `${DEFAULT_PREFIX} 1`)
  assert.equal(sliceName('...', 0, 1), `${DEFAULT_PREFIX} 1`)
  assert.equal(sliceName('ch', 0, 1, 1, '???'), 'ch 1')
  assert.equal(sliceName('ch', 0, 1, 1, '   '), 'ch 1')
})

test('the default prefix is the file stem', () => {
  assert.equal(prefixFromFileName('chapter-03.wav'), 'chapter-03')
  assert.equal(prefixFromFileName('two.dots.mp3'), 'two.dots')
  assert.equal(prefixFromFileName(''), DEFAULT_PREFIX)
  assert.equal(prefixFromFileName(null), DEFAULT_PREFIX)
})

// ── Which markers become files ───────────────────────────────────────────────

test('⚠ ranges become files and points do not', () => {
  const d = doc([createMarker(2), range(3, 6, 'Take'), createMarker(8)])
  assert.deepEqual(names(d), ['chapter-03 1 Take'])
})

test('a file with only points exports nothing', () => {
  assert.deepEqual(sliceDocuments(doc([createMarker(2), createMarker(5)])), [])
})

test('an unmarked file exports nothing rather than one whole-file slice', () => {
  // The old derived model made the whole file a slice when nothing was
  // marked. Cool Edit needs a range before Batch is even active (p. 90).
  assert.deepEqual(sliceDocuments(doc([])), [])
})

test('ranges that overlap or nest each still get their own file', () => {
  const d = doc([range(0, 6, 'Outer'), range(2, 4, 'Inner'), range(5, 9, 'Overlap')])
  assert.equal(names(d).length, 3)
})

// ── The documents ────────────────────────────────────────────────────────────

test('each slice carries only its own audio, rebased to zero', () => {
  const slices = sliceDocuments(doc([range(1, 4), range(6, 9)]))
  assert.deepEqual(slices.map(s => getTimelineDuration(s.segments)), [3, 3])
  for (const s of slices) assert.equal(s.segments[0].outputStart, 0)
})

test('building slices does not renumber the document they came from', () => {
  const d = doc([range(1, 4), range(6, 9)])
  const before = d.segments.map(s => ({ ...s }))
  sliceDocuments(d)
  assert.deepEqual(d.segments.map(s => ({ ...s })), before)
})

test('a slice is shaped like a document, which is what export consumes', () => {
  const [slice] = sliceDocuments(doc([range(2, 5)]))
  assert.ok(Array.isArray(slice.segments))
  assert.equal(typeof slice.name, 'string')
  assert.equal(slice.currentFile.sampleRate, 48000)
})

test('the source buffer is shared, not copied', () => {
  const d = doc([range(2, 5)])
  const original = segmentBuffer(d.segments[0])
  assert.equal(segmentBuffer(sliceDocuments(d)[0].segments[0]), original)
})

test('an explicit prefix overrides the file stem', () => {
  assert.deepEqual(names(doc([range(1, 4)], { prefix: 'take' })), ['take 1'])
})

test('an unopened document yields no slices', () => {
  assert.deepEqual(sliceDocuments({ segments: [], markers: [], currentFile: null }), [])
})

test('the slice ceiling is well past any real chapter list', () => {
  assert.ok(MAX_SLICES >= 200)
})

// ── The prefix in effect ─────────────────────────────────────────────────────
// The archive and the files inside it are named from the same value, so the
// fallback has to happen once, here — not separately in sliceName (which has
// its own) and in the zip's name (which had none).

test('a typed prefix wins', () => {
  assert.equal(resolvePrefix('Chapter', 'mk-probe'), 'Chapter')
})

test('no override falls back to the file', () => {
  assert.equal(resolvePrefix(null, 'mk-probe'), 'mk-probe')
  assert.equal(resolvePrefix(undefined, 'mk-probe'), 'mk-probe')
})

test('an EMPTY field falls back to the file, it is not a prefix', () => {
  // The bug: `??` keeps '', so the files were named "phrase 01" while their
  // archive was called " ranges.zip" — leading space, naming nothing.
  assert.equal(resolvePrefix('', 'mk-probe'), 'mk-probe')
})

test('a field of spaces is empty too', () => {
  assert.equal(resolvePrefix('   ', 'mk-probe'), 'mk-probe')
})

test('with no file name either, the default stands', () => {
  assert.equal(resolvePrefix('', ''), DEFAULT_PREFIX)
  assert.equal(resolvePrefix(null, null), DEFAULT_PREFIX)
})

test('the resolved prefix is what both names are built from', () => {
  // The whole point: one value, so the zip and its contents agree.
  const p = resolvePrefix('', 'Ch 04')
  assert.equal(sliceName(p, 0, 1), 'Ch 04 1')
  assert.equal(`${p} ranges.zip`, 'Ch 04 ranges.zip')
})

// ── The export plan: the list shown before anything is written ──────────────
// TwistedWave §11.4 — names from the markers, numbered, editable, skippable.

const planFile = { name: 'chapter.wav', sampleRate: 48000 }
const planMarkers = [
  { id: 'a', start: 1, end: 2, name: 'intro' },
  { id: 'b', start: 3, end: 4, name: '' },
  { id: 'c', start: 5, end: 6, name: 'outro' },
]

test('the plan names every range, numbered, and ticks them all', () => {
  const rows = slicePlan({ markers: planMarkers, currentFile: planFile, prefix: 'take' })
  assert.deepEqual(rows.map(r => r.name), ['take 1 intro', 'take 2', 'take 3 outro'])
  assert.ok(rows.every(r => r.include))
  assert.deepEqual(rows.map(r => r.id), ['a', 'b', 'c'], 'carrying the marker id, so an edit survives a re-plan')
})

test('points are not rows — only ranges become files', () => {
  const rows = slicePlan({
    markers: [...planMarkers, { id: 'p', start: 7, end: null, name: 'note' }],
    currentFile: planFile, prefix: 'take',
  })
  assert.equal(rows.length, 3)
})

test('an unticked row is not written', () => {
  const rows = slicePlan({ markers: planMarkers, currentFile: planFile, prefix: 'take' })
  rows[1].include = false
  const docs = sliceDocumentsFromPlan({ segments: planSegments(), currentFile: planFile, rows })
  assert.deepEqual(docs.map(d => d.name), ['take 1 intro', 'take 3 outro'])
})

test('NUMBERS ARE NOT CLOSED UP after an untick', () => {
  // A row's number came from its place in the file. Renumbering would make
  // "take 03" mean different audio depending on what else was exported.
  const rows = slicePlan({ markers: planMarkers, currentFile: planFile, prefix: 'take' })
  rows[0].include = false
  const docs = sliceDocumentsFromPlan({ segments: planSegments(), currentFile: planFile, rows })
  assert.deepEqual(docs.map(d => d.name), ['take 2', 'take 3 outro'])
})

test('an edited name is what gets written, sanitized', () => {
  const rows = slicePlan({ markers: planMarkers, currentFile: planFile, prefix: 'take' })
  rows[0].name = 'Act 1/Scene 2'
  const docs = sliceDocumentsFromPlan({ segments: planSegments(), currentFile: planFile, rows })
  assert.equal(docs[0].name, 'Act 1-Scene 2', 'a slash would make a directory in the zip')
})

test('a name emptied to nothing still produces a file name', () => {
  const rows = slicePlan({ markers: planMarkers, currentFile: planFile, prefix: 'take' })
  rows[0].name = '   '
  const docs = sliceDocumentsFromPlan({ segments: planSegments(), currentFile: planFile, rows })
  assert.ok(docs[0].name.length > 0)
})

test('sliceDocuments still agrees with planning then rendering', () => {
  // The old entry point is now the plan path with nothing edited, so the two
  // cannot drift.
  const segments = planSegments()
  const direct = sliceDocuments({
    segments, markers: planMarkers, currentFile: planFile, prefix: 'take',
  })
  const viaPlan = sliceDocumentsFromPlan({
    segments, currentFile: planFile,
    rows: slicePlan({ markers: planMarkers, currentFile: planFile, prefix: 'take' }),
  })
  assert.deepEqual(direct.map(d => d.name), viaPlan.map(d => d.name))
  assert.equal(direct.length, viaPlan.length)
})

/** One 10 s segment, enough for trimToSelection to cut rows out of. */
function planSegments() {
  const sr = 48000
  const data = new Float32Array(sr * 10)
  const buffer = {
    sampleRate: sr, numberOfChannels: 1, length: data.length,
    duration: 10, getChannelData: () => data,
  }
  return [{
    id: 's', sourceBufferId: namedSource('b', buffer),
    sourceStart: 0, sourceEnd: 10, outputStart: 0,
  }]
}

// ── The archive is named like the files inside it ──────────────────────────
// Found reviewing PR #243: row names went through sanitize and the zip name
// did not, so a prefix carrying a path separator reached the download
// attribute raw and each browser mangled it its own way.

test('sanitizeFileName strips what a file name cannot carry', () => {
  assert.equal(sanitizeFileName('Act 1/Scene 2'), 'Act 1-Scene 2')
  assert.equal(sanitizeFileName('bad:name'), 'bad name')
  assert.equal(sanitizeFileName('  spaced  out  '), 'spaced out')
  assert.equal(sanitizeFileName('..'), '', 'a dots-only name is a directory reference')
  assert.equal(sanitizeFileName(null), '')
})

test('a slice name and the archive name agree on what is legal', () => {
  // Same helper, so they cannot drift: whatever a row is allowed to be
  // called, the zip around it is allowed to be called too.
  const row = sliceName({ prefix: 'Act 1/Scene 2', index: 0, total: 1, seqStart: 1 })
  assert.ok(!row.includes('/'), `slice name kept a separator: ${row}`)
  assert.ok(!sanitizeFileName('Act 1/Scene 2').includes('/'))
})
