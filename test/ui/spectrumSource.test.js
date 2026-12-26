/** The Spectrum Analyzer's line saying what its SELECTION picture is of. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { sourceStatus, duration } from '../../src/audio/spectrumSource.js'

test('spectrum source status', () => {
  assert.equal(sourceStatus({ measuring: true, hasSpectrum: false, region: null }), 'Measuring…')
  assert.equal(sourceStatus({ measuring: false, hasSpectrum: false, region: null }), 'Open a file to measure')
  assert.equal(
    sourceStatus({ measuring: false, hasSpectrum: true, region: { start: 0, end: 60, whole: true } }),
    'Average of the whole file (1 min 00 s)')
  // While a new reading is on its way the picture is still the old region's.
  assert.equal(
    sourceStatus({ measuring: true, hasSpectrum: true, region: { start: 1.5, end: 62.25, whole: false } }),
    'Average of 0:01.500 to 1:02.250 (1 min 01 s) · measuring…')
})

test('lengths read short at every size', () => {
  assert.equal(duration(0.853), '0.85 s')
  assert.equal(duration(12.44), '12.4 s')
  assert.equal(duration(59.96), '1 min 00 s')
  assert.equal(duration(185), '3 min 05 s')
  assert.equal(duration(3725), '1 h 02 min')
})
