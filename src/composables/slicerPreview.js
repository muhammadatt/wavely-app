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
  hits: [],
})

export function clearSlicerPreview() {
  slicerPreview.active = false
  slicerPreview.scanning = false
  slicerPreview.ready = false
  slicerPreview.hits = []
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
  return Math.abs(selection.start - navSelection.start) < 1e-6
    && Math.abs(selection.end - navSelection.end) < 1e-6
}
