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
 * The scrollbar and the overview strip work in the same coordinates: the view
 * update carries `scrollLeft` with its range (`scrollMin` / `scrollMax`,
 * `scrollBounds`), and they send `scrollLeft` back in it. A separate range of
 * their own ([0, duration − width / pps], mapped onto this one) was tried
 * first: it is EMPTY just past the fitted zoom while the view can still pan,
 * which left both controls unable to move it, and the overview's drags drifted
 * from the window it drew.
 */

/**
 * Margin either side, px. Android's Back zone is ~20–40 dp depending on the
 * user's Back sensitivity setting; 44 clears the widest and is a touch
 * target's width, so a selection edge parked at the file's end can be grabbed
 * from outside it too.
 */
export const TOUCH_EDGE_GUTTER_PX = 44

/**
 * The fitted ("whole file in view") zoom, any positive value (under 1 px/s
 * for a long file). Null when it cannot be known (no file, no layout). If the canvas is too narrow for the margin to leave real
 * room (under 3× the margin), the margin is dropped rather than squeezing the
 * file into a sliver.
 */
export function fitPixelsPerSecond({ duration, widthPx, gutterPx = 0 }) {
  if (!duration || !(widthPx > 0)) return null
  const room = widthPx - 2 * effectiveGutter(widthPx, gutterPx)
  // No floor of 1 px/s: a file longer than the canvas is wide in pixels (half
  // an hour on a ~1700 px waveform) needs less than that to fit, and the old
  // floor left the last minutes out of reach once the view was zoomed in —
  // zoom-out, the slider and the overview handles all stopped at it.
  return room / duration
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

/**
 * The part of the FILE actually on screen, seconds: the view [scroll, scroll +
 * width / pps] clipped to [0, duration]. With a margin in view this is
 * narrower than `width / pps` and starts later (or ends earlier) than the
 * view's own edges, which is why the overview strip draws its window from
 * this. With no margin it is
 * exactly [scroll, scroll + width / pps].
 */
export function visibleSpan({ scrollLeft, widthPx, pps, duration }) {
  if (!(pps > 0) || !(duration > 0)) return { start: 0, end: 0 }
  const start = Math.max(0, Math.min(duration, scrollLeft))
  const end = Math.max(start, Math.min(duration, scrollLeft + widthPx / pps))
  return { start, end }
}

/**
 * The view an overview handle drag asks for: the window it draws (`shown`,
 * from visibleSpan, at the drag's START) with one edge moved to `newTime` and
 * the other held. Returned as a zoom plus an ANCHOR — a time and the canvas
 * pixel it stays at — so the caller solves the scroll against the zoom it
 * actually grants (a zoom bound then stops the moving edge, never the held one).
 *
 * The held edge keeps its pixel from the drag's start, margin included. The
 * moving edge goes to the canvas edge — except at the file's own end, where
 * the margin it had at the start is kept: a window that stops short of the end
 * cannot have a margin beside it (the audio past it would show), so leaving
 * the end costs the margin once, and a drag that stays at the end changes
 * nothing. With no margin this is the old arithmetic: the held edge at pixel 0
 * (or the width), the moving one at the other side.
 *
 * @param {'left'|'right'} edge  the handle being dragged
 * @returns {{ pixelsPerSecond: number, anchorTime: number, anchorPx: number }}
 */
export function resizeView({ edge, shown, scrollLeft, pps, widthPx, duration, newTime }) {
  const startPx = (shown.start - scrollLeft) * pps
  const endPx = (shown.end - scrollLeft) * pps
  if (edge === 'right') {
    const target = newTime >= duration ? Math.min(widthPx, endPx) : widthPx
    const span = newTime - shown.start
    return { pixelsPerSecond: (target - startPx) / span, anchorTime: shown.start, anchorPx: startPx }
  }
  const target = newTime <= 0 ? Math.max(0, startPx) : 0
  const span = shown.end - newTime
  return { pixelsPerSecond: (endPx - target) / span, anchorTime: shown.end, anchorPx: endPx }
}
