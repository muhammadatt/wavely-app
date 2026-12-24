/**
 * The one way to ask the transport to play or stop.
 *
 * The transport (TransportBar.vue) owns playback; anything else that wants
 * Play / Stop — a plugin window's Preview, the Space key, the try-out flow —
 * REQUESTS it here rather than reaching for playback directly, so a different
 * shell (a phone layout) only has to listen in one place.
 *
 * It is a window event because the listener is a component and the callers are
 * not; `onTogglePlaybackRequest` returns its own unsubscribe.
 */

export const TOGGLE_PLAY_EVENT = 'wavely:toggle-play'

/** Ask the transport to start if stopped, or stop if playing. */
export function requestTogglePlayback() {
  window.dispatchEvent(new CustomEvent(TOGGLE_PLAY_EVENT))
}

/** Listen for Play / Stop requests. Returns the unsubscribe. */
export function onTogglePlaybackRequest(fn) {
  window.addEventListener(TOGGLE_PLAY_EVENT, fn)
  return () => window.removeEventListener(TOGGLE_PLAY_EVENT, fn)
}

export const PLAY_EVENT = 'wavely:play'

/**
 * Ask the transport to PLAY — starting over if it is already playing.
 *
 * ⚠ Not every caller wants a toggle. Auditioning a range from a list is the
 * case that forced this: with a toggle, clicking one row while another was
 * playing STOPPED the audio instead of playing the row, so the second click
 * of any two in a row did the opposite of what the button says.
 */
export function requestPlayback() {
  window.dispatchEvent(new CustomEvent(PLAY_EVENT))
}

/** Listen for Play requests. Returns the unsubscribe. */
export function onPlaybackRequest(fn) {
  window.addEventListener(PLAY_EVENT, fn)
  return () => window.removeEventListener(PLAY_EVENT, fn)
}
