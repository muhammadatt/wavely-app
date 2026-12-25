/**
 * Vertical zoom: how much taller than true scale the waveform is drawn.
 *
 * A DISPLAY setting only. 1 is true scale (full scale touches the lane's
 * edge); at 4 the lane's edge is −12 dBFS and anything louder is cut off at
 * it. Nothing below 1: a lane is never drawn shorter than the audio it holds.
 */
export const VERTICAL_ZOOM_MIN = 1
// −60 dBFS at the lane's edge: enough to look at a room's noise floor.
export const VERTICAL_ZOOM_MAX = 1000
// One button press or key, in dB (×1.26: three presses double the height).
// It was 6 dB, which the owner found too big a jump (December 2026).
export const VERTICAL_ZOOM_STEP_DB = 2
// The wheel is continuous, so it steps finer.
export const VERTICAL_ZOOM_WHEEL_STEP_DB = 1

export function clampVerticalZoom(zoom) {
  if (!Number.isFinite(zoom)) return VERTICAL_ZOOM_MIN
  const z = Math.max(VERTICAL_ZOOM_MIN, Math.min(VERTICAL_ZOOM_MAX, zoom))
  // Wheel steps never land back on exactly 1; close enough is true scale.
  return z < VERTICAL_ZOOM_MIN * 1.01 ? VERTICAL_ZOOM_MIN : z
}

/**
 * One step up or down, landing on a whole dB so the label reads cleanly and
 * steps up and back return to true scale exactly.
 */
export function stepVerticalZoom(zoom, direction, stepDb = VERTICAL_ZOOM_STEP_DB) {
  const db = 20 * Math.log10(clampVerticalZoom(zoom))
  const next = Math.round(db + (direction > 0 ? stepDb : -stepDb))
  return clampVerticalZoom(10 ** (next / 20))
}

export const isVerticallyZoomed = zoom => zoom > VERTICAL_ZOOM_MIN

/** The level, in dBFS, that reaches the lane's edge at this zoom. */
export const edgeLevelDb = zoom => -20 * Math.log10(clampVerticalZoom(zoom))

/** "×4 · −12 dB": the zoom and the level at the lane's edge. */
export function verticalZoomLabel(zoom) {
  const z = clampVerticalZoom(zoom)
  const times = z >= 10 ? Math.round(z) : Math.round(z * 10) / 10
  const db = Math.round(-edgeLevelDb(z))
  return `×${times} · ${db > 0 ? '−' : ''}${db} dB`
}
