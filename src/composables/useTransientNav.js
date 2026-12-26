import { computed, ref } from 'vue'

import { useEditorState } from './useEditorState.js'
import { findRegionTransients } from '../audio/processing.js'
import { normalizeTransientSettings } from '../audio/dsp/transientDetect.js'
import { slicerSettings } from './slicerSettings.js'
import { noteNavSelection, notePlayedSlice, playedSliceFor } from './slicerPreview.js'
import { extendTarget, markedSliceAt, sliceAround, stepTarget } from '../audio/transientNav.js'
import { requestPlayback } from '../ui/transportBus.js'

/**
 * Stepping through a file by its hits — TwistedWave's "Move Cursor to
 * Transient" (manual §4.8), which is how you work through a loop without
 * pointing at anything.
 *
 * ⚠ NOT BOUND TO TAB, WHICH IS WHAT TWISTEDWAVE USES. Tab is focus navigation
 * in a browser: the tab row runs a roving tabindex, every panel is full of
 * inputs, and a keyboard user entering the app presses Tab first. Taking it
 * globally would lock them out of the UI, and taking it only when nothing is
 * focused takes exactly the press that lets them in. So `]` and `[` step, and
 * `}` and `{` extend the selection — free keys, next to each other, and
 * shown on the Beat Slicer's buttons so they are findable.
 *
 * ⚠ IT MARKS NOTHING. Navigation is not slicing: the whole point is to move
 * and listen without leaving 60 ranges behind. The detector and its settings
 * are the Beat Slicer's, so the hits you step through are the slices you would
 * get — one calibration, not two.
 */

/** Hits found for one document version at one setting. */
let cache = null
let pending = null
/** The marked slice Play last played, so a replay follows an edit to it. */
let playedMarkerId = null

/**
 * Whether a pin still describes the live document.
 *
 * `pin.check()` throws, which is right for an apply — the toast explains why
 * nothing was committed. Navigation is different: moving the playhead is not
 * an edit, and a file switch mid-scan is not worth a toast, so the answer
 * wanted here is a quiet boolean.
 */
function documentStillPinned(pin) {
  try { pin.check(); return true } catch { return false }
}

export function useTransientNav() {
  const {
    state, hasFile, totalDuration, setPlayhead, setSelection, showToast,
    pinActiveDocument,
  } = useEditorState()

  const finding = ref(false)
  const hits = ref([])

  // The revision alone is enough: it is monotonic ACROSS DOCUMENTS, so a
  // number identifies one timeline state for the life of the session and a
  // cache entry can never be read against another file.
  const key = () => JSON.stringify([
    state.revision, normalizeTransientSettings(slicerSettings),
  ])

  /**
   * The whole file's hits, scanned once per document version and setting.
   *
   * ⚠ WHOLE FILE, NOT THE SELECTION, unlike the Beat Slicer's own scan: you
   * navigate to get somewhere you are not, and a scan bounded by the selection
   * could never take you out of it.
   */
  async function ensureHits() {
    const k = key()
    if (cache?.key === k) { hits.value = cache.hits; return cache.hits }
    if (pending?.key === k) return pending.promise

    const promise = (async () => {
      finding.value = true
      try {
        const { transients } = await findRegionTransients(
          state.segments, 0, totalDuration.value,
          normalizeTransientSettings(slicerSettings),
          state.currentFile?.sampleRate, state.currentFile?.channels,
        )
        cache = { key: k, hits: transients }
        hits.value = transients
        return transients
      } catch (err) {
        if (!err?.cancelled) showToast(err?.message ?? 'Could not find the hits')
        // ⚠ NOT []. An empty list is a real answer — a file with no hits —
        // and stepTarget treats the ends of the file as stops, so returning
        // [] for a FAILED scan jumped the playhead to the end of the file.
        // null says "no answer", and the callers do nothing with it.
        return null
      } finally {
        finding.value = false
        if (pending?.key === k) pending = null
      }
    })()
    pending = { key: k, promise }
    return promise
  }

  /** Move the playhead to the next or previous hit. */
  async function step(dir) {
    if (!hasFile.value || totalDuration.value <= 0) return null
    // ⚠ Pinned: the scan is an await and the file can be switched or edited
    // while it runs, which would apply one timeline's hits to another.
    const pin = pinActiveDocument('Go to hit')
    const list = await ensureHits()
    if (!list || !documentStillPinned(pin)) return null
    // After Play, the playhead rests at the played slice's END — which is the
    // next slice's start — so stepping from it skipped a slice. Step from the
    // played slice's start instead: Next is then the slice after it.
    const from = playedSliceFor(state.selection)?.start ?? state.playhead
    const at = stepTarget(list, from, dir, totalDuration.value)
    if (at === null) return null
    notePlayedSlice(null)
    setPlayhead(at)
    return at
  }

  /**
   * Extend the selection from the playhead to the next or previous hit —
   * TwistedWave's Shift-Tab, which is how a single slice gets selected so it
   * can be heard or cut.
   */
  async function extend(dir) {
    if (!hasFile.value || totalDuration.value <= 0) return null
    const pin = pinActiveDocument('Extend to hit')
    const list = await ensureHits()
    if (!list || !documentStillPinned(pin)) return null
    const next = extendTarget(list, {
      selection: state.selection, playhead: state.playhead, dir, duration: totalDuration.value,
    })
    if (!next) return null
    // ⚠ NOTED BEFORE THE SELECTION IS SET, not after: the slicer's preview
    // reads the selection as soon as it changes, and noted afterwards it saw
    // a selection it did not know for a moment — so every press re-scanned
    // and the panel flashed "Looking for hits…".
    noteNavSelection(next)
    notePlayedSlice(null)
    setSelection(next.start, next.end)
    return next
  }

  /**
   * Select the slice the playhead is in — from the hit at or before it to the
   * next one, or the marked slice there once slices are marked — and play it
   * from its start. The panel's "Play slice": the way
   * to hear one hit without marking anything or reaching for the waveform.
   */
  async function playSlice() {
    if (!hasFile.value || totalDuration.value <= 0) return null
    const pin = pinActiveDocument('Play slice')
    const list = await ensureHits()
    if (!list || !documentStillPinned(pin)) return null
    // Pressed again on the slice it last played: play that one again.
    const replay = playedSliceFor(state.selection)
    // A marked slice is played at the length it has NOW — on a replay, the
    // same marker wherever its edges have been dragged since.
    const marked = (replay && state.markers?.find(m => m.id === playedMarkerId && m.end != null))
      || markedSliceAt(state.markers, replay?.start ?? state.playhead)
    const found = marked ?? replay ?? sliceAround(list, state.playhead, totalDuration.value)
    if (!found) return null
    const slice = { start: found.start, end: found.end }
    playedMarkerId = marked?.id ?? null
    noteNavSelection(slice)
    notePlayedSlice(slice)
    setSelection(slice.start, slice.end)
    setPlayhead(slice.start)
    requestPlayback()
    return slice
  }

  return {
    hasFile,
    finding,
    hitCount: computed(() => hits.value.length),
    ensureHits,
    nextHit: () => step(1),
    prevHit: () => step(-1),
    extendToNextHit: () => extend(1),
    extendToPrevHit: () => extend(-1),
    playSlice,
  }
}
