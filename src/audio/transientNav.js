/**
 * Where stepping by hit lands — the arithmetic behind `]` / `[` and `}` / `{`.
 *
 * Pure, and its own module so it can be tested without the editor around it;
 * `composables/useTransientNav.js` supplies the hits and moves the playhead.
 */

import { isSlice } from './markers.js'

/** Closer than this to the playhead and a hit is the one you are already on. */
export const SAME_HIT_S = 0.002

/**
 * The hit before or after `from`, or null when there is none that way.
 *
 * ⚠ A HIT UNDER `SAME_HIT_S` AWAY IS SKIPPED. Without it, stepping forward
 * onto a hit and stepping forward again would find that same hit and stop
 * dead, because the playhead is now exactly on it.
 */
export function hitFrom(hits, from, dir) {
  if (dir > 0) {
    for (const t of hits) if (t > from + SAME_HIT_S) return t
    return null
  }
  for (let i = hits.length - 1; i >= 0; i--) if (hits[i] < from - SAME_HIT_S) return hits[i]
  return null
}

/**
 * Where the playhead goes.
 *
 * ⚠ THE ENDS OF THE FILE ARE STOPS, NOT HITS. Stepping forward past the last
 * hit goes to the end, which is where the last slice finishes — without that
 * the final slice could not be reached by stepping at all. Returns null when
 * the move would not go anywhere.
 */
export function stepTarget(hits, from, dir, duration) {
  const at = hitFrom(hits, from, dir) ?? (dir > 0 ? duration : 0)
  if (Math.abs(at - from) < SAME_HIT_S) return null
  return at
}

/**
 * The selection after extending it towards the next hit.
 *
 * ⚠ IT GROWS AN EXISTING SELECTION RATHER THAN REPLACING IT, so repeated
 * presses take in slice after slice; the edge that moves is the one the step
 * heads towards, so a backward press after a forward one shrinks rather than
 * turning the selection inside out. With nothing selected it starts at the
 * playhead, which is the first press of that same gesture.
 */
export function extendTarget(hits, { selection, playhead, dir, duration }) {
  const anchor = selection ? (dir > 0 ? selection.start : selection.end) : playhead
  const moving = selection ? (dir > 0 ? selection.end : selection.start) : playhead
  const at = hitFrom(hits, moving, dir) ?? (dir > 0 ? duration : 0)
  if (Math.abs(at - moving) < SAME_HIT_S) return null
  const start = Math.min(anchor, at)
  const end = Math.max(anchor, at)
  return end - start < SAME_HIT_S ? null : { start, end }
}

/**
 * The slice holding `at`: from the hit at or before it to the next hit, the
 * ends of the file standing in where there is none — the same stops stepping
 * uses, so this is the span one `}` press from a hit would select.
 *
 * A playhead sitting on a hit belongs to the slice that hit STARTS, which is
 * where stepping leaves it.
 */
export function sliceAround(hits, at, duration) {
  if (!(duration > 0)) return null
  let start = 0
  let end = duration
  for (const t of hits ?? []) {
    if (t <= at + SAME_HIT_S) start = Math.max(start, t)
    else end = Math.min(end, t)
  }
  start = Math.max(0, Math.min(start, duration))
  return end - start < SAME_HIT_S ? null : { start, end }
}

/**
 * The marked slice holding `at`, or null — the shortest when they overlap.
 *
 * ⚠ PLAY READS THE MARKED SLICE BEFORE THE HITS. Once the slices are marked
 * they are what will be exported, and one the user has shortened or lengthened
 * must play at ITS length: read from the hits alone, Play kept playing the
 * slice as detected, so an edit could not be checked by ear.
 *
 * As `sliceAround`, a time on a boundary belongs to the slice that STARTS
 * there. In a gap between slices there is none, and the hits answer.
 */
export function markedSliceAt(markers, at) {
  let best = null
  for (const m of markers ?? []) {
    if (!isSlice(m)) continue
    if (m.start > at + SAME_HIT_S || m.end <= at + SAME_HIT_S) continue
    if (!best || m.end - m.start < best.end - best.start) best = m
  }
  return best
}
