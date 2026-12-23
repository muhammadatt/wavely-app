/**
 * Where a selection edge lands while it is dragged with snapping on.
 *
 * Ruler marks and the playhead are magnets: they take an edge that comes
 * within SNAP_PX of them on screen, the nearer one winning. Anywhere else, and
 * with it switched on, the edge goes to the nearest zero crossing, which is
 * too close to see but not too close to hear.
 */
import { zeroCrossingNear } from './zeroCross.js'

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
 * @param {number} o.duration
 */
export function snapTime(time, {
  settings, pixelsPerSecond, rulerStep = 0, playhead = null, anchor = null, segments, sampleRate, duration,
}) {
  const targets = []
  if (settings.snapRuler && rulerStep > 0) targets.push(Math.round(time / rulerStep) * rulerStep)
  if (settings.snapPlayhead && playhead !== null) targets.push(playhead)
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
    const zero = zeroCrossingNear(segments, time, 'nearest', { sampleRate, duration, reach: SNAP_ZERO_REACH_S })
    if (zero !== null && !onAnchor(zero)) return zero
  }
  return time
}
