import { computed, ref, watch } from 'vue'

import { useEditorState } from './useEditorState.js'
import { phraseSettings, resetPhraseSettings } from './phraseSettings.js'
import { findRegionPhrases } from '../audio/processing.js'
import {
  PHRASE_DEFAULTS, PHRASE_LIMITS, gapsBetween, phraseBounds, normalizePhraseSettings,
} from '../audio/dsp/phraseDetect.js'

/**
 * Auto-Cue: find the spoken phrases in a selection and mark them.
 *
 * Cool Edit Pro's Edit > Auto-Cue (manual p. 76), less one command. Of its
 * three, we build two:
 *
 *   - Find Phrases and Mark      → `findPhrasesAndMark`
 *   - Adjust Selection to Phrase → `trimSelectionToPhrase`
 *   - Find Beats and Mark        → superseded, not reproduced. It is a
 *     SEPARATE detector: its settings are Decibel Rise (dB) and Rise Time
 *     (ms), i.e. a rise detector, not the silence/valid pair above (owner,
 *     December 2026).
 *
 *     ⚠ AN EARLIER NOTE HERE CLAIMED THE MANUAL SHOWS NO BEAT PARAMETER
 *     ANYWHERE AND THAT ONE SCAN COVERED BOTH. Both wrong. The scan's OCR of
 *     the manual holds no "Decibel Rise" text, but it mangles every dialog
 *     SCREENSHOT — the silence level itself comes through as "Signal is below
 *     |B dB" — so absence there was never evidence, and it was reported as
 *     though it were.
 *
 *     What replaces it is a real transient slicer (`dsp/transientDetect.js`),
 *     which is strictly more capable than a rise detector: spectral flux finds
 *     a kick under a sustained bassline, where any level- or rise-based test
 *     fails because the level never falls or jumps.
 *
 * ⚠ THE SCAN READS THE SELECTION, NOT THE FILE, and that is Cool Edit's own
 * rule: "first highlight the general region in which you wish to find phrases".
 * With nothing selected we scan the whole file rather than refusing — a
 * narrator opening a chapter and asking for its phrases means the chapter.
 */
export function useAutoCue() {
  const {
    state, hasFile, totalDuration, hasSelection,
    addPhraseRanges, setSelection, showToast,
    performDeleteSpans, pinActiveDocument, editBlockedByProcessing,
  } = useEditorState()

  const scanning = ref(false)
  /** What the last scan found, for the panel's note. Cleared by any edit. */
  const lastScan = ref(null)
  /**
   * The silences the last scan found, in timeline seconds, and which one the
   * user is listening to.
   *
   * ⚠ HELD SO THEY CAN BE HEARD BEFORE ANYTHING IS DELETED. TwistedWave
   * auto-selects what its detector found — "In order to preview the silences
   * detected, they will automatically be selected" (manual §4.7) — because
   * deleting silence on a threshold you have not checked eats word endings.
   * It can select all of them at once; our selection is a single range, so
   * instead they are stepped through one at a time with ‹ ›, which is the
   * same check made serially.
   */
  const silences = ref([])
  const silenceIndex = ref(-1)

  const settings = phraseSettings
  const limits = PHRASE_LIMITS
  const isDefaultSettings = computed(() =>
    Object.keys(PHRASE_DEFAULTS).every(k => settings[k] === PHRASE_DEFAULTS[k]))

  /** The span a scan covers: the selection, else the whole file. */
  const scanSpan = computed(() => {
    if (!hasFile.value || totalDuration.value <= 0) return null
    const sel = state.selection
    return sel ? { start: sel.start, end: sel.end } : { start: 0, end: totalDuration.value }
  })

  /**
   * Scan `scanSpan` and hand back the phrases in TIMELINE seconds.
   *
   * ⚠ The worker measures a rendered region and reports in region-local
   * seconds, so every span is offset by the region's start before it leaves
   * here. Forgetting that would put every range at the top of the file
   * whenever the user had scrolled in and selected a passage.
   */
  async function scan({ withLevels = false, what = 'That scan' } = {}) {
    // Every caller passes `what`; the default only shows if one forgets.
    const span = scanSpan.value
    if (!span) return null
    const { sampleRate, channels } = state.currentFile ?? {}
    // ⚠ PINNED HERE, NOT IN THE CALLERS. Every caller awaits this worker, and
    // file tabs stay usable while it runs — so a scan that returns after a
    // switch or an edit describes a timeline that is no longer on screen.
    // findPhrasesAndMark pinned and findSilences did not, which is how Find
    // silences could publish spans for the wrong file; Delete them would then
    // cut at those positions. Pinning the await itself covers every caller,
    // including any added later.
    const pin = pinActiveDocument(what)
    const result = await findRegionPhrases(
      state.segments, span.start, span.end,
      { ...normalizePhraseSettings(settings), withLevels },
      sampleRate, channels,
    )
    // Throws if the file was switched or edited meanwhile; `guarded` turns
    // that into a toast, and nothing is published.
    pin.check()
    const offset = p => ({ start: span.start + p.start, end: span.start + p.end })
    // The gaps are computed in REGION-LOCAL seconds and offset with the
    // phrases, so a gap can never be derived against the wrong origin.
    return {
      span,
      levels: result.levels ?? null,
      phrases: result.phrases.map(offset),
      silences: gapsBetween(result.phrases, span.end - span.start).map(offset),
    }
  }

  /**
   * Run `work`, keeping the panel's buttons disabled and turning a cancelled
   * or failed scan into a toast rather than an unhandled rejection.
   */
  async function guarded(work) {
    if (!hasFile.value || totalDuration.value <= 0) return null
    if (scanning.value) return null
    if (editBlockedByProcessing()) return null
    scanning.value = true
    try {
      return await work()
    } catch (err) {
      if (!err?.cancelled) showToast(err?.message ?? 'The phrase scan failed')
      return null
    } finally {
      scanning.value = false
    }
  }

  /** Cool Edit's "Find Phrases and Mark" (p. 76). */
  function findPhrasesAndMark() {
    return guarded(async () => {
      // ⚠ Pinned: the scan awaits a worker, and file tabs stay usable while it
      // runs, so without this the ranges would land on whatever file is active
      // when it returns. A marker commit is cheap but it is still an edit to a
      // document, and the rule is every one of them.
      const pin = pinActiveDocument('Find phrases')
      const found = await scan({ what: 'Find phrases' })
      if (!found) return null
      pin.check()
      noteScan(found)
      if (!found.phrases.length) {
        showToast('No phrases found — try a lower Silence level')
        return 0
      }
      const added = addPhraseRanges(found.phrases)
      if (added === 0) {
        showToast(`Those ${found.phrases.length} phrases are already marked`)
      } else {
        const skipped = found.phrases.length - added
        showToast(skipped
          ? `Marked ${added} phrases, ${skipped} already there`
          : `Marked ${added} phrase${added === 1 ? '' : 's'}`)
      }
      return added
    })
  }

  /**
   * Cool Edit's "Adjust Selection to Phrase" (p. 76): the selection pulled in
   * past leading and trailing silence. "Nothing is added to the Cue List", so
   * this records no undo step — a selection is not an edit.
   */
  function trimSelectionToPhrase() {
    return guarded(async () => {
      if (!hasSelection.value) {
        showToast('Select some audio first')
        return null
      }
      const pin = pinActiveDocument('Trim to phrase')
      const found = await scan({ what: 'Trim to phrase' })
      if (!found) return null
      pin.check()
      const bounds = phraseBounds(found.phrases)
      if (!bounds) {
        showToast('No audio found in the selection')
        return null
      }
      setSelection(bounds.start, bounds.end)
      return bounds
    })
  }

  /**
   * Cool Edit's Find Levels (pp. 74, 77): scan and fill the fields in.
   *
   * It scans WITH the suggestion in the same pass, so the phrase count the
   * panel reports is the count those levels actually produce — the user sees
   * the consequence of accepting them, not just the numbers.
   */
  function findLevels() {
    return guarded(async () => {
      const found = await scan({ withLevels: true, what: 'Set levels from audio' })
      if (!found) return null
      if (!found.levels) {
        showToast('That selection is silent — nothing to measure')
        return null
      }
      settings.silenceDb = found.levels.silenceDb
      settings.validDb = found.levels.validDb
      noteScan(found)
      showToast(found.levels.unclear
        ? 'No clear pause found — check the levels by ear'
        : `Levels set from the audio — ${found.phrases.length} phrase${found.phrases.length === 1 ? '' : 's'}`)
      return found.levels
    })
  }

  /** Keep what a scan found, so the panel can report and audition it. */
  function noteScan(found) {
    lastScan.value = {
      count: found.phrases.length,
      span: found.span,
      silences: found.silences.length,
      silentSeconds: found.silences.reduce((a, g) => a + (g.end - g.start), 0),
    }
    silences.value = found.silences
    silenceIndex.value = -1
  }

  /**
   * Scan without marking anything, so the result can be looked at first.
   *
   * This is the step TwistedWave takes on opening its detector, and the one
   * we did not have: every path here used to end in a commit.
   */
  function findSilences() {
    return guarded(async () => {
      const found = await scan({ what: 'Find silences' })
      if (!found) return null
      noteScan(found)
      if (!found.silences.length) showToast('No silences found at these levels')
      return found
    })
  }

  /** Select the next or previous silence, so it can be played. */
  function stepSilence(dir) {
    const list = silences.value
    if (!list.length) return null
    const n = list.length
    const i = silenceIndex.value < 0
      ? (dir > 0 ? 0 : n - 1)
      : (silenceIndex.value + dir + n) % n
    silenceIndex.value = i
    setSelection(list[i].start, list[i].end)
    return list[i]
  }

  /**
   * TwistedWave's "Delete Silences" and "Delete Silences and Mark" (§4.7).
   *
   * It deletes WHAT THE PANEL IS SHOWING rather than re-scanning: the counts
   * the user just checked are the spans that go, so a settings change made
   * after the scan cannot quietly delete something else.
   */
  function deleteSilences({ mark = false } = {}) {
    if (!silences.value.length) {
      showToast('Find the silences first')
      return null
    }
    if (editBlockedByProcessing()) return null
    const result = performDeleteSpans(
      silences.value, mark ? 'delete silences and mark' : 'delete silences', { mark })
    if (!result) return null
    silences.value = []
    silenceIndex.value = -1
    lastScan.value = null
    showToast(`Removed ${result.removed} silence${result.removed === 1 ? '' : 's'}`
      + ` — ${result.seconds.toFixed(1)} s`)
    return result
  }

  /**
   * ⚠ A SCAN IS ONLY TRUE OF THE TIMELINE IT RAN ON. `silences` holds absolute
   * timeline seconds, and this rail is not modal — the waveform stays live, so
   * a cut between Find silences and Delete them left the panel showing counts
   * for coordinates that had moved. Deleting them then took out speech and
   * reported success (measured: a 10 s file cut to 2 s first came out at
   * 3.51 s instead of ~4.5 s).
   *
   * ⚠ ON THE SEGMENTS, NOT THE REVISION. The revision counts marker commits
   * too, and marking phrases moves no audio — keying on it would throw the
   * scan away the moment its own results were marked. Every timeline edit
   * assigns a new `segments` array; nothing else does.
   */
  watch(() => state.segments, () => {
    silences.value = []
    silenceIndex.value = -1
    lastScan.value = null
  })

  function resetSettings() {
    resetPhraseSettings()
    lastScan.value = null
    silences.value = []
    silenceIndex.value = -1
  }

  return {
    hasFile, hasSelection,
    settings, limits, isDefaultSettings, resetSettings,
    scanning, lastScan, scanSpan,
    silences, silenceIndex,
    findPhrasesAndMark, trimSelectionToPhrase, findLevels,
    findSilences, stepSilence, deleteSilences,
  }
}
