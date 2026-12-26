/**
 * The Beat Slicer's tempo readout (src/audio/tempoEstimate.js).
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { estimateTempo } from '../../src/audio/tempoEstimate.js'

const grid = (step, n, from = 0) => Array.from({ length: n }, (_, i) => from + i * step)

test('hits on an even grid read as its tempo', () => {
  assert.equal(estimateTempo(grid(0.5, 16)), 120)
  assert.equal(estimateTempo(grid(60 / 95, 12, 0.3)), 95)
})

test('a finer grid folds to the same tempo, not double it', () => {
  // Eighth notes at 120 BPM are 0.25 s apart.
  assert.equal(estimateTempo(grid(0.25, 32)), 120)
})

test('missing hits and detector jitter do not move it', () => {
  // Kick on the beat, hat on some off-beats, each hit a few ms out.
  const hits = []
  for (let i = 0; i < 16; i++) {
    hits.push(i * 0.5 + (i % 3) * 0.003)
    if (i % 2) hits.push(i * 0.5 + 0.25 - 0.004)
  }
  assert.equal(estimateTempo(hits), 120)
})

test('speech-like gaps with no common step answer null, not a number', () => {
  assert.equal(estimateTempo([0.3, 1.21, 1.8, 2.93, 3.2, 4.47, 4.9, 6.13, 7.02]), null)
})

test('too few hits say nothing', () => {
  assert.equal(estimateTempo([]), null)
  assert.equal(estimateTempo([0, 0.5, 1, 1.5]), null)
  assert.equal(estimateTempo(null), null)
})
