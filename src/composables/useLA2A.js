import { whenRegionSteps } from '../audio/regionAudio.js'
import { computed, ref, watch } from 'vue'
import { SC_EMPH_MAX_DB, LA2A_GAIN_MIN_DB, LA2A_GAIN_MAX_DB } from '../audio/la2aProcessor.js'
import { la2aTuningOverrides } from '../audio/effects/la2aTuning.js'
import { createMeasureThrottle } from './measureThrottle.js'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useWindows } from './useWindows.js'
import { registerChainPlugin } from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import { applyLA2ARegion, computeLA2AAutoMakeup, computePeakCache } from '../audio/processing.js'
import { regionAlignSteps } from '../audio/analysisWindow.js'
import { INPUT_TRIM_MAX_DB } from '../audio/dsp/inputAlign.js'
import { getEffectChain } from '../audio/effectChain.js'
import { la2aEffect as soloLa2aEffect, LA2A_DEFAULTS } from '../audio/effects/la2aCompressor.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const LA2A_WINDOW_ID = 'opto-smooth'

/**
 * One copy of the plugin — the solo copy or the chain's (pluginCopies.js). Each
 * has its own state, its own node in the EffectChain and its own window.
 */
const copies = pluginCopies((copy, life) => {
  const la2aEffect = effectForCopy(soloLa2aEffect, copy)
  const windowId = idForCopy(LA2A_WINDOW_ID, copy)

  // Singleton reactive state shared between the sidebar trigger and the LA-2A modal
  const la2aMode = ref(LA2A_DEFAULTS.mode)
  const la2aPeakReduction = ref(LA2A_DEFAULTS.peakReduction)
  const la2aGain = ref(LA2A_DEFAULTS.gain)
  const la2aR37 = ref(LA2A_DEFAULTS.r37)
  const la2aLookahead = ref(LA2A_DEFAULTS.lookahead)
  const la2aAnalog = ref(LA2A_DEFAULTS.analog)
  const la2aMix = ref(LA2A_DEFAULTS.mix)
  /**
   * The statistic the AUTO makeup solve references. Fixed, not a control.
   *
   * ⚠ IT WAS A PANEL TOGGLE AND IT IS NOT ANY MORE, ON PURPOSE. Peak-referenced
   * makeup lets one uncompressed transient set the reference for a whole file, so
   * past about Peak Reduction 50 the knob made the file QUIETER — measured on
   * narration, -17.4 dB rms at PR 50 against -19.5 at 60 and -20.0 at 70. There
   * is no material on which that is the better answer, so there was nothing for a
   * user to choose between. The bench keeps both (`npm run la2a:makeup`), which
   * is where a comparison belongs.
   *
   * See `peakOfChannels` in la2aProcessor.js for what the percentile gives up and
   * `computeAutoMakeupPlan` for the ceiling that puts it back.
   */
  const MAKEUP_REFERENCE = 'percentile'
  /**
   * The ceiling the last measurement produced, dBFS, or null.
   *
   * ⚠ MEASURED STATE, NOT A KNOB, and it is deliberately not in `LA2A_DEFAULTS`.
   * It is the region's own peak, so it belongs to the audio rather than to the
   * patch — a preset carrying one would apply another file's peak to this one.
   * It rides in `currentParams()` so preview and apply cannot disagree about it,
   * and the preset normaliser's key whitelist keeps it out of stored presets.
   */
  const la2aCeilingDb = ref(null)
  /** The ceiling's knee width, dB, measured with it. See `ceilingKneeDbFor`. */
  const la2aCeilingKneeDb = ref(null)

  /**
   * INPUT TRIM — the side-chain drive offset, measured by default and overridable.
   *
   * Neither compressor has a threshold control (see `dsp/inputAlign.js`), so
   * without an offset the reduction a knob position delivers is set by the FILE'S
   * level: 4.62 dB at Peak Reduction 50 on a file peaking at -1 dBFS, 0.00 dB on
   * one at -18. A narrator who gain-staged with the headroom ACX guidance asks
   * for would open the plugin and hear nothing happen.
   *
   * ⚠ THIS IS A SEPARATE AXIS FROM PEAK REDUCTION, AND THAT IS THE WHOLE REASON
   * THE KNOB EXISTS. The two are interchangeable as DSP — an offset renders
   * bit-identically to the matching Peak Reduction move, and this was benched —
   * which is what made a first pass conclude that a manual trim would be a
   * duplicate control and ship without one. That reasoning was wrong, and it was
   * wrong by comparing RENDERS when the difference is in what the numbers MEAN.
   *
   * Peak Reduction is a PATCH value: it is saved in presets, and a preset is only
   * portable because every file it meets has been brought to a common level
   * first. An input offset is a FILE property, like `la2aCeilingDb` and for the
   * same reason. A user forced to absorb a bad measurement by moving Peak
   * Reduction reaches the right sound with the wrong number: the panel now reads
   * PR 26 for what is meant to be a PR 50 patch, and the compensation has been
   * written into the patch. That is exactly the portability failure alignment
   * exists to remove, reintroduced one level up, and no amount of Peak Reduction
   * range makes it not a category error.
   *
   * ⚠ THE KNOB ALSO REACHES WHERE PEAK REDUCTION CANNOT. Past about -39 dBFS peak
   * the automatic offset saturates at ALIGN_MAX_DB and the knob starts running out
   * again: a file at -45 dBFS peak gets 10.47 dB at PR 100 on the automatic
   * clamp, and 17.28 dB once the trim is wound to INPUT_TRIM_MAX_DB by hand.
   *
   * ⚠ MEASURED-THEN-OVERRIDABLE, THE SAME CONTRACT THE GAIN KNOB HAS UNDER AUTO.
   * While `la2aInputAuto` is set the measurement owns `la2aInputDb`, so the knob
   * always shows the offset actually in force rather than a delta against a
   * number kept somewhere else; touching it takes over and drops AUTO. The
   * alternative — a knob starting at 0 that ADDS to a hidden measured value —
   * splits the truth across two places, and the one number anybody wants when a
   * file sounds wrong is the total.
   *
   * ⚠ NOT A PRESET KEY EITHER WAY. `la2aInputDb` describes the audio, not the
   * patch, so it stays out of `LA2A_DEFAULTS` and out of saved presets exactly as
   * `la2aCeilingDb` does — a preset carrying one would apply another recording's
   * gain staging to this file, which is the failure this whole mechanism removes.
   *
   * ⚠ NOT A NO-OP ON WELL-RECORDED MATERIAL. The target is anchored to the level
   * of the capture every ballistic and taper constant was fitted against, so THAT
   * file measures +0.00 dB — but a file peak-normalised to -1 dBFS trims -1.8 dB
   * and its reduction at PR 50 moves 2.44 -> 1.80. Patches saved before this
   * compress slightly less on hot material and enormously more on quiet material.
   */
  const la2aInputAuto = ref(true)
  const la2aInputDb = ref(0)
  /**
   * Which timeline `la2aInputDb` was measured from — `docId:revision`, or null.
   *
   * ⚠ THE STATE HERE IS A MODULE SINGLETON AND THE DOCUMENT UNDER IT CAN CHANGE.
   * `setActiveDocument` stops playback and swaps the active id; it does not touch
   * plugin state, so with this panel left open, switching files carried the
   * PREVIOUS file's offset into the new one's preview, its makeup solve and its
   * apply. A null check could not catch it — the value is non-null the moment any
   * file has been measured — so freshness is keyed on identity instead. The
   * revision is in the key as well as the id, so an edit re-measures too: cutting
   * a paragraph changes the file's gated level.
   */
  let alignedFor = null
  // Auto makeup: on by default so spot compression is level-neutral — an
  // unmatched makeup on a selection leaves an audible step at the selection
  // boundary and perturbs the levels the mastering chain later measures.
  // While on, the plugin owns the Gain knob: measurements are written into
  // la2aGain itself, so the knob always shows the gain actually in effect.
  const la2aAutoMakeup = ref(true)
  const la2aAutoMakeupBusy = ref(false)

  // Gain knob travel — measured makeup is clamped to it so the knob position
  // can never disagree with the value in effect.
  const GAIN_MIN_DB = LA2A_GAIN_MIN_DB
  const GAIN_MAX_DB = LA2A_GAIN_MAX_DB
  const la2aPreview = ref(false)
  const la2aReduction = ref(0)
  const la2aInputLevels = ref([])
  const la2aOutputLevels = ref([])
  let meterId = null

  // Supersede counter for the auto-makeup measurement, shared across every
  // caller of this composable so a knob drag coalesces into one measurement.
  let makeupSeq = 0

  /**
   * ⚠ MODULE-LEVEL, NOT PER-CALLER. The sidebar trigger and the modal both call
   * this composable, and everything else here is a shared singleton for that
   * reason — a throttle created per call would let the two run concurrent
   * measurements, which is the coalescing this exists for, defeated. Created
   * lazily because it closes over `refreshAutoMakeup`, and every instance's
   * closure reads the same singleton state, so the first one is as good as any.
   */
  let makeupThrottle = null

  function currentParams() {
    return {
      mode: la2aMode.value,
      peakReduction: la2aPeakReduction.value,
      gain: la2aGain.value,
      r37: la2aR37.value,
      lookahead: la2aLookahead.value,
      analog: la2aAnalog.value,
      mix: la2aMix.value,
      /**
       * ⚠ ONLY WHILE AUTO OWNS THE KNOB. The ceiling is the other half of the
       * percentile solve; with AUTO off there is no solve, the gain is the
       * user's, and enforcing a ceiling they never asked for would attenuate
       * their own setting. Dropping it here is what makes "turn AUTO off" a
       * complete escape from the pairing rather than half of one.
       */
      ceilingDb: la2aAutoMakeup.value ? la2aCeilingDb.value : null,
      // Leaves with the ceiling it belongs to, for the same reason.
      ceilingKneeDb: la2aAutoMakeup.value ? la2aCeilingKneeDb.value : null,
      /**
       * ⚠ INDEPENDENT OF AUTO MAKEUP, unlike the ceiling above. The ceiling is
       * half of the makeup solve and leaves with it; alignment is upstream of
       * everything and answers a different question — "what does this knob
       * position mean on this file". Turning the makeup off is not a reason to
       * hand the user back a compressor whose knob does nothing.
       */
      inputAlignDb: la2aInputDb.value,
    }
  }

  /** Params for the measurement pass — makeup is what we're solving for. */
  function measurementParams() {
    return {
      mode: la2aMode.value,
      peakReduction: la2aPeakReduction.value,
      gainDb: 0,
      r37: la2aR37.value,
      /**
       * ⚠ LOOKAHEAD BELONGS IN THE MEASUREMENT, and it is the whole point of the
       * control. It is what moves the peak the makeup is referenced to — leaving
       * it out would solve the makeup for a compressor the user is not listening
       * to, and hand back exactly the number the control exists to change.
       */
      lookaheadMs: la2aLookahead.value,
      /**
       * ⚠ ANALOG BELONGS IN THE MEASUREMENT FOR THE SAME REASON THE BENCH TUNING
       * DOES — see the note just below. This function builds kernel params BY HAND
       * rather than through `toKernelParams`, so every key has to be remembered
       * here separately. Leaving this one out would solve the makeup through the
       * valve and then render without it, which is the exact failure that note
       * records for the bench overrides.
       */
      analog: la2aAnalog.value,
      /**
       * ⚠ MIX BELONGS IN THE MEASUREMENT: the solve is blend-aware below 1 (see
       * `solveMakeupPlan`), and without it would solve the wet path alone and
       * hand a partial-mix patch a makeup that is short by up to 10 dB.
       */
      mix: la2aMix.value,
      /**
       * ⚠ THE BENCH TUNING BELONGS IN THE MEASUREMENT, and leaving it out meant
       * the solve modelled a different compressor from the one rendering.
       * `toKernelParams` folds it into both the preview and the apply path; this
       * function builds its params by hand and did not, so while the bench was
       * moved the makeup was solved against the SHIPPING constants and then played
       * through the BENCH ones. Measured on narration at Peak Reduction 60, makeup
       * error against a solve that knew: 0.00 dB untouched, 0.04 with the valve
       * off, -0.50 at `tubeDriveLin` 0.9, 0.57 at `cellMod` 0 and -1.14 at
       * `cellModMax` 0.5.
       *
       * ⚠ AND A LEVEL ERROR IS THE ONE THING A DISTORTION BENCH CANNOT HAVE. It
       * exists so the cell can be judged BY EAR (see `la2aTuning.js`), and
       * loudness dominates a perceptual A/B — a dB of level between the two states
       * being compared is heard as the distortion changing. The ceiling still
       * held throughout, so this was never an overshoot, only a level.
       *
       * FLAT, because `LA2AKernel.setParams` reads these keys directly. Scheps'
       * equivalent nests them under `la2aTuning` — its kernel is a composite and
       * has its own `cellMod` to collide with. Empty while the bench is untouched.
       */
      ...la2aTuningOverrides(),
      /**
       * ⚠ THE ALIGNMENT BELONGS IN THE MEASUREMENT, and leaving it out is the same
       * defect the bench tuning had directly above: the solve would model the raw
       * hardware behaviour and the render would apply the aligned one, so the
       * makeup would be solved for a compressor nobody is listening to. It
       * matters far more here than it did there — on a file 15 dB below nominal
       * the two differ by the whole of the gain reduction, not by a fraction of a
       * dB.
       */
      ...(Number.isFinite(la2aInputDb.value)
        ? { inputAlignDb: la2aInputDb.value } : {}),
    }
  }

  // A chain copy whose slot is removed is disposed (pluginCopies.js): nothing
  // it scheduled may run on, and a pass still in flight must land nowhere.
  life.onDispose(() => {
    makeupThrottle?.cancel()
    makeupSeq++
  })

  // Whether this copy's file-following watchers are installed (see below).
  let following = false

  function useLA2A() {
    const { state, appState, getAudioContext, hasSelection, replaceRegion, setPeakCache, startProcessing, endProcessing, pinActiveDocument, showToast, totalDuration} = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    function initChain() {
      const ctx = getAudioContext()
      const chain = getEffectChain(ctx)
      if (!chain.effects.find(e => e.id === la2aEffect.id)) {
        chain.addEffect(la2aEffect)
      }
      return chain
    }

    function startMeters(chain) {
      stopMeters()
      function tick() {
        const nodes = chain.effects.find(e => e.id === la2aEffect.id)?.nodes
        /**
         * ⚠ NO LIVE MAKEUP WRITE-BACK, AND THE TRACKER IS WHY RATHER THAN THE
         * PANEL. `liveAutoMakeupDb` is PEAK-referenced by construction — it
         * inverts the tube shaper at the target peak from two running extrema,
         * which is what makes it O(1) per sample — and two extrema cannot express
         * a quantile. With the solve fixed on the percentile there is nothing it
         * can correctly say.
         *
         * It ran here on every meter tick, and it did not merely disagree with
         * the offline value, it OVERWROTE it: preview played 4.46 dB under apply
         * on real narration, reported as makeup gain missing from playback.
         *
         * The knob is the offline solve's alone now. It still tracks —
         * `scheduleAutoMakeup` re-measures on every compression change — at
         * measurement cadence (~170 ms) rather than meter cadence (~21 ms), which
         * is where it sat before the tracker existed.
         *
         * ⚠ THE KERNEL-SIDE TRACKER IS DELIBERATELY LEFT ALONE. It is still
         * correct, still tested (test/dsp/liveMakeup.test.js), and still the
         * foundation for a percentile-aware version — which needs a running
         * quantile, i.e. a histogram, and is its own piece of work. FET Punch
         * still consumes its own.
         */
        if (nodes) {
          la2aReduction.value = nodes.getReduction()
          // Only meter channels the source really has: the splitter is
          // discrete, so asking for stereo on a mono file adds a dead bar.
          const chCount = state.currentFile?.channels ?? 1
          la2aInputLevels.value = snapshotLevels(nodes.getInputLevels(chCount))
          la2aOutputLevels.value = snapshotLevels(nodes.getOutputLevels(chCount))
        }
        meterId = requestAnimationFrame(tick)
      }
      meterId = requestAnimationFrame(tick)
    }

    function stopMeters() {
      if (meterId !== null) {
        cancelAnimationFrame(meterId)
        meterId = null
      }
      la2aReduction.value = 0
      la2aInputLevels.value = []
      la2aOutputLevels.value = []
    }

    function pushAllParams(chain) {
      for (const [name, value] of Object.entries(currentParams())) {
        chain.updateParam(la2aEffect.id, name, value)
      }
    }

    function togglePreview() {
      const chain = initChain()
      la2aPreview.value = !la2aPreview.value
      chain.setEnabled(la2aEffect.id, la2aPreview.value)

      if (la2aPreview.value) {
        // Before pushAllParams, not after: it pushes `currentParams()`, so a
        // stale or unmeasured offset would be what preview starts with.
        refreshInputAlign()
        pushAllParams(chain)
        startMeters(chain)
        refreshAutoMakeup()
      } else {
        stopMeters()
      }
    }

    function pushParam(name, value) {
      if (!la2aPreview.value) return
      const chain = getEffectChain(getAudioContext())
      chain.updateParam(la2aEffect.id, name, value)
    }

    function pushGain() {
      pushParam('gain', la2aGain.value)
    }

    /**
     * Measure the file's alignment offset and push it.
     *
     * ⚠ THE WHOLE FILE, ALWAYS, IGNORING THE SELECTION — see `regionAlignSteps`.
     * A per-selection offset would make this a different compressor on every
     * selection, so the same edit applied to a phrase and to the paragraph
     * containing it would not agree.
     *
     * ⚠ AND IT MUST LAND BEFORE THE MAKEUP SOLVE, which is why this is awaited
     * rather than scheduled. The solve renders the kernel; if it runs against a
     * stale offset it solves for a compressor doing a different amount of work.
     * Cheap enough to await — it reads samples and allocates one block array,
     * where the solve runs the kernel to convergence.
     */
    /** Identity of the timeline currently loaded, for the freshness check above. */
    function timelineKey() {
      return state.currentFile ? `${appState.activeDocumentId}:${state.revision}` : null
    }

    function refreshInputAlign(segments = state.segments) {
      if (!state.currentFile) return
      // `segments` is the document's timeline, or — during a chain apply — the
      // chain's running result, which is no revision of the document: always
      // measured, and recorded under a key no real revision matches.
      const own = segments === state.segments
      const key = own ? timelineKey() : `${appState.activeDocumentId}:chain`

      /**
       * ⚠ A MANUAL TRIM BELONGS TO THE FILE IT WAS DIALLED ON, so a different
       * document takes the knob back to AUTO rather than inheriting it. That is
       * the same principle that keeps this value out of presets: it describes the
       * audio, and the audio just changed. Within one document the user's value
       * stands — a new selection or an edit must never walk it back, the rule the
       * Gain knob follows under AUTO.
       *
       * Keyed on the DOCUMENT, not the revision, so editing the file the user
       * trimmed by hand leaves their setting alone.
       *
       * ⚠ A TAB SWITCH NO LONGER REACHES THIS RESET. Per-file settings
       * (perFilePluginSettings.js) write the entered file's own trim — or,
       * for a file with nothing saved, re-dial the last-used one — before
       * this runs, which binds it to the new document. What is left here is
       * the fallback for any other path onto a different document.
       */
      const sameDoc = alignedFor !== null
        && alignedFor.split(':')[0] === String(appState.activeDocumentId)
      if (!la2aInputAuto.value) {
        if (sameDoc) return
        la2aInputAuto.value = true
      } else if (own && alignedFor === key) {
        return // already measured for this exact timeline
      }

      const end = totalDuration.value
      if (!(end > 0)) return
      const { sampleRate, channels } = state.currentFile
      // Recorded now, so a second call while the audio loads measures nothing twice.
      const before = alignedFor
      alignedFor = key
      // Done at once when the file's audio is in memory; otherwise a promise,
      // which an apply awaits and a preview lets land when it lands.
      return whenRegionSteps(segments, 0, end, () => regionAlignSteps(segments, 0, end, sampleRate, channels), (db) => {
        la2aInputDb.value = db
        pushParam('inputAlignDb', db)
      }, {
        cache: ['align', sampleRate, channels],
        current: () => !own || state.segments === segments,
        failed: () => { if (alignedFor === key) alignedFor = before },
      })
    }

    /**
     * The user moved the Input trim: take the knob over from the measurement.
     *
     * ⚠ IT RE-SOLVES THE MAKEUP, because this is a compression change. The offset
     * decides how much reduction the cell applies, so the makeup that matches it
     * moves too — leaving it alone would drift preview away from the solve
     * exactly as a Peak Reduction move would.
     */
    function syncInput(v) {
      const clamped = Math.max(-INPUT_TRIM_MAX_DB, Math.min(INPUT_TRIM_MAX_DB, v))
      la2aInputAuto.value = false
      alignedFor = timelineKey()
      la2aInputDb.value = clamped
      pushParam('inputAlignDb', clamped)
      scheduleAutoMakeup()
    }

    /**
     * Hand the trim back to the measurement. Re-measures immediately so the knob
     * lands on the file's own value rather than sitting on the user's until
     * something else happens to trigger a pass.
     */
    function resetInputAuto() {
      la2aInputAuto.value = true
      alignedFor = null
      refreshInputAlign()
      scheduleAutoMakeup()
    }

    /**
     * Re-measure the auto-makeup for the current selection and settings and
     * drive the Gain knob to it. Superseded calls are discarded by sequence
     * number so a fast knob drag can't have an older measurement land after
     * a newer one.
     */
    async function refreshAutoMakeup(segments = state.segments) {
      /**
       * ⚠ ALIGNMENT IS BROUGHT UP TO DATE BEFORE THE AUTO GUARD, NOT AFTER IT.
       * It sat below and that was a second staleness hole with nothing to do with
       * switching documents: alignment is NOT part of the makeup solve — it
       * decides how much the compressor does at all — so with AUTO makeup off,
       * the selection watcher that drives this function never refreshed it, and
       * preview ran on whatever offset was left over.
       */
      await refreshInputAlign(segments)
      if (!la2aAutoMakeup.value || !state.currentFile) return

      /**
       * ⚠ NO SELECTION MEANS THE WHOLE FILE, NOT "DON'T MEASURE".
       *
       * This used to bail without a selection, which left the knob at 0 dB while
       * the AUTO lamp stayed lit — so opening the plugin and pressing play with
       * nothing selected gave a compressed signal with the makeup silently
       * negated, under a panel claiming it was applied. Reported exactly that
       * way.
       *
       * The whole file is the right span because it is what preview PLAYS with no
       * selection. Apply still requires a selection; this is about what you hear.
       */
      const start = state.selection ? state.selection.start : 0
      const end = state.selection ? state.selection.end : totalDuration.value
      if (!(end > start)) return
      const seq = ++makeupSeq
      la2aAutoMakeupBusy.value = true
      try {
        const { makeupDb, ceilingDb, ceilingKneeDb } = await computeLA2AAutoMakeup(
          segments, start, end,
          measurementParams(),
          state.currentFile.sampleRate, state.currentFile.channels,
          MAKEUP_REFERENCE,
        )
        if (seq !== makeupSeq) return // a newer measurement is already in flight
        /**
         * ⚠ THE CEILING GOES FIRST, AND THE ORDER IS THE GUARANTEE. Both reach
         * the live node as separate param messages, so between them the node
         * holds one old value and one new one. Gain-then-ceiling would leave the
         * raised makeup running for that gap with the old ceiling — or none —
         * which is exactly the overshoot the pairing exists to prevent, audible
         * as a blip on every re-measure during a drag.
         */
        la2aCeilingDb.value = ceilingDb
        pushParam('ceilingDb', ceilingDb)
        // With the ceiling, ahead of the gain, and for the same reason: the knee
        // is how hard that ceiling holds, so it must not lag the makeup either.
        la2aCeilingKneeDb.value = ceilingKneeDb
        pushParam('ceilingKneeDb', ceilingKneeDb)
        la2aGain.value = Math.max(GAIN_MIN_DB, Math.min(GAIN_MAX_DB, makeupDb))
        pushGain()
      } catch (err) {
        console.error('LA-2A auto makeup measurement failed:', err)
      } finally {
        if (seq === makeupSeq) la2aAutoMakeupBusy.value = false
      }
    }

    /**
     * Ask for a re-measure. Coalesced by createMeasureThrottle — see there for
     * why this is a throttle and not the debounce it replaced.
     */
    if (!makeupThrottle) makeupThrottle = createMeasureThrottle(refreshAutoMakeup)
    function scheduleAutoMakeup() {
      if (!la2aAutoMakeup.value) return
      makeupThrottle.schedule()
    }

    // Params that change how much the compressor reduces (and so how much
    // makeup is needed) trigger a re-measure; the manual trim does not.
    function syncCompressionParam(name, refVar, value) {
      refVar.value = value
      pushParam(name, value)
      /**
       * ⚠ THE LIVE TRACKER'S EXTREMA DESCRIBE THE OLD SETTINGS, so a compression
       * change invalidates them exactly as a new region does — the tracked signal
       * is post-gain-reduction, and these are the knobs that set it.
       *
       * Without this the two writers FIGHT over the knob, visibly: measured on a
       * drag, the offline pass wrote 14.4 and the stale tracker pulled it back to
       * 11.5, then 15.1 and back to 11.5, on every step. Cleared, the offline
       * measurement supplies the value immediately and the tracker refines it
       * from the new settings instead of arguing for the old ones.
       */
      scheduleAutoMakeup()
    }

    const syncMode = (v) => syncCompressionParam('mode', la2aMode, v)
    const syncPeakReduction = (v) => syncCompressionParam('peakReduction', la2aPeakReduction, v)
    const syncR37 = (v) => syncCompressionParam('r37', la2aR37, v)
    // A compression param, not a trim: it changes which peak survives, so the
    // makeup has to be re-solved and the live tracker's extrema are stale.
    const syncLookahead = (v) => syncCompressionParam('lookahead', la2aLookahead, v)
    // A compression param as far as the makeup is concerned: the blend decides
    // how much of the wet path the makeup reaches, so it has to be re-solved.
    const syncMix = (v) => syncCompressionParam('mix', la2aMix, Math.max(0, Math.min(1, v)))
    /**
     * A COMPRESSION PARAM, NOT A TRIM, for the same reason lookahead is: the curve
     * changes the delivered level, so the makeup has to be re-solved and the live
     * tracker's extrema are stale.
     */
    const syncAnalog = (v) => syncCompressionParam('analog', la2aAnalog, v !== false)
    /** HARMONICS (analog mode) on / off — colour, never the compression. */
    const toggleAnalog = () => syncAnalog(!la2aAnalog.value)

    /**
     * HF EMPH is R37, the side-chain trimmer, turned the way the face reads:
     * 0 = FLAT (R37 100, factory) to 100 = full emphasis (R37 0). It filters
     * the SIDE-CHAIN, not the audio.
     */
    const la2aHfEmph = computed(() => 100 - la2aR37.value)
    const syncHfEmph = (v) => syncR37(100 - v)

    /**
     * AUTO on: the measurement owns the INPUT trim again. AUTO off: the trim
     * keeps the value AUTO had reached, now held by hand.
     */
    function setInputAuto(on) {
      if (on) resetInputAuto()
      else syncInput(la2aInputDb.value)
    }

    /**
     * Touch-to-take-over: dragging the knob while AUTO is on switches AUTO off
     * and accepts the value, rather than silently discarding it.
     *
     * Discarding it is what shipped, and it reads as the knob being broken. It
     * cost a real comparison: an "OptoSmooth at 75 with no makeup gain" export
     * turned out to carry 9.45 dB, because setting the knob to 0 never took and
     * nothing said so. AUTO still owns the value until the moment the user
     * disagrees with it, which is the point at which they have earned it.
     */
    function syncGain(v) {
      if (la2aAutoMakeup.value) disableAutoMakeup()
      la2aGain.value = v
      pushGain()
    }

    /**
     * The bench tuning changed. It is not a patch param — it lives in module
     * state and is folded in by `toKernelParams` — so there is nothing to set;
     * the live node just has to re-read it.
     *
     * Treated as a compression change for makeup purposes, because it is one:
     * the valve constants move where the peak lands, and the cell constants move
     * how much reduction is applied. The tracker's extrema describe the old
     * settings exactly as they do after a Peak Reduction move.
     */
    function refreshKernelTuning() {
      getEffectChain(getAudioContext()).effects
        .find(e => e.id === la2aEffect.id)?.nodes?.refreshKernelParams?.()
      scheduleAutoMakeup()
    }

    /**
     * Leave AUTO, keeping the knob exactly where it stands, so going manual is a
     * seamless takeover rather than a jump back to 0 dB. Any in-flight
     * measurement is discarded by sequence number so it cannot land afterwards
     * and move a knob the user now owns.
     */
    function disableAutoMakeup() {
      la2aAutoMakeup.value = false
      makeupThrottle?.cancel()
      makeupSeq++
      la2aAutoMakeupBusy.value = false
      /**
       * ⚠ THE CEILING LEAVES WITH AUTO. `currentParams()` already drops it while
       * AUTO is off, but the LIVE node has been told about it and would keep
       * enforcing it against a gain the user now owns — a manual boost silently
       * held down by the last measurement's ceiling, with nothing on the panel
       * saying so.
       */
      la2aCeilingDb.value = null
      pushParam('ceilingDb', null)
      la2aCeilingKneeDb.value = null
      pushParam('ceilingKneeDb', null)
    }

    function toggleAutoMakeup() {
      if (la2aAutoMakeup.value) {
        disableAutoMakeup()
      } else {
        la2aAutoMakeup.value = true
        refreshAutoMakeup()
      }
    }

    /** What apply re-measures first, so it renders with exact rather than live values. */
    async function prepareApply(segments = state.segments) {
      await refreshInputAlign(segments)
      if (la2aAutoMakeup.value) await refreshAutoMakeup(segments)
    }

    /** Render [start, end) of `segments` with the current settings, uncommitted. */
    function renderRegion(segments, start, end) {
      return applyLA2ARegion(
        segments, start, end,
        currentParams(),
        state.currentFile.sampleRate, state.currentFile.channels
      )
    }

    async function apply() {
      if (!state.selection) return false
      const { start, end } = state.selection
      // Pinned to the document Apply was pressed on: tabs stay usable while it
      // renders, and `state` follows the active one (pinActiveDocument).
      const pin = pinActiveDocument('LA Vintage 2A')

      /**
       * ⚠ RE-MEASURE BEFORE APPLYING, because the knob may be holding a LIVE
       * value and a live value is history-dependent — a function of what has
       * played. Committing it would mean the same selection and settings render
       * differently depending on where and how long you pressed play, and a
       * makeup measured before the loudest moment arrived would put the output
       * above the source's peak. The offline solve answers for the whole region
       * every time.
       */
      /**
       * ⚠ ALIGNMENT IS RE-MEASURED EVEN WITH AUTO MAKEUP OFF, which is why this
       * is its own line rather than folded into the branch below. It is not part
       * of the makeup solve — it decides how much the compressor does at all — so
       * an apply with AUTO off would otherwise render against whatever offset
       * happened to be left over from the last time the panel was opened, or
       * against none. It also has to run BEFORE the solve, which consumes it.
       */
      await prepareApply()

      const wasPreviewing = la2aPreview.value
      if (wasPreviewing) togglePreview()

      startProcessing('Applying LA-2A...', pin.docId, pin)
      try {
        const buffer = await renderRegion(state.segments, start, end)
        pin.check()
        const bufferId = replaceRegion(start, end, buffer, 'LA-2A compression', pin.docId, pin.selection)
        const cache = await computePeakCache(buffer, 256)
        setPeakCache(bufferId, cache)
        showToast('LA-2A compression applied')
        return true
      } catch (err) {
        console.error('LA-2A failed:', err)
        showToast(err instanceof DocumentSwitchedError ? err.message : 'LA-2A compression failed')
        // The window stays open on a failure: hand back the preview it had.
        if (wasPreviewing && !la2aPreview.value) togglePreview()
        return false
      } finally {
        endProcessing(pin.docId)
      }
    }

    function teardown() {
      stopMeters()
    }

    // The measurements that follow the selection and the file run for as long
    // as this copy can be HEARD, not only while its window is open: a chain
    // slot keeps playing with its window closed, and its preview would
    // otherwise keep the last selection's numbers. Installed once per copy,
    // in the copy's own scope, so they stop when a removed slot is disposed.
    if (!following) {
      following = true
      life.scope.run(() => {
        const { isOpen } = useWindows()
        watch(() => state.selection, () => {
          if (la2aPreview.value || isOpen(windowId)) refreshAutoMakeup()
        }, { deep: true })
      })
    }

    registerChainPlugin({
      id: la2aEffect.id,
      windowId,
      label: 'LA Vintage 2A',
      dispose: life.dispose,
      isActive: () => la2aPreview.value,
      setActive: (on) => { if (la2aPreview.value !== on) togglePreview() },
      render: async (segments, start, end) => {
        await prepareApply(segments)
        return renderRegion(segments, start, end)
      },
      resume: () => startMeters(initChain()),
      suspend: teardown,
    })

    // Open/close delegate to the window manager, which owns the open set and the
    // stacking order. Kept on the composable so call sites don't need to know the
    // registry id.
    function openModal() {
      openWindow(windowId)
      // The file may have changed, or been edited, since the last measurement.
      refreshInputAlign()
      scheduleAutoMakeup()
    }

    function closeModal() {
      closeWindow(windowId)
    }

    return {
      la2aMode,
      la2aPeakReduction,
      la2aGain,
      la2aR37,
      la2aLookahead,
      la2aAnalog,
      la2aMix,
      la2aAutoMakeup,
      la2aAutoMakeupBusy,
      la2aInputAuto,
      la2aInputDb,
      la2aPreview,
      la2aReduction,
      la2aInputLevels,
      la2aOutputLevels,
      hasSelection,
      togglePreview,
      syncMode,
      syncPeakReduction,
      syncGain,
      syncR37,
      syncLookahead,
      syncAnalog,
      toggleAnalog,
      la2aHfEmph,
      syncHfEmph,
      setInputAuto,
      syncMix,
      toggleAutoMakeup,
      syncInput,
      resetInputAuto,
      refreshInputAlign,
      refreshAutoMakeup,
      refreshKernelTuning,
      apply,
      teardown,
      openModal,
      closeModal,
    }
  }

  return useLA2A
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useLA2A(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useLA2A.builtCopies = () => copies.built()

/** The side-chain shelf's gain above its corner at an HF EMPH position (0–100), dB. */
export function hfEmphDb(emph) {
  return SC_EMPH_MAX_DB * emph / 100
}
