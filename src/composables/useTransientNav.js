import { computed, ref } from 'vue'

import { useEditorState } from './useEditorState.js'
import { findRegionTransients } from '../audio/processing.js'
import { normalizeTransientSettings } from '../audio/dsp/transientDetect.js'
import { slicerSettings } from './slicerSettings.js'
import { extendTarget, stepTarget } from '../audio/transientNav.js'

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

export function useTransientNav() {
  const { state, hasFile, totalDuration, setPlayhead, setSelection, showToast } = useEditorState()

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
        return []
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
    const list = await ensureHits()
    const at = stepTarget(list, state.playhead, dir, totalDuration.value)
    if (at === null) return null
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
    const list = await ensureHits()
    const next = extendTarget(list, {
      selection: state.selection, playhead: state.playhead, dir, duration: totalDuration.value,
    })
    if (!next) return null
    setSelection(next.start, next.end)
    return next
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
  }
}
