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
