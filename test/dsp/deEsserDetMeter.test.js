import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createDetMeter, detReading,
  DET_METER_FLOOR_DB, DET_METER_PEAK_HOLD_S, DET_METER_STALE_MS,
} from '../../src/audio/deEsserDetMeter.js'

test('a reading is the level re the threshold AUTO would use at that post', () => {
  // The kernel used thr = AUTO threshold − Sensitivity, so lvl − thr − sens is
  // the level re the AUTO threshold, and it is over the handle (−sens) exactly
  // when lvl > thr.
  assert.equal(detReading({ lvl: 5, thr: -3, sib: true }, 3), 5)
  for (const [lvl, thr, sens] of [[2, 0, 0], [-1, -4, 4], [-5, -2, -2], [0.5, 1, 0]]) {
    const r = detReading({ lvl, thr, sib: true }, sens)
    assert.equal(r > -sens, lvl > thr)
  }
  assert.equal(detReading({ lvl: -300, thr: 0, sib: false }, 0), null)
  assert.equal(detReading({ lvl: 3, thr: NaN, sib: true }, 0), null)
  assert.equal(detReading(null, 0), null)
})

test('a new post sets the bar; a repeated read does not', () => {
  const m = createDetMeter()
  const d = { lvl: 4, thr: 0, sib: true }
  m.step(d, 0, 16, false)
  assert.equal(m.level, 4)
  assert.equal(m.sib, true)
  assert.equal(m.peak, 4)
  m.step({ lvl: -6, thr: 0, sib: false }, 0, 16, false)
  assert.equal(m.level, -6)
  assert.equal(m.sib, false)
  assert.equal(m.peak, 4, 'a non-S never becomes LAST S')
})

test('the bar falls once posts stop, and LAST S holds then falls', () => {
  const m = createDetMeter()
  const d = { lvl: 2, thr: 0, sib: true }
  m.step(d, 0, 16, false)
  for (let t = 0; t < DET_METER_STALE_MS - 20; t += 16) m.step(d, 0, 16, false)
  assert.equal(m.level, 2, 'held while posts are fresh')
  for (let t = 0; t < 2000; t += 16) m.step(d, 0, 16, false)
  assert.equal(m.level, -Infinity)
  assert.ok(m.peak == null || m.peak < 2, 'LAST S falls after its hold')
  assert.ok(DET_METER_PEAK_HOLD_S < 2)
})

test('a stopped transport freezes the meter', () => {
  const m = createDetMeter()
  m.step({ lvl: 6, thr: 0, sib: true }, 0, 16, false)
  for (let t = 0; t < 5000; t += 16) m.step(null, 0, 16, true)
  assert.equal(m.level, 6)
  assert.equal(m.peak, 6)
})

test('an S far under the line is not held as LAST S; clear empties it', () => {
  const m = createDetMeter()
  m.step({ lvl: -20, thr: 0, sib: true }, 0, 16, false)
  assert.equal(m.peak, null)
  assert.ok(m.level > DET_METER_FLOOR_DB)
  m.clear()
  assert.equal(m.level, -Infinity)
  assert.equal(m.peak, null)
})
