import test from 'node:test'
import assert from 'node:assert/strict'
import {
  VERTICAL_ZOOM_MIN, VERTICAL_ZOOM_MAX, VERTICAL_ZOOM_WHEEL_STEP_DB,
  clampVerticalZoom, stepVerticalZoom, isVerticallyZoomed, edgeLevelDb, verticalZoomLabel,
} from '../../src/audio/verticalZoom.js'

test('vertical zoom stays between true scale and the ceiling', () => {
  assert.equal(clampVerticalZoom(0.2), VERTICAL_ZOOM_MIN)
  assert.equal(clampVerticalZoom(1e9), VERTICAL_ZOOM_MAX)
  assert.equal(clampVerticalZoom(NaN), VERTICAL_ZOOM_MIN)
  assert.equal(stepVerticalZoom(VERTICAL_ZOOM_MIN, -1), VERTICAL_ZOOM_MIN)
  assert.equal(stepVerticalZoom(VERTICAL_ZOOM_MAX, 1), VERTICAL_ZOOM_MAX)
})

test('a step is 2 dB and steps back to true scale exactly', () => {
  let z = VERTICAL_ZOOM_MIN
  for (let i = 0; i < 3; i++) z = stepVerticalZoom(z, 1)
  assert.ok(Math.abs(edgeLevelDb(z) + 6) < 1e-9)
  assert.equal(verticalZoomLabel(z), '×2 · −6 dB')
  for (let i = 0; i < 3; i++) z = stepVerticalZoom(z, -1)
  assert.equal(z, VERTICAL_ZOOM_MIN)
  assert.equal(isVerticallyZoomed(z), false)
})

test('wheel steps up and back land on true scale, not just near it', () => {
  let z = VERTICAL_ZOOM_MIN
  for (let i = 0; i < 7; i++) z = stepVerticalZoom(z, 1, VERTICAL_ZOOM_WHEEL_STEP_DB)
  assert.ok(isVerticallyZoomed(z))
  for (let i = 0; i < 7; i++) z = stepVerticalZoom(z, -1, VERTICAL_ZOOM_WHEEL_STEP_DB)
  assert.equal(z, VERTICAL_ZOOM_MIN)
})

test('the label gives the zoom and the level at the edge', () => {
  assert.equal(verticalZoomLabel(1), '×1 · 0 dB')
  assert.equal(verticalZoomLabel(4), '×4 · −12 dB')
  assert.equal(verticalZoomLabel(1.25), '×1.3 · −2 dB')
  assert.equal(verticalZoomLabel(1000), '×1000 · −60 dB')
})
