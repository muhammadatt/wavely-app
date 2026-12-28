/**
 * Where a selection edge lands while it is dragged with snapping on.
 *
 * Ruler marks and the playhead are magnets: they take an edge that comes
 * within SNAP_PX of them on screen, the nearer one winning. Anywhere else, and
 * with it switched on, the edge goes to the nearest zero crossing, which is
 * too close to see but not too close to hear.
 */
import { zeroCrossingIfLoaded } from './zeroCross.js'

export const SNAP_PX = 8

/** How far a dragged edge may move to reach a zero crossing. */
export const SNAP_ZERO_REACH_S = 0.02

/**
 * @param {number} time
 * @param {object} o
 * @param {{ snapZero: boolean, snapRuler: boolean, snapPlayhead: boolean }} o.settings
 * @param {number} o.pixelsPerSecond
 * @param {number} [o.rulerStep]      seconds between the marks on screen
 * @param {number | null} [o.playhead]  null: not a target (it is moving)
 * @param {number | null} [o.anchor]  the edge being dragged from; never a target, or the selection would close
 * @param {object[]} o.segments
 * @param {number} o.sampleRate
 * @param {object[]} [o.markers]   marker and range edges, when they are magnets
 * @param {number} o.duration
 */
export function snapTime(time, {
  settings, pixelsPerSecond, rulerStep = 0, playhead = null, anchor = null,
  markers = [], segments, sampleRate, duration,
}) {
  const targets = []
  if (settings.snapRuler && rulerStep > 0) targets.push(Math.round(time / rulerStep) * rulerStep)
  if (settings.snapPlayhead && playhead !== null) targets.push(playhead)
  // Marker and range edges are magnets too. Cool Edit snaps a selection drawn
  // near a range's edge to it, which is how you select a range to audition it
  // without having to hit two boundaries by hand.
  if (settings.snapToMarkers) {
    for (const m of markers) {
      targets.push(m.start)
      if (m.end !== null && m.end !== undefined) targets.push(m.end)
    }
  }
  if (targets.length) targets.push(0, duration)
  const onAnchor = t => anchor !== null && Math.abs(t - anchor) * sampleRate < 1
  let best = null
  for (const t of targets) {
    if (t < 0 || t > duration || onAnchor(t)) continue
    const px = Math.abs(t - time) * pixelsPerSecond
    if (px <= SNAP_PX && (best === null || px < Math.abs(best - time) * pixelsPerSecond)) best = t
  }
  if (best !== null) return best
  if (settings.snapZero && sampleRate > 0) {
    const zero = zeroCrossingIfLoaded(segments, time, 'nearest', { sampleRate, duration, reach: SNAP_ZERO_REACH_S })
    if (zero !== null && !onAnchor(zero)) return zero
  }
  return time
}

/**
 * Where a dragged MARKER edge lands.
 *
 * Deliberately NOT snapTime with another flag: a marker has different magnets.
 * The ruler and the playhead are not among them (a marker is usually placed
 * against the audio, not the grid), and other markers are not either — pulling
 * one marker onto another would make a zero-length range out of a slip. What
 * is left is the zero crossing, under its own switch.
 */
export function snapMarkerTime(time, { settings, segments, sampleRate, duration }) {
  if (!settings.snapMarkersZero || !(sampleRate > 0)) return time
  const zero = zeroCrossingIfLoaded(segments, time, 'nearest', {
    sampleRate, duration, reach: SNAP_ZERO_REACH_S,
  })
  return zero === null ? time : zero
}
