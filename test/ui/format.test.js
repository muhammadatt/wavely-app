/**
 * Time formatting (src/utils/format.js).
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatDuration, formatSpan } from '../../src/utils/format.js'

// ── formatSpan ───────────────────────────────────────────────────────────────

test('formatSpan gives a short range a length you can read', () => {
  // ⚠ The reason it exists: formatDuration floors to whole seconds, so a
  // sliced drum loop listed eight ranges all reading "0:00".
  assert.equal(formatSpan(0.496), '496 ms')
  assert.equal(formatSpan(0.0125), '13 ms')
  assert.equal(formatSpan(1.5), '1.50 s')
  assert.equal(formatSpan(59.2), '59.20 s')
  assert.equal(formatSpan(75), '1:15')
  assert.equal(formatSpan(0), '0 ms')
})
