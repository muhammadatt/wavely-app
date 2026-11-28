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

/** How long a cancelled edge drag waits for its Back, ms. A swipe can be held. */
export const EDGE_SWIPE_WINDOW_MS = 5000

let cancelledAt = null

export function nearScreenEdge(clientX, viewportWidth, zonePx = EDGE_SWIPE_ZONE_PX) {
  if (!(viewportWidth > 0)) return false
  return clientX <= zonePx || clientX >= viewportWidth - zonePx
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
