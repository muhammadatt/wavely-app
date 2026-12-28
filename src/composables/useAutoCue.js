import { afterAudio } from '../audio/regionAudio.js'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { requestPlayback } from '../ui/transportBus.js'
import {
  SILENCE_TRIM_DEFAULTS, SILENCE_TRIM_LIMITS, centerCuts, detectorSettingsFor, normalizeSilenceTrim,
} from '../audio/silenceTrim.js'
import { resetSilenceTrimSettings, silenceTrimSettings } from './silenceTrimSettings.js'

import { useEditorState } from './useEditorState.js'
import {
  isHeardSelection, noteHeardSelection, silencePreview, silenceIndex, silences,
} from './silencePreview.js'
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
/**
 * What the last scan found — MODULE-LEVEL, so it outlives the panel.
 *
 * ⚠ IT USED TO LIVE INSIDE useAutoCue(), which is per call, so closing the
 * rail and opening it again threw the found silences away and the user had
 * to scan again to get back to where they were. `scannedSegments` is the
 * timeline they were found on: anything else on screen and they are stale
 * (see the watch at the foot of the composable, and the check on entry that
 * covers edits made while no panel was open to watch).
 */
const lastScan = ref(null)

/**
 * What Remove Silences last found — ITS OWN record, not `lastScan`.
 *
 * ⚠ THE TWO TOOLS SHARED ONE. A phrase scan in Markers overwrote it without
 * the silence figures while the cuts stayed shaded, so Remove Silences read
 * "0 ms in all", offered "Find silences" over a result, and stopped
 * re-finding when a control moved.
 */
const silenceScan = ref(null)

/** How long Remove Silences' settings must rest before it finds again, ms. */
const RESCAN_REST_MS = 250
let scannedSegments = null

function forgetSilences() {
  silences.value = []
  silenceIndex.value = -1
  silenceScan.value = null
  noteHeardSelection(null)
}

function forgetScan() {
  forgetSilences()
  lastScan.value = null
  scannedSegments = null
}

export function useAutoCue() {
  const {
    state, hasFile, totalDuration, hasSelection,
    addPhraseRanges, setSelection, setPlayhead, showToast,
    performDeleteSpans, pinActiveDocument, editBlockedByProcessing,
  } = useEditorState()

  const scanning = ref(false)
  // True while Find silences is running, first run included.
  let findingSilences = false
  // The held scan belongs to one timeline. An edit, or a switch of file,
  // while no panel was mounted to watch leaves it pointing somewhere else.
  if (scannedSegments && scannedSegments !== state.segments) forgetScan()

  const settings = phraseSettings
  const limits = PHRASE_LIMITS
  const isDefaultSettings = computed(() =>
    Object.keys(PHRASE_DEFAULTS).every(k => settings[k] === PHRASE_DEFAULTS[k]))

  /** The span a scan covers: the selection, else the whole file. */
  const scanSpan = computed(() => {
    if (!hasFile.value || totalDuration.value <= 0) return null
    const sel = state.selection
    const whole = { start: 0, end: totalDuration.value }
    // A selection Hear made is one cut being played, not a region to scan:
    // scan what the result on screen covered instead.
    if (isHeardSelection(sel)) return silenceScan.value?.span ?? whole
    return sel ? { start: sel.start, end: sel.end } : whole
  })

  /**
   * Scan `scanSpan` and hand back the phrases in TIMELINE seconds.
   *
   * ⚠ The worker measures a rendered region and reports in region-local
   * seconds, so every span is offset by the region's start before it leaves
   * here. Forgetting that would put every range at the top of the file
   * whenever the user had scrolled in and selected a passage.
   */
  async function scan({ withLevels = false, what = 'That scan', detector = null } = {}) {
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
      { ...normalizePhraseSettings(detector ?? settings), withLevels },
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

  /** Keep what a phrase scan found, so the panel can report it. */
  function noteScan(found) {
    lastScan.value = { count: found.phrases.length, span: found.span }
    scannedSegments = state.segments
  }

  /**
   * Keep what Remove Silences found. `silences` holds the CUTS — the middle
   * of each long silence — because that is what is shaded, heard and deleted.
   */
  function noteSilences(found, trim) {
    const cuts = centerCuts(found.silences, trim.maxSilenceS)
    silenceScan.value = {
      span: found.span,
      silences: cuts.length,
      silentSeconds: cuts.reduce((a, g) => a + (g.end - g.start), 0),
      maxSilenceS: trim.maxSilenceS,
    }
    silences.value = cuts
    silenceIndex.value = -1
    scannedSegments = state.segments
    return cuts
  }

  /**
   * Scan without marking anything, so the result can be looked at first.
   *
   * This is the step TwistedWave takes on opening its detector, and the one
   * we did not have: every path here used to end in a commit.
   */
  function findSilences({ quiet = false } = {}) {
    return guarded(async () => {
      // The settings as they are NOW; a change mid-scan re-scans (below).
      const trim = normalizeSilenceTrim(silenceTrimSettings)
      findingSilences = true
      let found
      try {
        found = await scan({ what: 'Find silences', detector: detectorSettingsFor(trim) })
      } finally {
        findingSilences = false
      }
      if (!found) return null
      const cuts = noteSilences(found, trim)
      if (!cuts.length && !quiet) showToast('No silence that long — lower Maximum silence or raise Threshold')
      return found
    })
  }

  /** Measure the recording and set Threshold just above its noise floor. */
  function findThreshold() {
    return guarded(async () => {
      const found = await scan({ withLevels: true, what: 'Set threshold from audio' })
      if (!found) return null
      if (!found.levels) {
        showToast('That selection is silent — nothing to measure')
        return null
      }
      silenceTrimSettings.thresholdDb = found.levels.silenceDb
      showToast(found.levels.unclear
        ? 'No clear pause found — check the threshold by ear'
        : `Threshold set to ${found.levels.silenceDb} dB`)
      return found.levels
    })
  }

  /**
   * Select the next or previous silence AND PLAY IT.
   *
   * ⚠ THE BUTTON SAYS "HEAR" AND USED TO ONLY SELECT, with a line under it
   * reading "Playing silence 1 of 5 — press Play": a label that claimed one
   * thing and asked for another. It plays from the silence's start, as a
   * range's ▶ does (see auditionRange in useMarkers.js for why the playhead
   * is moved first and a plain Play is asked for).
   */
  function stepSilence(dir) {
    const list = silences.value
    if (!list.length) return null
    const n = list.length
    const i = silenceIndex.value < 0
      ? (dir > 0 ? 0 : n - 1)
      : (silenceIndex.value + dir + n) % n
    silenceIndex.value = i
    setSelection(list[i].start, list[i].end)
    // As the selection landed (it is put on the sample grid), so the next
    // scan knows it for Hear's and not a region the user chose.
    noteHeardSelection(state.selection)
    setPlayhead(list[i].start)
    requestPlayback()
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
    // Usually done at once; a promise when audio at a cut's edge had to load.
    return afterAudio(performDeleteSpans(
      silences.value, mark ? 'delete silences and mark' : 'delete silences', { mark }), (result) => {
      if (!result) return null
      forgetScan()
      showToast(`Cut ${result.seconds.toFixed(1)} s from ${result.removed} silence${result.removed === 1 ? '' : 's'}`)
      return result
    })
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
  // Sync, so the scan is dropped AT the edit: the state is shared across
  // every caller now, and a deferred flush could clear a scan made after it.
  watch(() => state.segments, forgetScan, { flush: 'sync' })

  /**
   * Shade the found silences on the waveform for as long as the calling
   * component lives. Call once from the Remove Silences panel's setup.
   */
  function showOnWaveform() {
    silencePreview.active = true
    // Once there is a result on screen, the shading follows the two controls:
    // a change re-finds after a short rest, so Threshold and Maximum silence
    // are set by looking. Before the first Find nothing scans by itself.
    let timer = null
    const stop = watch(
      () => [silenceTrimSettings.thresholdDb, silenceTrimSettings.maxSilenceS],
      () => {
        // A change DURING the first Find counts too: that scan publishes cuts
        // for the settings it started with, and Trim would act on them.
        if (!silenceScan.value && !findingSilences) return
        clearTimeout(timer)
        const again = () => {
          // A scan already running would refuse this one; wait it out.
          if (scanning.value) { timer = setTimeout(again, RESCAN_REST_MS); return }
          findSilences({ quiet: true })
        }
        timer = setTimeout(again, RESCAN_REST_MS)
      },
    )
    onScopeDispose(() => { stop(); clearTimeout(timer); silencePreview.active = false })
  }

  const trim = silenceTrimSettings
  const isDefaultTrim = computed(() =>
    Object.keys(SILENCE_TRIM_DEFAULTS).every(k => trim[k] === SILENCE_TRIM_DEFAULTS[k]))
  function resetTrim() { resetSilenceTrimSettings() }

  /**
   * Take what was typed into Maximum silence. An empty or half-typed field
   * changes nothing: stored as it was, '' read as 0 s, and the re-find a
   * quarter second later shaded every pause whole.
   */
  function setMaxSilence(value) {
    if (value === '' || value === null) return
    const n = Number(value)
    if (!Number.isFinite(n)) return
    const { min, max } = SILENCE_TRIM_LIMITS.maxSilenceS
    silenceTrimSettings.maxSilenceS = Math.min(Math.max(n, min), max)
  }

  function resetSettings() {
    resetPhraseSettings()
    // The phrase settings only: Remove Silences keeps its own result.
    lastScan.value = null
  }

  return {
    hasFile, hasSelection,
    settings, limits, isDefaultSettings, resetSettings,
    scanning, lastScan, silenceScan, scanSpan,
    silences, silenceIndex,
    findPhrasesAndMark, trimSelectionToPhrase, findLevels,
    findSilences, stepSilence, deleteSilences, showOnWaveform,
    trim, trimLimits: SILENCE_TRIM_LIMITS, isDefaultTrim, resetTrim, findThreshold, setMaxSilence,
  }
}
