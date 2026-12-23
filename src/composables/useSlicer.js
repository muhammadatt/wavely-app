import { computed, reactive, ref, watch } from 'vue'

import { useEditorState } from './useEditorState.js'
import { findRegionTransients } from '../audio/processing.js'
import {
  TRANSIENT_DEFAULTS, TRANSIENT_LIMITS, normalizeTransientSettings,
} from '../audio/dsp/transientDetect.js'

/**
 * The beat slicer: find every hit and turn the gaps between them into ranges.
 *
 * This REPLACES Cool Edit Pro's "Find Beats and Mark" rather than reproducing
 * it. That command was a rise detector (Decibel Rise, Rise Time), which needs
 * the level to drop between hits; `dsp/transientDetect.js` reads the change in
 * the spectrum instead, so it also finds a kick under a sustained bassline.
 * The model is ReCycle / Slice-X: one Sensitivity control, slices that tile.
 *
 * ⚠ IT MARKS SLICES, NOT HITS. A hit is a point in time and a slice is the
 * audio from one hit to the next, and only ranges become files here — so
 * marking points would give a narrator or a producer something that cannot be
 * exported or split without a second step. The slices tile the scanned span,
 * so exporting them reproduces the loop.
 */
const KEY = 'wavely:slicer-settings'

function load() {
  try {
    return normalizeTransientSettings(JSON.parse(localStorage.getItem(KEY)) ?? {})
  } catch {
    return { ...TRANSIENT_DEFAULTS }
  }
}

// Kept per browser, like the phrase detector's fields: these describe the kind
// of material someone works on, not one file.
const slicerSettings = reactive(load())
watch(slicerSettings, (v) => {
  try { localStorage.setItem(KEY, JSON.stringify(v)) } catch { /* no storage */ }
})

export function useSlicer() {
  const {
    state, hasFile, totalDuration,
    addPhraseRanges, showToast, pinActiveDocument, editBlockedByProcessing,
  } = useEditorState()

  const scanning = ref(false)
  const lastSlice = ref(null)

  const settings = slicerSettings
  const limits = TRANSIENT_LIMITS
  const isDefaultSettings = computed(() =>
    Object.keys(TRANSIENT_DEFAULTS).every(k => settings[k] === TRANSIENT_DEFAULTS[k]))

  /** The selection, else the whole file — the same rule the phrase scan uses. */
  const scanSpan = computed(() => {
    if (!hasFile.value || totalDuration.value <= 0) return null
    const sel = state.selection
    return sel ? { start: sel.start, end: sel.end } : { start: 0, end: totalDuration.value }
  })

  /**
   * Scan and mark. One undo step, and re-running after a Sensitivity change
   * adds only what is new — `addPhraseRanges` skips ranges already there.
   */
  function sliceAtTransients() {
    if (!hasFile.value || totalDuration.value <= 0) return null
    if (scanning.value) return null
    if (editBlockedByProcessing()) return null
    scanning.value = true
    return (async () => {
      try {
        // Pinned: the scan awaits a worker and the user can change tabs while
        // it runs, so without this the ranges would land on another file.
        const pin = pinActiveDocument('Slice at transients')
        const span = scanSpan.value
        const { sampleRate, channels } = state.currentFile ?? {}
        const { transients, slices } = await findRegionTransients(
          state.segments, span.start, span.end,
          normalizeTransientSettings(settings), sampleRate, channels,
        )
        pin.check()
        // Region-local → timeline, as the phrase scan does.
        const spans = slices.map(s => ({
          start: span.start + s.start,
          end: span.start + s.end,
        }))
        lastSlice.value = { hits: transients.length, slices: spans.length }
        if (spans.length <= 1) {
          showToast('No hits found — try raising Sensitivity')
          return 0
        }
        const added = addPhraseRanges(spans, 'slice at transients')
        if (added === 0) showToast(`Those ${spans.length} slices are already marked`)
        else showToast(`Marked ${added} slice${added === 1 ? '' : 's'}`)
        return added
      } catch (err) {
        if (!err?.cancelled) showToast(err?.message ?? 'The slice scan failed')
        return null
      } finally {
        scanning.value = false
      }
    })()
  }

  function resetSettings() {
    Object.assign(settings, TRANSIENT_DEFAULTS)
    lastSlice.value = null
  }

  return {
    hasFile, settings, limits, isDefaultSettings, resetSettings,
    scanning, lastSlice, scanSpan, sliceAtTransients,
  }
}
