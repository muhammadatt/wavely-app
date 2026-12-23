import { computed, ref } from 'vue'

import { useEditorState } from './useEditorState.js'
import { phraseSettings, resetPhraseSettings } from './phraseSettings.js'
import { findRegionPhrases } from '../audio/processing.js'
import {
  PHRASE_DEFAULTS, PHRASE_LIMITS, phraseBounds, normalizePhraseSettings,
} from '../audio/dsp/phraseDetect.js'

/**
 * Auto-Cue: find the spoken phrases in a selection and mark them.
 *
 * Cool Edit Pro's Edit > Auto-Cue (manual p. 76), less one command. Of its
 * three, we build two:
 *
 *   - Find Phrases and Mark      → `findPhrasesAndMark`
 *   - Adjust Selection to Phrase → `trimSelectionToPhrase`
 *   - Find Beats and Mark        → no separate command, because there is no
 *     separate algorithm to build. The manual documents ONE Auto-Cue Settings
 *     dialog of four amplitude/duration fields, describes it as customising
 *     "the way the Auto-Cue function works", and carries no beat-specific
 *     parameter anywhere; the two commands differ in the cue TYPE they tag
 *     ("Beat Cues are just like Basic Cues, but they're specifically for
 *     marking musical beats", p. 87), and we deliberately keep one marker
 *     object rather than four cue types. Measured, `Mark phrases` finds every
 *     hit of a 120 BPM drum loop at the SPEECH defaults — a 60 ms hit with a
 *     440 ms gap clears both qualifiers — and shortening the two durations
 *     tightens it onto 16ths (`test/dsp/phraseDetect.test.js`).
 *
 *     ⚠ WHAT IT WILL NOT DO is find beats with no silence between them, such
 *     as a kick under a sustained bassline: the level never falls past the
 *     silence threshold, so no tuning separates them. That needs onset or
 *     tempo analysis, which this has not got and neither had Cool Edit's level
 *     detector — its answer for music was a separate Edit > Find Beats
 *     navigation command (p. 75), for building drum loops by ear. A real
 *     feature, not a label, if music loop work is ever wanted.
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
    pinActiveDocument, editBlockedByProcessing,
  } = useEditorState()

  const scanning = ref(false)
  /** What the last scan found, for the panel's note. Cleared by any edit. */
  const lastScan = ref(null)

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
  async function scan({ withLevels = false } = {}) {
    const span = scanSpan.value
    if (!span) return null
    const { sampleRate, channels } = state.currentFile ?? {}
    const result = await findRegionPhrases(
      state.segments, span.start, span.end,
      { ...normalizePhraseSettings(settings), withLevels },
      sampleRate, channels,
    )
    return {
      span,
      levels: result.levels ?? null,
      phrases: result.phrases.map(p => ({
        start: span.start + p.start,
        end: span.start + p.end,
      })),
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
      const found = await scan()
      if (!found) return null
      pin.check()
      lastScan.value = { count: found.phrases.length, span: found.span }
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
      const found = await scan()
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
      const found = await scan({ withLevels: true })
      if (!found) return null
      if (!found.levels) {
        showToast('That selection is silent — nothing to measure')
        return null
      }
      settings.silenceDb = found.levels.silenceDb
      settings.validDb = found.levels.validDb
      lastScan.value = { count: found.phrases.length, span: found.span }
      showToast(found.levels.unclear
        ? 'No clear pause found — check the levels by ear'
        : `Levels set from the audio — ${found.phrases.length} phrase${found.phrases.length === 1 ? '' : 's'}`)
      return found.levels
    })
  }

  function resetSettings() {
    resetPhraseSettings()
    lastScan.value = null
  }

  return {
    hasFile, hasSelection,
    settings, limits, isDefaultSettings, resetSettings,
    scanning, lastScan, scanSpan,
    findPhrasesAndMark, trimSelectionToPhrase, findLevels,
  }
}
