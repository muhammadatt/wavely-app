import { createMarker, isRange, markerEnd, normalizeMarkers, MARKER_EPSILON } from './markers.js'

/**
 * Audacity label files — the interchange format for markers.
 *
 * ── WHY THIS FORMAT ────────────────────────────────────────────────────────
 * `start<TAB>end<TAB>name`, one row per line. It is the de-facto exchange
 * format for exactly this data: Audacity reads and writes it, so do most
 * transcription tools, forced aligners and batch splitters, and it is three
 * fields of plain text a narrator can fix in a spreadsheet and load back.
 *
 * ── A ROW IS A MARKER, WHICH IS WHY THIS GOT SIMPLER ───────────────────────
 * The format has always been point-or-range — a point label writes the same
 * number twice — so it maps onto a marker one to one. Under the old
 * points-only model it could not: export had to synthesise rows from derived
 * spans, and import had to take a contiguous file apart into boundaries and
 * then work out which side of each boundary owned the name.
 *
 * ⚠ THAT RECONSTRUCTION WAS A BUG, and it is gone rather than fixed. Import
 * collapsed each region's end onto the next region's start, keeping the first
 * of the pair — which was always the unnamed end — so a three-chapter file
 * imported as three unnamed boundaries. There is no `mergeBoundaries` here
 * any more because there is nothing to merge: the row IS the marker.
 */

/** Audacity writes six decimal places; matching it keeps diffs quiet. */
const TIME_DP = 6

/** Tabs and newlines would break a row apart on the way back in. */
const clean = name => String(name ?? '').replace(/[\t\r\n]+/g, ' ')

/**
 * Markers → label file text, one row per marker.
 *
 * @returns {string} empty when there is nothing to write — NOT a lone
 *   newline, which re-imports as "0 markers, 0 skipped" and reads as a
 *   successful import of nothing.
 */
export function formatAudacityLabels(markers) {
  const rows = normalizeMarkers(markers).map(m =>
    `${m.start.toFixed(TIME_DP)}\t${markerEnd(m).toFixed(TIME_DP)}\t${clean(m.name)}`)
  return rows.length ? `${rows.join('\n')}\n` : ''
}

/**
 * Label file text → markers.
 *
 * A row whose end is past its start is a range; one where they are equal (or
 * within a float's breath of it) is a point. Rows that are not two or three
 * tab-separated fields, or whose times are not finite, are skipped rather
 * than failing the import: these files are hand-edited, and one typo should
 * not lose the other three hundred rows.
 *
 * @returns {{ markers: Array, skipped: number }}
 */
export function parseAudacityLabels(text) {
  const markers = []
  let skipped = 0

  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue

    const fields = line.split('\t')
    if (fields.length < 2) { skipped++; continue }

    const start = Number(fields[0])
    const end = Number(fields[1])
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) { skipped++; continue }

    // Anything past the second field rejoins: a hand-edited file may carry a
    // tab inside a name even though export flattens them.
    const name = fields.slice(2).join(' ').trim()
    markers.push(createMarker(start, {
      end: end > start + MARKER_EPSILON ? end : null,
      name,
    }))
  }

  return { markers: normalizeMarkers(markers), skipped }
}

/** `chapter-03.wav` → `chapter-03.labels.txt`. */
export function toLabelFileName(fileName) {
  const trimmed = String(fileName ?? '').replace(/[.\s]+$/, '')
  const base = trimmed.replace(/\.[^.]+$/, '')
  return `${base || trimmed || 'untitled'}.labels.txt`
}

/** Exported for the round-trip test: a row is a range iff the marker is. */
export const rowIsRange = isRange
