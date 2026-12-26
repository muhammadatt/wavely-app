import { isRange, markerEnd } from './markers.js'

/**
 * Hit-testing marker handles in the waveform's ruler gutter.
 *
 * ── THE GUTTER IS THE MARKER LANE, THE BODY IS THE SELECTION LANE ──────────
 * A marker draws a hairline down the full height, but only its flag — the
 * part inside RULER_GUTTER_HEIGHT — is grabbable. That split is what lets
 * markers exist without touching the selection gesture: in the body every
 * pointer event behaves exactly as it did before, and a marker can never
 * swallow a click meant to start a selection or grab a selection edge.
 *
 * Making the whole hairline grabbable instead would put a dead zone through
 * the waveform at every marker — in exactly the place a user most wants to
 * select from, the boundary they just marked.
 *
 * ⚠ A RANGE HAS TWO HANDLES, which is the difference from the points-only
 * version of this file: a hit answers WHICH EDGE, because dragging a range's
 * end must not move its start.
 *
 * Geometry lives here rather than in the component so it can be tested
 * without a canvas, the same reason selectionDrag.js exists.
 */

/**
 * How close the pointer must be to a handle, in pixels either side.
 *
 * Wider than a selection edge's radius because handles are grabbed from an
 * 18 px strip rather than the full canvas height — the target is short, so it
 * has to be correspondingly forgiving horizontally.
 */
export const MARKER_GRAB_PX = 7

/**
 * Which marker handle, if any, sits under `xPx`.
 *
 * Nearest wins, so two handles closer together than the grab radius are each
 * still reachable by aiming at one of them.
 *
 * @returns {{ id: string, edge: 'start'|'end' }|null}
 */
export function hitMarker({
  markers,
  xPx,
  scrollLeft,
  pixelsPerSecond,
  grabPx = MARKER_GRAB_PX,
}) {
  if (!markers?.length || !(pixelsPerSecond > 0)) return null

  let best = null
  let bestDist = Infinity

  for (const m of markers) {
    // A point has one handle; a range has one at each end. The end is tested
    // first so that a zero-width range — which normalizeMarkers should have
    // dropped, but a drag can momentarily produce — still answers 'end',
    // the edge the pointer is holding.
    const edges = isRange(m)
      ? [['end', markerEnd(m)], ['start', m.start]]
      : [['start', m.start]]

    for (const [edge, t] of edges) {
      const d = Math.abs(xPx - (t - scrollLeft) * pixelsPerSecond)
      if (d <= grabPx && d < bestDist) {
        bestDist = d
        best = { id: m.id, edge }
      }
    }
  }

  return best
}

/**
 * A finger's reach, either side of a handle and down from the top of the
 * canvas. The mouse's 7 px by 18 px target cannot be hit by touch at all, so
 * a finger gets a 22 px radius and a lane 40 px deep — still well clear of
 * where a selection drag starts on a waveform of any usable height.
 */
export const TOUCH_MARKER_GRAB_PX = 22
export const TOUCH_MARKER_LANE_PX = 40

/**
 * The range whose SPAN, rather than one of its handles, is under `xPx` — the
 * grab for moving a range bodily, length kept. Call it only after `hitMarker`
 * has answered null: a handle always wins.
 *
 * The smallest range under the pointer wins, as `rangeAtTime` picks for a
 * double click, so a slice inside a bar moves the slice.
 *
 * @returns {{ id: string, edge: 'body' }|null}
 */
export function hitMarkerBody({ markers, xPx, scrollLeft, pixelsPerSecond }) {
  if (!markers?.length || !(pixelsPerSecond > 0)) return null
  const t = scrollLeft + xPx / pixelsPerSecond
  let best = null
  for (const m of markers) {
    if (!isRange(m) || t < m.start || t > m.end) continue
    if (best === null || m.end - m.start < best.end - best.start) best = m
  }
  return best ? { id: best.id, edge: 'body' } : null
}

/** How far a body drag must travel before it moves anything, in pixels. */
export const BODY_DRAG_THRESHOLD_PX = 4

/**
 * Whether a pointer at `yPx` is in the marker lane.
 *
 * Takes the gutter height rather than importing RULER_GUTTER_HEIGHT so this
 * module stays free of the renderer — the component passes the same constant
 * it already passes to `renderWaveform`.
 */
export function inMarkerLane(yPx, gutterHeight) {
  return yPx >= 0 && yPx <= gutterHeight
}

/**
 * How far clear of the lane a drag must end to count as throwing the marker
 * away, in pixels.
 *
 * ⚠ GENEROUS ON PURPOSE. The lane is 18 px tall and a drag along it wanders;
 * a small threshold would turn an ordinary nudge into a deletion. 48 px is a
 * deliberate movement and still an easy one.
 */
export const DROP_OUT_PX = 48

/**
 * Whether a drag ending at `yPx` should REMOVE the marker rather than move it
 * — TwistedWave's "Remove a marker by drag and dropping it out of the ruler"
 * (manual §11.1).
 *
 * Either direction counts: down into the waveform, where the room is, or up
 * off the top of the canvas.
 */
export function isDropOut(yPx, gutterHeight) {
  return yPx > gutterHeight + DROP_OUT_PX || yPx < -DROP_OUT_PX
}
