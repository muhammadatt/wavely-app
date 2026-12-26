/**
 * The hits the Beat Slicer would cut at, before it cuts — drawn on the
 * waveform while the panel is open.
 *
 * Its own module because two things read it and neither should import the
 * other: `useSlicer` fills it in, and the waveform draws it.
 *
 * `hits` are TIMELINE seconds. Empty whenever the panel is closed.
 */
import { reactive } from 'vue'

export const slicerPreview = reactive({
  /** True while the Beat Slicer panel is showing. */
  active: false,
  /** True while a preview scan is running. */
  scanning: false,
  /** Whether `hits` describes the current file, span and settings. */
  ready: false,
  /** True when the last preview scan failed, so `hits` says nothing. */
  failed: false,
  /**
   * True while marked slices stand that the hits have moved away from. Play
   * then auditions the HITS — what a Re-slice would make — not the slices.
   */
  stale: false,
  hits: [],
  /** Where a slice would cut: the hits less any absorbed into a neighbour. */
  cuts: [],
})

export function clearSlicerPreview() {
  slicerPreview.active = false
  slicerPreview.scanning = false
  slicerPreview.ready = false
  slicerPreview.failed = false
  slicerPreview.stale = false
  slicerPreview.hits = []
  slicerPreview.cuts = []
}

/**
 * The selection hit navigation last made (Play this slice, Extend), or null.
 *
 * ⚠ THE SLICER SCANS THE SELECTION, AND ITS OWN STEP BUTTONS MAKE ONE. Play
 * one slice to check a hit and the selection became that slice — so the
 * preview re-scanned a quarter of a second, printed "0 hits found", and Slice
 * at hits answered "No hits found" on a loop full of them. A selection the
 * navigation made is a place you are listening to, not a region you chose to
 * slice, so `useSlicer` scans the whole file while the selection is still
 * exactly this one. Drag a selection of your own and the rule is as before.
 */
export const navSelection = { start: null, end: null }

export function noteNavSelection(span) {
  navSelection.start = span?.start ?? null
  navSelection.end = span?.end ?? null
}

/** Whether `selection` is the one navigation made, untouched since. */
export function isNavSelection(selection) {
  if (!selection || navSelection.start === null) return false
  return Math.abs(selection.start - navSelection.start) < NAV_TOLERANCE_S
    && Math.abs(selection.end - navSelection.end) < NAV_TOLERANCE_S
}

/**
 * How close a selection must be to the noted one to count as it. The note is
 * taken BEFORE setSelection (see useTransientNav), which then lands the edges
 * on the sample grid — under a sample away, far inside this.
 */
const NAV_TOLERANCE_S = 5e-4

/**
 * The slice "Play slice" last selected, so pressing it again replays that
 * slice. Cleared by Prev / Next / Extend, which mean "somewhere else now".
 *
 * ⚠ WITHOUT IT A SECOND PRESS PLAYED THE NEXT SLICE. Playback leaves the
 * playhead at the slice's end, which is the next slice's start, and the
 * button reads the slice from the playhead.
 */
let playedSlice = null
export function notePlayedSlice(span) { playedSlice = span ? { start: span.start, end: span.end } : null }
export function playedSliceFor(selection) {
  if (!selection || !playedSlice) return null
  return Math.abs(selection.start - playedSlice.start) < NAV_TOLERANCE_S
    && Math.abs(selection.end - playedSlice.end) < NAV_TOLERANCE_S ? playedSlice : null
}

/**
 * What the hits made of each file the last time its slices matched them:
 * `{ span, spans, ids }` by document id — the scan in timeline seconds,
 * BEFORE any snapping, and the ids of the slices it marked.
 *
 * ⚠ A SLICE EDITED BY HAND IS NOT A HIT THAT MOVED. The panel asked only
 * whether Re-slice would change anything, so shortening one slice printed
 * "The hits have changed" — they had not; the user had changed a range. With
 * this the two are told apart: the hits have changed when a scan now gives
 * other slices than it did when they were marked, and not otherwise.
 *
 * ⚠ THE IDS ARE WHAT TELL AN EDIT FROM AN UNDO. A dragged edge keeps its
 * marker's id; undoing a Re-slice brings back slices this scan never marked.
 * Without them that undo read as "with your changes" — the scan still
 * matched, and the markers merely differed.
 *
 * Kept for the visit only. Without an entry (a reload, slices imported from
 * labels) the panel falls back to the old question.
 */
export const sliceBaselines = reactive(new Map())

export function noteSliceBaseline(docId, span, spans, ids = []) {
  if (!docId || !span) return
  sliceBaselines.set(docId, {
    span: { start: span.start, end: span.end },
    spans: spans.map(s => ({ start: s.start, end: s.end })),
    ids: new Set(ids),
  })
}

/**
 * Whether a scan of `span` giving `spans` is the one last marked on `docId`,
 * and every slice standing (`ids`) is one that scan marked.
 */
export function matchesSliceBaseline(docId, span, spans, ids = []) {
  const base = sliceBaselines.get(docId)
  if (!base || !span) return false
  const same = (a, b) => Math.abs(a - b) < NAV_TOLERANCE_S
  return same(base.span.start, span.start) && same(base.span.end, span.end)
    && base.spans.length === spans.length
    && base.spans.every((b, i) => same(b.start, spans[i].start) && same(b.end, spans[i].end))
    && ids.every(id => base.ids.has(id))
}
