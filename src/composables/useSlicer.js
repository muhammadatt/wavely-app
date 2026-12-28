import { computed, onScopeDispose, ref, watch } from 'vue'

import { useEditorState } from './useEditorState.js'
import { findRegionTransients } from '../audio/processing.js'
import {
  TRANSIENT_DEFAULTS, TRANSIENT_LIMITS, normalizeTransientSettings, sliceSpans,
} from '../audio/dsp/transientDetect.js'
import { resetSlicerSettings, slicerSettings } from './slicerSettings.js'
import {
  clearSlicerPreview, isNavSelection, matchesSliceBaseline, noteSliceBaseline, slicerPreview,
} from './slicerPreview.js'
import { estimateTempo } from '../audio/tempoEstimate.js'
import { isSlice, MARKER_EPSILON } from '../audio/markers.js'

/** How long the settings must rest before the preview re-scans, ms. */
const PREVIEW_DEBOUNCE_MS = 200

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
export function useSlicer() {
  const {
    state, appState, hasFile, totalDuration,
    replaceSliceRanges, sliceRangesWouldChange, showToast, pinActiveDocument, editBlockedByProcessing,
  } = useEditorState()

  const scanning = ref(false)
  // The region the user last selected themselves, and the timeline it was on.
  let chosen = null

  const settings = slicerSettings
  const limits = TRANSIENT_LIMITS
  const isDefaultSettings = computed(() =>
    Object.keys(TRANSIENT_DEFAULTS).every(k => settings[k] === TRANSIENT_DEFAULTS[k]))

  /** The selection, else the whole file — the rule the phrase scan uses, less one case. */
  const scanSpan = computed(() => {
    if (!hasFile.value || totalDuration.value <= 0) return null
    const sel = state.selection
    const whole = { start: 0, end: totalDuration.value }
    // A selection made by Play / the { } keys is not a region to slice — see
    // navSelection in slicerPreview.js. The region chosen BEFORE it still is:
    // falling back to the whole file let Re-slice replace slices outside the
    // passage the user had selected.
    if (sel && isNavSelection(sel)) {
      return chosen && chosen.segments === state.segments ? chosen.span : whole
    }
    const span = sel ? { start: sel.start, end: sel.end } : whole
    chosen = sel ? { segments: state.segments, span } : null
    return span
  })

  /**
   * Scan and mark. One undo step.
   *
   * ⚠ A RE-SCAN REPLACES THE SLICER'S OWN EARLIER SLICES in the scanned span
   * (`replaceSliceRanges`). It used to add, skipping only identical ranges,
   * so changing Sensitivity and slicing again stacked the new slices over the
   * old ones. Hand-made and phrase ranges are never touched.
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
        const pin = pinActiveDocument('Slice at hits')
        const span = scanSpan.value
        const { sampleRate, channels } = state.currentFile ?? {}
        const { slices } = await findRegionTransients(
          state.segments, span.start, span.end,
          normalizeTransientSettings(settings), sampleRate, channels,
          // Its own owner, as the preview has: on the default one, Prev, Next
          // or Play pressed mid-scan cancelled the commit without a word.
          { owner: 'commit' },
        )
        pin.check()
        // Region-local → timeline, as the phrase scan does.
        const spans = slices.map(s => ({
          start: span.start + s.start,
          end: span.start + s.end,
        }))
        // Nothing to cut — unless earlier slices are standing here, which a
        // re-slice must still clear away (one slice, the span, replaces them).
        if (spans.length <= 1 && !slicedHere.value.length) {
          showToast('No hits found — try raising Sensitivity')
          return 0
        }
        const result = replaceSliceRanges(spans, span, 'slice at hits')
        if (!result) return null
        const n = spans.length
        if (!result.added && !result.removed) showToast(`Those ${n} slices are already marked`)
        else if (result.removed) showToast(`Replaced ${result.removed} slice${result.removed === 1 ? '' : 's'} — ${n} now`)
        else showToast(`Marked ${result.added} slice${result.added === 1 ? '' : 's'}`)
        return result.added
      } catch (err) {
        if (!err?.cancelled) showToast(err?.message ?? 'The slice scan failed')
        return null
      } finally {
        scanning.value = false
      }
    })()
  }

  /**
   * Show, on the waveform, where a slice would cut — for as long as the
   * calling component lives. Call once from the panel's setup.
   *
   * ⚠ SLICING WAS BLIND. Sensitivity had no feedback until ranges were
   * committed, so tuning it was slice → look → undo → nudge → slice. The
   * Silences card already finds before it commits; this is the same check,
   * made continuously: the hit lines move as the slider does, and the button
   * commits what is on screen.
   *
   * It re-scans when the audio, the span or a setting changes — NOT when the
   * markers do, so committing the slices does not scan again. Its worker job
   * has its own owner, so it neither cancels nor is cancelled by the commit
   * scan or hit navigation.
   */
  function watchPreview() {
    let timer = null
    let seq = 0
    slicerPreview.active = true

    async function run() {
      const my = ++seq
      const span = scanSpan.value
      if (!span) {
        slicerPreview.hits = []
        slicerPreview.cuts = []
        slicerPreview.ready = false
        slicerPreview.failed = false
        slicerPreview.scanning = false
        return
      }
      const segments = state.segments
      const { sampleRate, channels } = state.currentFile ?? {}
      slicerPreview.scanning = true
      try {
        const { transients } = await findRegionTransients(
          segments, span.start, span.end,
          normalizeTransientSettings(settings), sampleRate, channels,
          { owner: 'preview' },
        )
        // Stale if anything moved meanwhile; the watcher has already queued
        // the scan that replaces this one.
        if (my !== seq || segments !== state.segments) return
        slicerPreview.hits = transients.map(t => span.start + t)
        // The lines drawn are where a slice would CUT, which is not every
        // hit: one closer to the end than the shortest slice is absorbed.
        slicerPreview.cuts = sliceSpans(transients, span.end - span.start, normalizeTransientSettings(settings))
          .map(s => span.start + s.start)
          .filter(t => t - span.start > MARKER_EPSILON)
        slicerPreview.ready = true
        slicerPreview.failed = false
      } catch (err) {
        // Superseded or failed: a preview says nothing rather than toasting.
        if (my === seq) {
          slicerPreview.hits = []
          slicerPreview.cuts = []
          slicerPreview.ready = false
          slicerPreview.failed = !err?.cancelled
        }
      } finally {
        if (my === seq) slicerPreview.scanning = false
      }
    }

    watch(
      () => [state.segments, scanSpan.value?.start, scanSpan.value?.end,
        settings.sensitivity, settings.minSliceMs],
      () => {
        // What is drawn no longer describes what a slice would do.
        slicerPreview.ready = false
        // Now, not when the next scan starts: a scan still in flight could
        // land inside the wait below and publish hits for the old settings.
        seq++
        slicerPreview.scanning = true
        clearTimeout(timer)
        timer = setTimeout(run, PREVIEW_DEBOUNCE_MS)
      },
      { immediate: true },
    )

    // Remember what the hits gave whenever the marked slices are exactly
    // that, so a later hand edit can be told from hits that moved.
    watch(
      () => (sliceState.value === 'current' && slicerPreview.ready && slicedHere.value.length
        ? expectedSpans.value : null),
      (spans) => {
        if (spans) {
          noteSliceBaseline(appState.activeDocumentId, scanSpan.value, spans,
            slicedHere.value.map(m => m.id))
        }
      },
      { immediate: true },
    )
    // Play reads this: out-of-date slices are not what it should audition.
    watch(sliceState, (s) => { slicerPreview.stale = s === 'stale' }, { immediate: true })

    onScopeDispose(() => {
      clearTimeout(timer)
      seq++
      clearSlicerPreview()
    })
  }

  /**
   * A rough tempo from the previewed hits, or null when they sit on no grid.
   * A check on the detection, not a measurement: evenly spaced hits at a
   * believable tempo mean Sensitivity is about right.
   */
  const tempo = computed(() => (slicerPreview.ready ? estimateTempo(slicerPreview.hits) : null))

  /** The slicer's own slices inside the span a scan would cover. */
  const slicedHere = computed(() => {
    const span = scanSpan.value
    if (!span) return []
    return (state.markers ?? []).filter(m => isSlice(m)
      && m.start >= span.start - MARKER_EPSILON && m.end <= span.end + MARKER_EPSILON)
  })

  /** The slices a slice would make now, region-local; [] until a scan lands. */
  const expectedSlices = computed(() => {
    const span = scanSpan.value
    if (!span || !slicerPreview.ready) return []
    return sliceSpans(
      slicerPreview.hits.map(t => t - span.start), span.end - span.start,
      normalizeTransientSettings(settings),
    )
  })

  /** What a slice would mark now, in timeline seconds; [] until a scan lands. */
  const expectedSpans = computed(() => {
    const span = scanSpan.value
    if (!span) return []
    return expectedSlices.value.map(e => ({ start: span.start + e.start, end: span.start + e.end }))
  })

  /**
   * Where the panel stands: nothing sliced yet (`none`), slices that are
   * what a slice would make now (`current`), slices the user has since
   * changed by hand (`edited`), or slices the hits have moved away from
   * (`stale`) — after a Sensitivity change or an edit to the audio.
   *
   * It decides which button is the next step: Slice, then Export, then
   * Re-slice when the two disagree. While a scan is running the answer is
   * held at `current` rather than flashing `stale`.
   *
   * ⚠ IT ASKS THE COMMIT, NOT A COMPARISON OF ITS OWN: `current` means
   * Re-slice would change nothing (`sliceRangesWouldChange`). Matching hit
   * times against marked starts within 25 ms called fresh slices out of date
   * whenever an edge had snapped further to a zero crossing, and counting
   * slices never agreed once one matched a hand-made or imported range,
   * which the commit skips.
   *
   * ⚠ `edited` IS NOT `stale`: dragging one slice's edge made Re-slice a
   * change, and the panel said the hits had changed. They have changed only
   * when the scan gives other slices than it did when these were marked
   * (`sliceBaselines`); the same scan over different ranges is the user's
   * own work, and Re-slice is offered quietly, to put it back. Slices that
   * scan never marked — an undone Re-slice — are `stale`, not `edited`.
   */
  const sliceState = computed(() => {
    const made = slicedHere.value
    const span = scanSpan.value
    // A failed scan is not "up to date": Re-slice must stay available, or a
    // file whose preview cannot run has no way to slice again.
    if (slicerPreview.failed) return made.length ? 'stale' : 'none'
    if (!slicerPreview.ready || !span) return made.length ? 'current' : 'none'
    const expected = expectedSlices.value
    if (expected.length <= 1 && !made.length) return 'none'
    const spans = expectedSpans.value
    if (!sliceRangesWouldChange(spans, span)) return 'current'
    if (!made.length) return 'none'
    return matchesSliceBaseline(appState.activeDocumentId, span, spans, made.map(m => m.id))
      ? 'edited' : 'stale'
  })

  /** Every range a slice would leave standing here — imported ones included. */
  const slicedCount = computed(() => (
    sliceState.value === 'current' && !slicedHere.value.length
      ? expectedSlices.value.length : slicedHere.value.length))

  function resetSettings() {
    resetSlicerSettings()
  }

  return {
    hasFile, settings, limits, isDefaultSettings, resetSettings,
    scanning, scanSpan, sliceAtTransients,
    preview: slicerPreview, watchPreview, tempo,
    sliceState, slicedCount,
    expectedCount: computed(() => expectedSlices.value.length),
  }
}
