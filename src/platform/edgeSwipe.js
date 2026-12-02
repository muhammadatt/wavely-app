/**
 * Telling a system Back that stole a drag from a Back the user meant.
 *
 * On Android an edge swipe is the system Back, and the OS decides that after
 * the page already has the touch: the page sees pointerdown (and maybe a few
 * moves), then `pointercancel` as the OS takes the pointer, then — once the
 * finger lifts — the Back itself, as a `popstate`. A waveform drag started
 * near the screen's side therefore turned into "Go back again to close the
 * editor", or closed whatever sheet was open.
 *
 * The waveform reports such a cancel here (`noteEdgeSwipeCancelled`); the Back
 * guard asks `takeEdgeSwipe()` on the next Back and, if one is pending, swallows
 * that Back (platform/backGuard.js's `absorb`). The mark lasts EDGE_SWIPE_WINDOW_MS
 * and any later pointerdown clears it (`clearEdgeSwipe`): the user did something
 * else, so a Back after that is theirs.
 *
 * Module state, not a composable: one screen, one touch at a time.
 */

/** How near a screen side a touch must start to count, px (Back zones are ~20–40 dp). */
export const EDGE_SWIPE_ZONE_PX = 48

/**
 * How long a cancelled edge drag waits for its Back, ms: about one swipe. The
 * Back arrives when the finger lifts, so a longer wait only widens the chance
 * of swallowing a Back the user meant (a touch cancelled for another reason —
 * the notification shade, a call — and then a real Back). Also cleared when
 * the page is hidden (editorShell).
 */
export const EDGE_SWIPE_WINDOW_MS = 1500

let cancelledAt = null

/**
 * Whether `clientX` is within `zonePx` of either side of the SCREEN. On a
 * pinch-zoomed page the screen shows the visual viewport, which starts
 * `offsetLeft` into the layout viewport `clientX` is measured in, so pass
 * `visualViewport.width` / `.offsetLeft` where they exist (`nearScreenEdgeOf`).
 */
export function nearScreenEdge(clientX, viewportWidth, zonePx = EDGE_SWIPE_ZONE_PX, offsetLeft = 0) {
  if (!(viewportWidth > 0)) return false
  const x = clientX - (offsetLeft || 0)
  return x <= zonePx || x >= viewportWidth - zonePx
}

/** nearScreenEdge against `win`'s visual viewport, else its innerWidth. */
export function nearScreenEdgeOf(clientX, win = globalThis.window) {
  const vv = win?.visualViewport
  return vv
    ? nearScreenEdge(clientX, vv.width, EDGE_SWIPE_ZONE_PX, vv.offsetLeft)
    : nearScreenEdge(clientX, win?.innerWidth)
}

export function noteEdgeSwipeCancelled(now = Date.now()) {
  cancelledAt = now
}

export function clearEdgeSwipe() {
  cancelledAt = null
}

/** Whether a cancelled edge drag is waiting for its Back; consumes it. */
export function takeEdgeSwipe(now = Date.now()) {
  const pending = cancelledAt !== null && now - cancelledAt <= EDGE_SWIPE_WINDOW_MS
  cancelledAt = null
  return pending
}
