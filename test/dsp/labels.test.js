/**
 * Audacity label files in and out.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatAudacityLabels,
  parseAudacityLabels,
  toLabelFileName,
} from '../../src/audio/labels.js'
import { createMarker, isRange } from '../../src/audio/markers.js'

const rows = text => text.trimEnd().split('\n').map(l => l.split('\t'))
const starts = ms => ms.map(m => m.start)
const names = ms => ms.map(m => m.name)

// ── Export ───────────────────────────────────────────────────────────────────

test('a point writes the same time twice, a range writes its two', () => {
  const out = rows(formatAudacityLabels([
    createMarker(2, { name: 'Here' }),
    createMarker(5, { end: 9, name: 'Take 1' }),
  ]))
  assert.deepEqual(out, [
    ['2.000000', '2.000000', 'Here'],
    ['5.000000', '9.000000', 'Take 1'],
  ])
})

test('every row is exactly three tab-separated fields', () => {
  // ⚠ Split the raw text, do NOT trimEnd it first: an unnamed marker's row
  // ends in a tab, and trimming the whole file eats that tab off the last
  // row and makes a correct file look like a two-field one.
  const text = formatAudacityLabels([createMarker(2, { end: 4, name: 'x' }), createMarker(6)])
  for (const line of text.split('\n').filter(Boolean)) {
    assert.equal(line.split('\t').length, 3, `bad row: ${JSON.stringify(line)}`)
  }
})

test('a two-field row still imports, name empty', () => {
  // Some writers omit the trailing tab on an unnamed label.
  const { markers, skipped } = parseAudacityLabels('1\t2\n')
  assert.equal(skipped, 0)
  assert.equal(markers[0].name, '')
})

test('tabs and newlines in a name cannot break the row apart', () => {
  const text = formatAudacityLabels([createMarker(2, { name: 'Ch\t3\nsecond half' })])
  assert.equal(text.trimEnd().split('\t').length, 3)
  assert.ok(text.includes('Ch 3 second half'))
})

test('nothing to export is an empty file, not a lone newline', () => {
  assert.equal(formatAudacityLabels([]), '')
  assert.deepEqual(parseAudacityLabels(''), { markers: [], skipped: 0 })
})

// ── Import ───────────────────────────────────────────────────────────────────

test('a row with an end is a range; one without is a point', () => {
  const { markers } = parseAudacityLabels('5\t9\tTake 1\n2\t2\tHere\n')
  assert.deepEqual(starts(markers), [2, 5])
  assert.deepEqual(markers.map(isRange), [false, true])
})

test('⚠ a contiguous file keeps every name — the bug the old model had', () => {
  // Points-only import collapsed each region's end onto the next region's
  // start and kept the unnamed end, so all three names were lost.
  const { markers, skipped } = parseAudacityLabels(
    '0.000000\t3.000000\tOne\n3.000000\t7.000000\tTwo\n7.000000\t10.000000\tThree\n'
  )
  assert.equal(skipped, 0)
  assert.deepEqual(names(markers), ['One', 'Two', 'Three'])
  assert.deepEqual(markers.map(m => [m.start, m.end]), [[0, 3], [3, 7], [7, 10]])
})

test('sparse regions stay separate rather than being joined up', () => {
  const { markers } = parseAudacityLabels('1\t2\tA\n5\t6\tB\n')
  assert.deepEqual(markers.map(m => [m.start, m.end]), [[1, 2], [5, 6]])
})

test('blank lines are ignored, not counted as skipped', () => {
  const { markers, skipped } = parseAudacityLabels('\n\n1\t2\tA\n\n   \n')
  assert.equal(skipped, 0)
  assert.equal(markers.length, 1)
})

test('a bad row is skipped and counted, and the good rows still load', () => {
  const { markers, skipped } = parseAudacityLabels(
    '1\t2\tA\nnonsense\n\u00a0\tx\tB\n-4\t-3\tC\n5\t6\tD\n'
  )
  assert.equal(skipped, 3, 'one unsplittable, one non-numeric, one negative')
  assert.deepEqual(starts(markers), [1, 5])
})

test('a name containing a tab is rejoined rather than dropped', () => {
  const { markers } = parseAudacityLabels('1\t2\tChapter\tThree\n')
  assert.equal(markers[0].name, 'Chapter Three')
})

test('rows out of order come back sorted', () => {
  const { markers } = parseAudacityLabels('8\t9\tLate\n1\t2\tEarly\n')
  assert.deepEqual(names(markers), ['Early', 'Late'])
})

// ── Round trip ───────────────────────────────────────────────────────────────

test('export then import gives back exactly what went in', () => {
  const before = [
    createMarker(1, { name: 'A point' }),
    createMarker(3, { end: 7.25, name: 'A range' }),
    createMarker(9, { end: 10 }),
  ]
  const { markers: after } = parseAudacityLabels(formatAudacityLabels(before))

  assert.deepEqual(
    after.map(m => [m.start, m.end, m.name]),
    before.map(m => [m.start, m.end, m.name]),
    'point/range shape, times and names all survive'
  )
})

test('a second round trip changes nothing further', () => {
  const once = formatAudacityLabels([
    createMarker(3, { end: 7, name: 'Two' }),
    createMarker(9, { name: 'Three' }),
  ])
  assert.equal(formatAudacityLabels(parseAudacityLabels(once).markers), once)
})

// ── Naming ───────────────────────────────────────────────────────────────────

test('the label file is named after the audio file', () => {
  assert.equal(toLabelFileName('chapter-03.wav'), 'chapter-03.labels.txt')
  assert.equal(toLabelFileName('no-extension'), 'no-extension.labels.txt')
  assert.equal(toLabelFileName('two.dots.mp3'), 'two.dots.labels.txt')
  assert.equal(toLabelFileName(''), 'untitled.labels.txt')
  assert.equal(toLabelFileName(null), 'untitled.labels.txt')
})
