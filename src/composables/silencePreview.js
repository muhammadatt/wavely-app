/**
 * The silences the last scan found, and whether the waveform should show them.
 *
 * Its own module, as slicerPreview.js is, because two things read it and
 * neither should import the other: `useAutoCue` fills it in, and the waveform
 * draws it.
 *
 * ⚠ FOUND SILENCES WERE INVISIBLE (owner, December 2026): Find silences
 * printed a count and the waveform showed nothing, so the only way to see
 * where they were was to step through them one at a time. TwistedWave selects
 * everything its detector finds; our selection is one range, so each silence
 * is SHADED on the waveform instead while the Remove Silences panel is open.
 *
 * ⚠ SHADING, NOT MARKERS. Marker ranges would be real objects: listed in
 * Markers, written out by Export ranges, in the undo history, and left behind
 * pointing at the wrong audio once the silences are deleted. These are a
 * picture of what Delete would take, and go when the panel closes.
 *
 * `silences` are TIMELINE seconds, `{ start, end }`.
 */
import { reactive, ref } from 'vue'

export const silences = ref([])
/** The silence Hear last played, or −1. */
export const silenceIndex = ref(-1)

/**
 * The selection Hear made, so a scan can tell it from a region the user chose.
 *
 * ⚠ HEAR SELECTS THE CUT IT PLAYS, AND A SCAN COVERS THE SELECTION. Without
 * this, moving Threshold or pressing Find again after a Hear scanned that one
 * cut and every other shaded silence vanished. The Beat Slicer keeps the same
 * note for Play (navSelection in slicerPreview.js).
 */
const HEARD_TOLERANCE_S = 5e-4
let heard = null
export function noteHeardSelection(span) {
  heard = span ? { start: span.start, end: span.end } : null
}
export function isHeardSelection(selection) {
  if (!selection || !heard) return false
  return Math.abs(selection.start - heard.start) < HEARD_TOLERANCE_S
    && Math.abs(selection.end - heard.end) < HEARD_TOLERANCE_S
}

export const silencePreview = reactive({
  /** True while the Remove Silences panel is showing. */
  active: false,
})
