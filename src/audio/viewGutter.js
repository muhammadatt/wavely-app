/**
 * The waveform's edge margin on touch screens: the geometry of a timeline that
 * can be scrolled a little past either end.
 *
 * On Android a swipe in from either screen edge is the system Back, and the OS
 * takes it before the page sees it — `touch-action`, `preventDefault()` and the
 * native gesture-exclusion API are all out of a web page's reach. With the
 * waveform drawn edge to edge, the file's start and end (and every selection
 * edge on them) sat inside that zone whenever the whole file was in view, so
 * grabbing the end of a selection there ran Back instead.
 *
 * So on a coarse pointer the timeline gets `gutterPx` of empty space before 0 s
 * and after its end. Fitted, that is an inset: the whole file is drawn
 * `gutterPx` in from each side. Zoomed in, it is only seen at the ends: the
 * view can scroll until the last sample sits `gutterPx` in from the right. A
 * mouse has no such gesture, so the desktop keeps `gutterPx` = 0, for which
 * every function here is the old arithmetic exactly.
 *
 * `scrollLeft` (seconds at the canvas's left edge) may therefore be negative.
 * The scrollbar and the overview strip still speak the old range,
 * [0, duration − width / pps]; `toExternalScroll` / `toInternalScroll` map the
 * two linearly, so their thumb at either end is the view at either end.
 */

/**
 * Margin either side, px. Android's Back zone is ~20–40 dp depending on the
 * user's Back sensitivity setting; 44 clears the widest and is a touch
 * target's width, so a selection edge parked at the file's end can be grabbed
 * from outside it too.
 */
export const TOUCH_EDGE_GUTTER_PX = 44

/**
 * The fitted ("whole file in view") zoom. Null when it cannot be known (no
 * file, no layout). If the canvas is too narrow for the margin to leave real
 * room (under 3× the margin), the margin is dropped rather than squeezing the
 * file into a sliver.
 */
export function fitPixelsPerSecond({ duration, widthPx, gutterPx = 0 }) {
  if (!duration || !(widthPx > 0)) return null
  const room = widthPx - 2 * effectiveGutter(widthPx, gutterPx)
  return Math.max(1, room / duration)
}

/** The margin actually used at this canvas width (see fitPixelsPerSecond). */
export function effectiveGutter(widthPx, gutterPx = 0) {
  return gutterPx > 0 && widthPx >= 3 * gutterPx ? gutterPx : 0
}

/**
 * The range `scrollLeft` may take, seconds. `min` = the margin before 0 s in
 * view; `max` = the margin after the end in view. When the file is narrower
 * than the canvas (fitted, or a cut shrank it) the two meet, at whichever
 * scroll centres the file — fitted, that is exactly `−gutter / pps`.
 */
export function scrollBounds({ duration, widthPx, pps, gutterPx = 0 }) {
  if (!(pps > 0) || !(widthPx > 0)) return { min: 0, max: 0 }
  const g = effectiveGutter(widthPx, gutterPx) / pps
  const min = g > 0 ? -g : 0
  const max = (duration || 0) + g - widthPx / pps
  if (max >= min) return { min, max }
  // Content (file + margins) narrower than the canvas. With no margin this is
  // the old clamp to 0; with one, centre it.
  if (g === 0) return { min: 0, max: 0 }
  const mid = (min + max) / 2
  return { min: mid, max: mid }
}

export function clampScroll(value, bounds) {
  return Math.max(bounds.min, Math.min(bounds.max, value))
}

/** The scrollbar / overview's range: [0, duration − visible]. */
export function externalScrollMax({ duration, widthPx, pps }) {
  if (!(pps > 0)) return 0
  return Math.max(0, (duration || 0) - widthPx / pps)
}

/** Internal scroll → the scrollbar / overview's scroll. Identity with no margin. */
export function toExternalScroll(internal, bounds, extMax) {
  if (bounds.min === 0 && bounds.max === extMax) return Math.max(0, Math.min(extMax, internal))
  const span = bounds.max - bounds.min
  if (!(extMax > 0) || !(span > 0)) return Math.max(0, Math.min(extMax, internal))
  const ratio = (internal - bounds.min) / span
  return Math.max(0, Math.min(extMax, ratio * extMax))
}

/**
 * The scrollbar / overview's scroll → internal scroll. With nothing for them to
 * scroll (`extMax` 0) their value says nothing about where the view is, so
 * `current` is kept (clamped).
 */
export function toInternalScroll(external, bounds, extMax, current = bounds.min) {
  if (bounds.min === 0 && bounds.max === extMax) return Math.max(0, Math.min(extMax, external))
  const span = bounds.max - bounds.min
  if (!(span > 0)) return bounds.min
  if (!(extMax > 0)) return clampScroll(current, bounds)
  const ratio = Math.max(0, Math.min(1, external / extMax))
  return bounds.min + ratio * span
}

/**
 * The part of the FILE actually on screen, seconds: the view [scroll, scroll +
 * width / pps] clipped to [0, duration]. With a margin in view this is
 * narrower than `width / pps` and starts later (or ends earlier) than the
 * scrollbar's mapped position says, which is why the overview strip draws its
 * window from this rather than from the scroll range. With no margin it is
 * exactly [scroll, scroll + width / pps].
 */
export function visibleSpan({ scrollLeft, widthPx, pps, duration }) {
  if (!(pps > 0) || !(duration > 0)) return { start: 0, end: 0 }
  const start = Math.max(0, Math.min(duration, scrollLeft))
  const end = Math.max(start, Math.min(duration, scrollLeft + widthPx / pps))
  return { start, end }
}
