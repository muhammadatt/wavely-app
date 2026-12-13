import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDetectorRing, thresholdNow, DETECTOR_SILENT_DB } from '../../src/audio/deEsserDetectorView.js'
import { createScopeRing } from '../../src/audio/deEsserScope.js'

test('one column per NEW detector post, never per read', () => {
  const ring = createDetectorRing(8)
  const d = { lvl: 3, thr: 0, sib: true }
  assert.equal(ring.push(d, 0, 0, null), true)
  assert.equal(ring.push(d, 0.1, 0, null), false)
  assert.equal(ring.push(null, 0.2, 0, null), false)
  assert.equal(ring.push({ lvl: 1, thr: 0, sib: false }, 0.3, 0, null), true)
  const v = ring.view()
  assert.equal(v.filled, 2)
  assert.deepEqual([v.lvl[0], v.sib[0], v.lvl[1], v.sib[1]], [3, 1, 1, 0])
})

test('a silent post carries no threshold (the view carries the line across it)', () => {
  const ring = createDetectorRing(4)
  ring.push({ lvl: -300, thr: 40, sib: true }, 0, 0, null)
  const v = ring.view()
  assert.equal(v.lvl[0], DETECTOR_SILENT_DB)
  assert.ok(Number.isNaN(v.thr[0]))
})

test('the line follows the Sensitivity now, over columns already recorded', () => {
  assert.equal(thresholdNow(-2, 0, 0), -2)
  // Recorded at Sensitivity 0, now 6 dB more sensitive: the line sits 6 dB lower.
  assert.equal(thresholdNow(-2, 0, 6), -8)
  // A column recorded at 6 already includes it.
  assert.equal(thresholdNow(-8, 6, 6), -8)
})

test('each column takes the deepest cut and the guard from the scope points since the last', () => {
  const scope = createScopeRing(44100, 1)
  const ring = createDetectorRing(8)
  // in 0.5, out 0.25 (6 dB cut), guard held on the second point.
  scope.push(new Float32Array([0.5, 0.5, 0, 0, 0.5, 0.25, 1, 0]))
  ring.push({ lvl: 10, thr: 0, sib: true }, 0, 0, scope.view())
  let v = ring.view()
  assert.ok(Math.abs(v.cut[0] - 6.02) < 0.05)
  assert.equal(v.guard[0], 1)
  // Nothing cut since: the shading falls, and the guard is not repeated.
  scope.push(new Float32Array([0.5, 0.5, 0, 0]))
  ring.push({ lvl: 0, thr: 0, sib: false }, 0.03, 0, scope.view())
  v = ring.view()
  assert.ok(v.cut[1] > 0 && v.cut[1] < v.cut[0])
  assert.equal(v.guard[1], 0)
})

test('clear starts the picture over', () => {
  const ring = createDetectorRing(4)
  ring.push({ lvl: 1, thr: 0, sib: true }, 0, 0, null)
  ring.clear()
  assert.equal(ring.view().filled, 0)
})
