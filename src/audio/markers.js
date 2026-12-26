import { v4 as uuidv4 } from 'uuid'

/**
 * Markers — the named points and ranges on a timeline.
 *
 * ── ONE OBJECT, WITH AN OPTIONAL END ───────────────────────────────────────
 * A marker is a point when `end` is null and a range when it is not. That is
 * Cool Edit Pro's cue model ("Each type can be a point or a range", manual
 * p. 87), and `makeRange` / `makePoint` convert between them in place, as its
 * Cue Handle menu does.
 *
 * ⚠ THIS REPLACED A POINTS-ONLY MODEL IN WHICH A SLICE WAS *DERIVED* as the
 * span between adjacent markers. That model was chosen on the grounds that
 * storing ranges too would be "two representations of one fact". It is not:
 * an optional `end` is one representation with one more field. The derived
 * model cost three things, all of them real:
 *
 *   - A NAME HAD NOTHING TO SIT ON. Naming a slice meant naming the marker
 *     that opened it, an indirection with no referent on screen, and the
 *     owner's own note for this feature reads "labels are tied to markers not
 *     split points".
 *   - DEAD AIR NEEDED A FLAG. With no object for a span, "this stretch is a
 *     gap" was smuggled onto the opening marker as `kind: 'gap'`, and that
 *     invention produced a data-loss bug: deleting a gap left its opener
 *     flagged, which re-designated the audio that now followed it, so a
 *     second click took a 10 s file to 2 s. Ranges need no flag — what is not
 *     in a range is not exported, which is also how Auto-Cue works.
 *   - SLICES HAD TO TILE THE FILE. Derived spans cannot overlap, nest or
 *     leave holes, so three marked takes in a long file came out as seven
 *     spans minus four gaps instead of three ranges.
 *
 * Everything here is pure and returns new arrays. No Vue, no state.
 */

/**
 * Two POINTS closer together than this are the same point.
 *
 * 1 ms is below the resolution of any gesture — under a pixel at the maximum
 * zoom — but above the float error that accumulates when a marker is shifted
 * by several edits in turn.
 *
 * ⚠ IT DOES NOT COLLAPSE RANGES. Two takes may legitimately start at the same
 * instant, nest, or overlap; only a *point* landing on another point is a
 * duplicate. It is also the floor on a range's length: a range shorter than
 * this is empty and is dropped.
 */
export const MARKER_EPSILON = 0.001

/** @typedef {{ id: string, start: number, end: number|null, name: string, kind?: string }} Marker */

/**
 * `kind` is set only on what the Beat Slicer made (`'slice'`), so a second
 * scan can replace its own earlier slices — see `replaceSlices`. It is absent
 * on everything else, and nothing but that function reads it.
 *
 * @returns {Marker}
 */
export function createMarker(start, { end = null, name = '', kind = null } = {}) {
  const marker = { id: uuidv4(), start, end, name }
  if (kind) marker.kind = kind
  return marker
}

export const isRange = m => m.end !== null && m.end !== undefined
/** Where the marker ends: its own end, or its start when it is a point. */
export const markerEnd = m => (isRange(m) ? m.end : m.start)
export const markerLength = m => (isRange(m) ? m.end - m.start : 0)

/**
 * Sort by start, and collapse coincident points.
 *
 * `preferId` survives its group, so dragging a point onto a neighbour removes
 * the neighbour rather than the marker under the pointer — a drag that deleted
 * the thing being dragged would read as the app losing it.
 */
export function normalizeMarkers(markers, preferId = null) {
  // Ranges before points at the same start, so a point dropped on a range's
  // start is never mistaken for a duplicate of it.
  const sorted = [...markers].sort((a, b) => a.start - b.start || markerEnd(b) - markerEnd(a))
  const out = []
  for (const m of sorted) {
    if (isRange(m)) {
      if (markerLength(m) > MARKER_EPSILON) out.push(m)
      continue
    }
    const prev = out[out.length - 1]
    const dup = prev && !isRange(prev) && Math.abs(m.start - prev.start) < MARKER_EPSILON
    if (dup) {
      if (m.id === preferId) out[out.length - 1] = m
      continue
    }
    out.push(m)
  }
  return out
}

export function addMarker(markers, marker) {
  return normalizeMarkers([...markers, marker])
}

export function removeMarker(markers, id) {
  return markers.filter(m => m.id !== id)
}

export function renameMarker(markers, id, name) {
  return markers.map(m => (m.id === id ? { ...m, name } : m))
}

/** Move a marker bodily, a range keeping its length. */
export function moveMarker(markers, id, start) {
  const next = markers.map(m => {
    if (m.id !== id) return m
    const at = Math.max(0, start)
    return { ...m, start: at, end: isRange(m) ? at + markerLength(m) : null }
  })
  return normalizeMarkers(next, id)
}

/**
 * Drag one edge of a range (or a point's only edge).
 *
 * Dragging an edge past its partner swaps them rather than inverting the
 * range — Cool Edit: "automatically makes the second point of a cue range the
 * end, even if you move the ranges around" (p. 89).
 */
export function setMarkerEdge(markers, id, edge, time) {
  const next = markers.map(m => {
    if (m.id !== id) return m
    const t = Math.max(0, time)
    if (!isRange(m)) return { ...m, start: t }
    const other = edge === 'start' ? m.end : m.start
    return { ...m, start: Math.min(t, other), end: Math.max(t, other) }
  })
  return normalizeMarkers(next, id)
}

/**
 * Point → range. Cool Edit's "Make Range" (p. 89).
 *
 * The new end runs to the next marker, or to the end of the timeline — the
 * same span the old derived model would have called this marker's slice, so
 * one conversion reproduces what a points-only file used to mean.
 */
export function makeRange(markers, id, totalDuration) {
  const sorted = normalizeMarkers(markers)
  const i = sorted.findIndex(m => m.id === id)
  if (i < 0 || isRange(sorted[i])) return markers
  const next = sorted.find((m, j) => j > i && m.start > sorted[i].start + MARKER_EPSILON)
  const end = Math.min(next ? next.start : totalDuration, totalDuration)
  if (end - sorted[i].start <= MARKER_EPSILON) return markers
  return sorted.map(m => (m.id === id ? { ...m, end } : m))
}

/** Range → point, keeping the start. Cool Edit's "Make Point" (p. 89). */
export function makePoint(markers, id) {
  return normalizeMarkers(markers.map(m => (m.id === id ? { ...m, end: null } : m)), id)
}

/**
 * Combine markers into one range spanning the earliest start and latest end.
 *
 * Cool Edit's Merge (p. 90), including whose name survives: "The new merged
 * item inherits the name from the earliest item chosen."
 */
export function mergeMarkers(markers, ids) {
  const chosen = normalizeMarkers(markers.filter(m => ids.includes(m.id)))
  if (chosen.length < 2) return markers
  const start = chosen[0].start
  const end = Math.max(...chosen.map(markerEnd))
  if (end - start <= MARKER_EPSILON) return markers
  const merged = { ...chosen[0], start, end }
  return normalizeMarkers([...markers.filter(m => !ids.includes(m.id)), merged])
}

/**
 * The ranges, in order — the slices that export and split act on.
 *
 * ⚠ POINTS ARE NOT SLICES, and nothing is derived from the gaps between them.
 * Cool Edit is explicit that its batch export needs one: "At least one of the
 * cues must be a cue range in order for the Batch button to be active"
 * (p. 90). A point is an annotation; a range is a piece of audio.
 */
export function rangesOf(markers) {
  return normalizeMarkers(markers).filter(isRange)
}

/**
 * The range under `time`, or null — what a double click on the waveform picks
 * out so it can be selected and auditioned.
 *
 * ⚠ THE SMALLEST ENCLOSING RANGE WINS, not the first. Ranges may nest (a
 * chapter holding its phrases, a bar holding its slices) and a click inside
 * both means the inner one: it is the thing you were pointing at, and the
 * outer one is still reachable by clicking where the inner one is not.
 *
 * Points are not candidates — a point has no inside.
 */
export function rangeAtTime(markers, time) {
  let best = null
  for (const m of markers ?? []) {
    if (!isRange(m)) continue
    if (time < m.start || time > m.end) continue
    if (best === null || m.end - m.start < best.end - best.start) best = m
  }
  return best
}

/** The Beat Slicer's own ranges. */
export const SLICE_KIND = 'slice'
export const isSlice = m => isRange(m) && m.kind === SLICE_KIND

/**
 * Swap the slicer's earlier slices inside a scanned span for a new set.
 *
 * ⚠ A RE-SCAN USED TO ADD, AND THAT STACKED OVERLAPPING RANGES. Only a range
 * with identical edges was skipped, so tuning Sensitivity — the reason anyone
 * scans twice — left the old slices under the new ones: 24 slices at the
 * default and 25 at Sensitivity 90 made 26 ranges, two of them overlapping
 * their neighbours, and Export ranges would have written the overlap out.
 * A scan's slices TILE its span, so the only consistent result of a second
 * scan is the second tiling.
 *
 * What is replaced is narrow on purpose: ranges the slicer itself made
 * (`kind: 'slice'`) that lie wholly inside the scanned span. Hand-made ranges,
 * phrase ranges, points and slices outside the span are left alone.
 *
 * A NAME SURVIVES when a new slice starts where an old one did — the hit is
 * the same hit, and a name typed on "Kick" must not be lost to a re-scan.
 *
 * A new slice whose edges match a range that is NOT a slice is skipped, as
 * the phrase scan skips its duplicates.
 *
 * AN OLD SLICE THAT STRADDLES THE SPAN'S EDGE IS CLIPPED TO THE OUTSIDE.
 * Re-slicing a selection used to keep it whole and lay the new slices over
 * its inner part, so Export ranges wrote that audio twice. What is left
 * outside the span stays a slice, with its id and name; one that reaches past
 * both ends leaves a piece on each side.
 *
 * @param {Marker[]} markers
 * @param {{start: number, end: number}[]} spans  the new slices, timeline seconds
 * @param {{start: number, end: number}} span     what was scanned
 * @returns {{ markers: Marker[], added: number, removed: number, changed: boolean }}
 */
export function replaceSlices(markers, spans, span) {
  const same = (a, b) => Math.abs(a - b) < MARKER_EPSILON
  const inside = m => m.start >= span.start - MARKER_EPSILON && m.end <= span.end + MARKER_EPSILON
  const old = markers.filter(m => isSlice(m) && inside(m))
  let clipped = 0
  // Pieces left after the span whose start moved: their name belongs to the
  // hit at the OLD start, and goes with it if a new slice starts there.
  const moved = []
  const rest = []
  for (const m of markers) {
    if (old.includes(m)) continue
    const straddles = isSlice(m)
      && m.start < span.end - MARKER_EPSILON && m.end > span.start + MARKER_EPSILON
    if (!straddles) { rest.push(m); continue }
    clipped++
    const before = span.start - m.start > MARKER_EPSILON
    const after = m.end - span.end > MARKER_EPSILON
    if (before) rest.push({ ...m, end: span.start })
    if (after) {
      const piece = before
        ? createMarker(span.end, { end: m.end, name: '', kind: SLICE_KIND })
        : { ...m, start: span.end }
      if (!before && m.name) moved.push({ piece, from: m.start })
      rest.push(piece)
    }
  }
  const others = rest.filter(m => isRange(m) && !isSlice(m))

  const fresh = []
  for (const s of spans) {
    if (!(s.end - s.start > MARKER_EPSILON)) continue
    if (others.some(m => same(m.start, s.start) && same(m.end, s.end))) continue
    // The same slice again keeps its object, so its id — which the export
    // dialog keys edited file names on — and its name both carry over.
    const identical = old.find(m => same(m.start, s.start) && same(m.end, s.end))
    if (identical) { fresh.push(identical); continue }
    // Among ALL the earlier slices, not only those inside the span: one that
    // straddled the span's edge started at this hit too.
    const named = markers.find(m => isSlice(m) && m.name && same(m.start, s.start))
    fresh.push(createMarker(s.start, { end: s.end, name: named?.name ?? '', kind: SLICE_KIND }))
  }
  for (const { piece, from } of moved) {
    if (fresh.some(f => same(f.start, from))) piece.name = ''
  }

  const added = fresh.filter(m => !old.includes(m)).length
  const removed = old.filter(m => !fresh.includes(m)).length
  if (!added && !removed && !clipped) return { markers, added: 0, removed: 0, changed: false }
  return { markers: normalizeMarkers([...rest, ...fresh]), added, removed, changed: true }
}

// ── Edit-following ───────────────────────────────────────────────────────────
// One transform per length-changing mutation in operations.js. The mutations
// that preserve length need none, and there are more of them than you would
// guess: silenceRegion swaps in a SilenceSegment of equal duration, every
// split only inserts a boundary, and replaceRegionWithBuffer pins the new
// segment to `sourceEnd = end - start` whatever buffer it is handed.

/** Apply a time map to both edges, dropping what it empties. */
function mapMarkers(markers, f, { dropPoint = () => false } = {}) {
  const out = []
  for (const m of markers) {
    if (!isRange(m)) {
      if (!dropPoint(m.start)) out.push({ ...m, start: f(m.start) })
      continue
    }
    const start = f(m.start)
    const end = f(m.end)
    if (end - start > MARKER_EPSILON) out.push({ ...m, start, end })
  }
  return normalizeMarkers(out)
}

/**
 * `deleteRegion(segments, start, end)`.
 *
 * A POINT strictly inside the cut marked audio that no longer exists, so it
 * goes. A RANGE straddling the cut does NOT: it shortens, because the rest of
 * the take is still there. That asymmetry is the whole reason the two are
 * different objects.
 */
export function markersAfterDelete(markers, start, end) {
  if (!(end > start)) return markers
  const removed = end - start
  const f = t => (t <= start ? t : t >= end ? t - removed : start)
  return mapMarkers(markers, f, { dropPoint: t => t > start && t < end })
}

/** `trimToSelection(segments, start, end)` — keep what is inside, rebase to 0. */
export function markersAfterTrimTo(markers, start, end) {
  if (!(end > start)) return markers
  const f = t => Math.min(Math.max(t, start), end) - start
  return mapMarkers(markers, f, { dropPoint: t => t < start || t > end })
}

/**
 * `insertSegments(segments, position, …)`.
 *
 * Material inserted strictly inside a range extends it — the take now
 * contains it. At a range's own edge the range does not grow: a paste at the
 * start lands before it, a paste at the end after it.
 */
export function markersAfterInsert(markers, position, duration) {
  if (!(duration > 0)) return markers
  const out = markers.map(m => {
    if (!isRange(m)) return m.start >= position ? { ...m, start: m.start + duration } : m
    const inside = position > m.start && position < m.end
    if (inside) return { ...m, end: m.end + duration }
    return m.start >= position
      ? { ...m, start: m.start + duration, end: m.end + duration }
      : m
  })
  return normalizeMarkers(out)
}

/** Drop or clip what has fallen off the end of the timeline. */
export function clampMarkers(markers, totalDuration) {
  const f = t => Math.min(Math.max(t, 0), totalDuration)
  return mapMarkers(markers, f, { dropPoint: t => t < 0 || t > totalDuration + MARKER_EPSILON })
}
