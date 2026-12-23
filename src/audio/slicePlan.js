import { cloneSegments, trimToSelection } from './operations.js'
import { rangesOf } from './markers.js'

/**
 * Turning marked ranges into one exportable file each.
 *
 * ── A SLICE IS A TIMELINE, SO IT IS A DOCUMENT ─────────────────────────────
 * Everything export already knows — disambiguating colliding names, zipping
 * more than one file, refusing an archive the zip writer cannot address,
 * skipping a file that fails to render rather than aborting its siblings —
 * works on `{ name, segments, currentFile }`. So a slice is built as exactly
 * that and handed to the same `exportDocuments` the files panel uses, rather
 * than growing a second export path beside it.
 *
 * ── RANGES ONLY ────────────────────────────────────────────────────────────
 * ⚠ Points are not slices and nothing is derived from the gaps between them.
 * Cool Edit is explicit: "At least one of the cues must be a cue range in
 * order for the Batch button to be active" (manual p. 90). Under the old
 * points-only model this file filtered derived spans and excluded a
 * `kind: 'gap'` flag; both are gone with the model that needed them.
 */

/**
 * Hard ceiling on slices per export.
 *
 * Not a technical limit — a guard against a marker set that is obviously not
 * a chapter list turning into a thousand-entry zip the browser renders
 * synchronously. Well past any real audiobook.
 */
export const MAX_SLICES = 500

/** Cool Edit's default prefix in the Batch Process Phrases dialog (p. 90). */
export const DEFAULT_PREFIX = 'phrase'

/** Characters a file name cannot carry, plus leading and trailing junk. */
function sanitize(name) {
  return String(name ?? '')
    // Path separators first: a range named "Act 1/Scene 2" must not become a
    // directory inside the zip.
    .replace(/[/\\]+/g, '-')
    // The rest of what Windows refuses, plus control characters. Replaced
    // with a space rather than deleted: the character was a word boundary,
    // so "bad:name" should read "bad name", not "badname".
    .replace(/[<>:"|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // A name that is only dots is a directory reference, not a file.
    .replace(/^\.+$/, '')
}

/**
 * What one slice is called, before the `.wav` the export path appends.
 *
 * Cool Edit numbers from a prefix: "Cool Edit Pro automatically adds numbers
 * after the prefix (phrase02, phrase03, etc.)" (p. 90), with the first number
 * set by the dialog's "Seq. Start" field. We keep that and add the range's
 * own name when it has one, because ours are named and Cool Edit's were not.
 *
 * The number is zero-padded to the width of the whole run, so the files sort
 * in playing order in a file manager — which is the entire job when handing
 * chapters over.
 */
export function sliceName(prefix, index, count, seqStart = 1, rangeName = '') {
  const base = sanitize(prefix) || DEFAULT_PREFIX
  const last = seqStart + count - 1
  const width = String(Math.max(last, 1)).length
  const n = String(seqStart + index).padStart(width, '0')
  const label = sanitize(rangeName)
  return label ? `${base} ${n} ${label}` : `${base} ${n}`
}

/**
 * The prefix in effect: what the user typed, else the file's own stem.
 *
 * ⚠ AN EMPTY FIELD IS NOT A PREFIX. `??` keeps an empty string, which is what
 * clearing the Name field leaves, and the two names then disagreed: sliceName
 * falls back on its own, so the files came out "phrase 01" while the archive
 * they sat in was called " ranges.zip" — with a leading space, and naming
 * nothing about where it came from. Blank-but-not-empty counts as empty too,
 * since sanitize would reduce it to nothing anyway.
 */
export function resolvePrefix(override, fallback) {
  const typed = String(override ?? '').trim()
  return typed || String(fallback ?? '').trim() || DEFAULT_PREFIX
}

/** A file name's stem, for use as the default prefix. */
export function prefixFromFileName(fileName) {
  return sanitize(String(fileName ?? '').replace(/\.[^.]+$/, '')) || DEFAULT_PREFIX
}

/**
 * Build one export-shaped document per marked range.
 *
 * ⚠ EACH SLICE GETS ITS OWN CLONE. `trimToSelection` runs
 * `recalcOutputStarts`, which rewrites `outputStart` on the segment objects it
 * is given — handing it the live array would renumber the open document's
 * timeline once per slice. The clone is shallow, so buffers are shared.
 *
 * ⚠ BOUNDARIES GO ON THE SAMPLE GRID. A boundary between two samples leaves
 * `renderRegionToBuffer` (which allocates `ceil(duration × sr)` and copies
 * `floor(…)`) a sample of trailing silence, and the pieces stop adding up to
 * the source.
 *
 * @param {{ segments: Array, markers: Array, currentFile: Object,
 *           prefix?: string, seqStart?: number }} doc
 * @returns {{ name: string, segments: Array, currentFile: Object }[]}
 */
export function sliceDocuments({ segments, markers, currentFile, prefix, seqStart = 1 }) {
  if (!segments?.length || !currentFile) return []

  const sr = currentFile.sampleRate
  const onGrid = t => Math.round(t * sr) / sr
  const ranges = rangesOf(markers)
  const base = prefix ?? prefixFromFileName(currentFile.name)

  return ranges.map((range, i) => ({
    name: sliceName(base, i, ranges.length, seqStart, range.name),
    segments: trimToSelection(cloneSegments(segments), onGrid(range.start), onGrid(range.end)),
    currentFile,
  }))
}
