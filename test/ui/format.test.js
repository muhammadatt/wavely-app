/**
 * Time formatting (src/utils/format.js).
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatDuration, formatSpan } from '../../src/utils/format.js'

// ── formatDuration ───────────────────────────────────────────────────────────

test('formatDuration ROUNDS, because decoding leaves a file a hair short', () => {
  // ⚠ Measured in Chrome: a 10.000 s file at 48 kHz, decoded into a 44.1 kHz
  // context, came back just under 10 and the header read "0:09" while the
  // timeline measured exactly 0:10.00. Flooring makes every such file a
  // second shorter than it is.
  assert.equal(formatDuration(9.9999), '0:10')
  assert.equal(formatDuration(10), '0:10')
  assert.equal(formatDuration(3.9999), '0:04')
})

test('and it still reads as a length at every size', () => {
  assert.equal(formatDuration(0), '0:00')
  assert.equal(formatDuration(59), '0:59')
  assert.equal(formatDuration(59.6), '1:00')
  assert.equal(formatDuration(75), '1:15')
  assert.equal(formatDuration(3600), '60:00')
})

test('nothing, a negative or a NaN reads as zero rather than NaN:aN', () => {
  assert.equal(formatDuration(undefined), '0:00')
  assert.equal(formatDuration(NaN), '0:00')
  assert.equal(formatDuration(-5), '0:00')
})

// ── formatSpan ───────────────────────────────────────────────────────────────

test('formatSpan gives a short range a length you can read', () => {
  // ⚠ The reason it exists: formatDuration is whole seconds, so a sliced
  // drum loop listed eight ranges all reading "0:00".
  assert.equal(formatSpan(0.496), '496 ms')
  assert.equal(formatSpan(0.0125), '13 ms')
  assert.equal(formatSpan(1.5), '1.50 s')
  assert.equal(formatSpan(59.2), '59.20 s')
  assert.equal(formatSpan(75), '1:15')
  assert.equal(formatSpan(0), '0 ms')
})
