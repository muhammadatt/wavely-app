/**
 * How far an apply's render has got, for the processing bar.
 *
 * A render reports a fraction of ITS OWN work (`reportApplyProgress`); the
 * editor listens and fills the bar of the file that is processing. The Effect
 * Chain renders one slot after another, so it sets the part of the bar the
 * slot now rendering fills (`setApplyProgressSpan`), and puts it back after.
 *
 * Only the streamed and chunked renders report: a region rendered whole in an
 * OfflineAudioContext gives no progress, and is short.
 */
let listener = null
let base = 0
let span = 1

/** The editor's listener: `fn(fraction)`, 0 to 1 of the whole apply. Returns the one it replaced. */
export function setApplyProgressListener(fn) {
  const prev = listener
  listener = fn ?? null
  return prev
}

/** The part of the bar the next render fills: from `from`, `width` wide. */
export function setApplyProgressSpan(from = 0, width = 1) {
  base = from
  span = width
}

/** A render's own progress, 0 to 1. */
export function reportApplyProgress(fraction) {
  if (!listener) return
  const f = Math.max(0, Math.min(1, fraction))
  listener(base + span * f)
}
