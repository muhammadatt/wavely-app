import { computed, ref, watch } from 'vue'
import { createMeasureThrottle } from './measureThrottle.js'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useWindows } from './useWindows.js'
import { hearsFile, registerChainPlugin } from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import {
  applySoftClipperRegion, computePeakCache, computeSoftClipperCeiling,
  computeSoftClipperAutoMakeup,
} from '../audio/processing.js'
import { getEffectChain, getEffectChainIfExists } from '../audio/effectChain.js'
import { softClipperEffect as soloSoftClipperEffect, SOFT_CLIPPER_DEFAULTS } from '../audio/effects/softClipper.js'
import {
  LIMITER_MODES, limiterModeFor, limiterModeById, limiterModeLatencyMs,
} from '../audio/effects/softClipperParams.js'
import {
  SOFT_CLIPPER_KERNEL_DEFAULTS,
  SOFT_CLIPPER_MAKEUP_MIN_DB, SOFT_CLIPPER_MAKEUP_MAX_DB,
} from '../audio/softClipperProcessor.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'
import { createPeakHold, createReadoutThrottle } from '../components/meters/ballistics.js'
import { tuningEnabled } from '../audio/softClipperTuning.js'
import { CEILING_PRESETS, DEFAULT_CEILING_PRESET, presetById } from '../audio/ceilingPresets.js'

/**
 * How close the ceiling must be to a setter's value to count as holding it, dB:
 * one knob detent (0.5) clears it, a float round trip through the worker and
 * the kernel does not. A tolerance on equality, not a range.
 */
export const SETTER_MATCH_DB = 0.05

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const SOFT_CLIPPER_WINDOW_ID = 'soft-clipper'

/**
 * One copy of the plugin — the solo copy or the chain's (pluginCopies.js). Each
 * has its own state, its own node in the EffectChain and its own window.
 */
const copies = pluginCopies((copy, life) => {
  const softClipperEffect = effectForCopy(soloSoftClipperEffect, copy)
  const windowId = idForCopy(SOFT_CLIPPER_WINDOW_ID, copy)

  // Singleton reactive state shared between the sidebar trigger and the modal —
  // same pattern as useFET1176.js / useLA2A.js.
  const headroomDb = ref(SOFT_CLIPPER_DEFAULTS.headroomDb)
  const outputTrimDb = ref(SOFT_CLIPPER_DEFAULTS.outputTrimDb)
  /**
   * AUTO MAKEUP — ON BY DEFAULT, and it owns the Output knob while it is.
   *
   * A clipper's makeup is what converts peak reduction into loudness: the ceiling
   * holds the peaks down, the makeup hands the removed peak back as broadband
   * gain, and the output peak lands back on the source's with everything
   * underneath raised. Measured on narration-like material, the four ceiling
   * presets take 9.1-10.4 dB of PEAK while taking 0.23 dB of RMS, so that is
   * close to free loudness — and before this the user had to find it by hand on a
   * ±6 dB trim knob that could not even reach it.
   *
   * ⚠ IT CHANGES THE SHIPPED DEFAULT PATCH, deliberately. Every other stage here
   * that added a control shipped bit-identical to the build before it; this one
   * cannot, because the whole point is that the stage is louder than it was. Same
   * arrangement as OptoSmooth and FET Punch, whose AUTO is on for the related
   * reason: an unmatched level at a selection boundary is an audible step.
   *
   * ⚠ THE CEILING PRESETS WERE DERIVED AND LISTENED TO AGAINST THE UNMADE-UP
   * OUTPUT. Their percentiles are statements about the input's peak distribution
   * and so are unaffected, but how each one SOUNDS now includes the makeup, and
   * they have not been re-listened to at this default.
   */
  const autoMakeup = ref(true)
  const autoMakeupBusy = ref(false)

  /**
   * Debounce + supersede for the makeup measurement, shared across every
   * useSoftClipper() caller so a knob drag coalesces into one measurement rather
   * than spawning a worker per pointer tick. Leading edge plus one trailing pass,
   * exactly as useLA2A.js does it and for the same reason: the knob has to
   * respond at once and still settle on the final value.
   */
  let makeupSeq = 0
  // ⚠ MODULE-LEVEL for the same reason every other singleton here is: two
  // callers must share one throttle or they measure concurrently.
  let makeupThrottle = null
  /**
   * ⚠ THE PANEL IS FIXED-ONLY, and this deliberately overrides the kernel default.
   *
   * The kernel still defaults to 'adaptive' so anything rendering without the
   * panel is untouched, but the panel never offers it: measured, a threshold that
   * follows the speech level rises exactly where the peaks are and costs 4-10x
   * more program energy for the same peak control (see CLAUDE.md). What the user
   * gets instead is one ceiling in dBFS, put in the right place for the material
   * by the preset buttons.
   */
  const thresholdMode = ref('fixed')
  const fixedThresholdDb = ref(SOFT_CLIPPER_DEFAULTS.fixedThresholdDb)
  const shape = ref(SOFT_CLIPPER_DEFAULTS.shape)
  /**
   * ⚠ HIDDEN CONTROLS. Limiter, the knee and HF Emphasis are shipped kernel
   * behaviour whose knobs live on the admin tuning panel rather than the
   * faceplate — see softClipperTuning.js for what each is and why. Their values
   * still come from the kernel's defaults, so a user who never sets the flag
   * gets exactly what the kernel ships and these refs simply never move.
   */
  const limiter = ref(SOFT_CLIPPER_DEFAULTS.limiter)
  // Seeded from the KERNEL's pin rather than from SOFT_CLIPPER_DEFAULTS, which
  // holds null there on purpose so the shipped path forwards nothing. The panel
  // needs a real number to display and to turn from.
  const emphasisDb = ref(SOFT_CLIPPER_KERNEL_DEFAULTS.emphasisDb)
  const tuningOn = tuningEnabled()

  /**
   * Which ceiling preset was last applied, and whether a measurement is running.
   *
   * The preset is a STARTING POINT, not a mode: it measures the region and writes
   * `fixedThresholdDb`, after which the ceiling is an ordinary number the user can
   * turn. Turning it clears the preset lamp, because a ceiling that has been
   * nudged is no longer "MEDIUM" and saying otherwise would be a readout that
   * stops being true the moment anything changes — the same failure the Scheps
   * auto-trim note records.
   */
  const ceilingPreset = ref(null)
  const ceilingBusy = ref(false)
  /**
   * What each preset WOULD write for the current region, in dBFS — keyed by
   * preset id, `{}` before anything has been measured.
   *
   * ⚠ THE BUTTONS PRINT THIS, WHICH IS WHAT MAKES THEM SETTERS RATHER THAN A
   * MODE SWITCH. A latching bank asks the user to believe a label: MEDIUM means
   * whatever MEDIUM means. A bank that shows "-8.2" under MEDIUM has already
   * answered the question the label raises, and the click is then a transfer of a
   * number the user can see into a knob they can see — after which the value is
   * plainly theirs, not the button's.
   *
   * All four are measured together because the cost is the measurement pass over
   * the region, not the percentile: four percentiles of one sorted block-peak
   * distribution is the same work as one.
   */
  const ceilingChoices = ref({})
  // Has the user turned the ceiling knob themselves this session? Once they have,
  // opening the preview must not overwrite it with a preset — that would be the
  // panel discarding a deliberate choice, which is exactly what "the Gain knob
  // discarded the drag" already cost this plugin once.
  let userSetCeiling = false
  // The preset the panel places the ceiling with until the user sets one: the
  // default, unless a try-out / settings write chose another (chooseCeilingPreset)
  // FOR ONE DOCUMENT. ⚠ It must not outlive that document: nothing stores it
  // (the settings reader leaves it out), so a session-wide choice would quietly
  // become every later file's default — a "Try it" clip on SQUASH would place
  // SQUASH on the user's own recordings. `openingPreset()` reads it.
  let startPreset = DEFAULT_CEILING_PRESET
  let startPresetDocId = null

  // Debounce + supersede, shared across every useSoftClipper() caller. The
  // measurement depends on the REGION and the chosen percentile only — no other
  // soft clipper parameter changes it — so knob drags never trigger it.
  const CEILING_DEBOUNCE_MS = 90
  let ceilingTimer = null
  /**
   * ⚠ TWO COUNTERS, NOT ONE, AND SHARING ONE WAS A LATCHING BUG. Placing the
   * ceiling and labelling the buttons are two independent measurements that run
   * back to back — opening the panel fires both. On one counter the second call
   * invalidates the first, so the placement was always discarded... and
   * `applyCeilingPreset` clears `ceilingBusy` only `if (seq === ceilingSeq)`, so
   * the flag it had already raised was never lowered. `ceilingBusy` latched true,
   * `ceilingDisabledReason` read "Measuring…" forever, and all four setter
   * buttons stayed disabled for the life of the panel.
   *
   * Supersession is per-measurement because that is what it means: a newer
   * placement should cancel an older placement, not an unrelated labelling pass.
   */
  let ceilingSeq = 0
  let choicesSeq = 0

  const clipperPreview = ref(false)
  const clipperReduction = ref(0)
  // Share of voiced blocks the curve engaged on, 0-100. See the kernel's
  // ENGAGED_TAU_S for why this sits beside the dB reading rather than replacing
  // it.
  const clipperEngagedPct = ref(0)
  // How much of HF Emphasis's boost the threshold is giving back, dB. See
  // LIFT_TAU_S in the kernel.
  const clipperLiftDb = ref(0)
  // Residual level in dBc — see RESIDUAL_TAU_S in the kernel.
  const clipperResidualDbc = ref(-120)
  const clipperDelta = ref(false)
  const clipperInputLevels = ref([])
  const clipperOutputLevels = ref([])
  /**
   * The readout strip's damped readings.
   *
   * ⚠ DAMPED HERE RATHER THAN IN THE PANEL, and the first attempt did it there.
   * A raw per-frame value is unreadable however correct it is — but a second rAF
   * loop in the component is a second thing that has to be running, and when it
   * was not the lamp and the numeral simply froze. This loop is the one that
   * already reads the kernel; damping belongs beside the read, where a value
   * cannot be live in one place and stale in another.
   *
   * Constants are ClipLamp's, unchanged: a 700 ms hold falling at 2.5 dB/s, and a
   * numeral that steps ten times a second rather than sixty. The lamp is drawn
   * from the same held dB the numeral shows, so the light and the number can
   * never disagree.
   */
  const clipperReductionHeld = ref(0)
  const clipperReductionReadout = ref(0)
  const clipperEngagedReadout = ref(0)
  const reductionHold = createPeakHold({ holdMs: 700, fallPerSec: 2.5 })
  const reductionThrottle = createReadoutThrottle()
  let meterId = null
  let meterLastTs = 0

  function currentParams() {
    return {
      headroomDb: headroomDb.value,
      outputTrimDb: outputTrimDb.value,
      thresholdMode: thresholdMode.value,
      fixedThresholdDb: fixedThresholdDb.value,
      shape: shape.value,
      limiter: limiter.value,
      // Only when the tuning panel is open: on the shipped path emphasisDb must
      // stay absent so the kernel's pin governs, and forwarding a mirrored copy
      // of a pin is how a pin quietly stops being one.
      ...(tuningOn ? { emphasisDb: emphasisDb.value } : {}),
    }
  }

  /**
   * Params for the measurement pass. `outputTrimDb` is omitted because it is the
   * quantity being solved for — computeSoftClipperAutoMakeupDb ignores it anyway,
   * and sending it would suggest otherwise.
   */
  function measurementParams() {
    const { outputTrimDb: _ignored, ...rest } = currentParams()
    return rest
  }

  // A chain copy whose slot is removed is disposed (pluginCopies.js): nothing
  // it scheduled may run on, and a pass still in flight must land nowhere.
  life.onDispose(() => {
    makeupThrottle?.cancel()
    makeupSeq++
    clearTimeout(ceilingTimer)
    ceilingTimer = null
    ceilingSeq++
    choicesSeq++
  })

  // Whether this copy's file-following watchers are installed (see below).
  let following = false

  function useSoftClipper() {
    const { state, getAudioContext, hasSelection, replaceRegion, setPeakCache, startProcessing, endProcessing, pinActiveDocument, showToast } = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    function initChain() {
      const ctx = getAudioContext()
      const chain = getEffectChain(ctx)
      if (!chain.effects.find(e => e.id === softClipperEffect.id)) {
        chain.addEffect(softClipperEffect)
      }
      return chain
    }

    function startMeters(chain) {
      stopMeters()
      meterLastTs = 0
      function tick(ts) {
        const dtMs = meterLastTs ? ts - meterLastTs : 0
        meterLastTs = ts
        const nodes = chain.effects.find(e => e.id === softClipperEffect.id)?.nodes
        if (nodes) {
          clipperReduction.value = nodes.getReduction()
          clipperEngagedPct.value = nodes.getEngagedFraction() * 100
          clipperLiftDb.value = nodes.getLift()
          clipperResidualDbc.value = nodes.getResidualDbc()

          // Peak reduction is an instantaneous reading of the loudest transient,
          // so it needs a hold or the eye never catches it.
          clipperReductionHeld.value = reductionHold.push(
            Math.abs(clipperReduction.value), dtMs)
          if (reductionThrottle.due(dtMs)) {
            clipperReductionReadout.value = clipperReductionHeld.value
            // ⚠ ENGAGED IS THROTTLED BUT NOT HELD. It is already a 2 s average
            // inside the kernel (ENGAGED_TAU_S); holding a running average damps
            // a damped quantity twice, and `fallPerSec` is a dB rate that would
            // be applied to a percentage. It only needs to stop stepping at
            // 60 Hz.
            clipperEngagedReadout.value = clipperEngagedPct.value
          }
          const chCount = state.currentFile?.channels ?? 1
          clipperInputLevels.value = snapshotLevels(nodes.getInputLevels(chCount))
          clipperOutputLevels.value = snapshotLevels(nodes.getOutputLevels(chCount))
        }
        meterId = requestAnimationFrame(tick)
      }
      meterId = requestAnimationFrame(tick)
    }

    /**
     * The live scope ring, or null when nothing is running.
     *
     * A function rather than a ref, deliberately: this is ~1400 floats updating
     * at ~46 Hz feeding a canvas that redraws itself every frame anyway, and
     * routing it through reactivity would make Vue diff typed arrays for no
     * benefit. Same arrangement the resonance display uses.
     */
    function getScope() {
      const chain = getEffectChainIfExists()
      const nodes = chain?.effects.find(e => e.id === softClipperEffect.id)?.nodes
      return nodes?.getScope?.() ?? null
    }

    function stopMeters() {
      if (meterId !== null) {
        cancelAnimationFrame(meterId)
        meterId = null
      }
      clipperReduction.value = 0
      clipperEngagedPct.value = 0
      clipperReductionHeld.value = 0
      clipperReductionReadout.value = 0
      clipperEngagedReadout.value = 0
      reductionHold.reset(0)
      clipperLiftDb.value = 0
      clipperResidualDbc.value = -120
      clipperInputLevels.value = []
      clipperOutputLevels.value = []
    }

    function pushAllParams(chain) {
      for (const [name, value] of Object.entries(currentParams())) {
        chain.updateParam(softClipperEffect.id, name, value)
      }
      // Not in currentParams — deliberately, it is a monitoring mode and not a
      // parameter — so it needs restoring by hand when the preview comes back on.
      chain.effects.find(e => e.id === softClipperEffect.id)?.nodes
        ?.setMonitorDelta(clipperDelta.value)
    }

    /**
     * Hear only what the stage is removing.
     *
     * The most direct answer to the question this plugin actually raises — is
     * that grit or is that control — and one the meters cannot answer at all: at
     * the default the clipping blocks take a median of 0.3-0.4 dB, so the panel
     * can read idle while the residual is plainly audible. Nothing about the
     * file changes; Apply renders the processed output whatever this is set to.
     */
    function toggleDelta() {
      clipperDelta.value = !clipperDelta.value
      getEffectChainIfExists()?.effects
        .find(e => e.id === softClipperEffect.id)?.nodes
        ?.setMonitorDelta(clipperDelta.value)
    }

    function togglePreview() {
      const chain = initChain()
      clipperPreview.value = !clipperPreview.value
      chain.setEnabled(softClipperEffect.id, clipperPreview.value)

      if (clipperPreview.value) {
        pushAllParams(chain)
        startMeters(chain)
        // A ceiling in dBFS means nothing until it is placed against the
        // material, and the kernel's -10 default is arbitrary for any given
        // recording. Land on the default preset unless the user has already
        // chosen a ceiling this session.
        if (ceilingPreset.value === null && !userSetCeiling) applyCeilingPreset(openingPreset())
        measureCeilingChoices()
        // Also when the ceiling is already the user's and no preset runs — the
        // makeup still has to be measured for THIS region before anything sounds.
        scheduleAutoMakeup()
      } else {
        stopMeters()
      }
    }

    function pushParam(name, value) {
      if (!clipperPreview.value) return
      const chain = getEffectChain(getAudioContext())
      chain.updateParam(softClipperEffect.id, name, value)
    }

    /**
     * Re-measure the makeup for the current selection and settings and drive the
     * Output knob to it. Superseded by sequence number so a fast drag cannot land
     * an older measurement after a newer one.
     *
     * ⚠ ONE MEASUREMENT, NOT A CONVERGING LOOP, unlike the compressors' — the
     * trim is the kernel's final multiply, so the answer is exact rather than
     * approached. See computeSoftClipperAutoMakeupDb.
     */
    async function refreshAutoMakeup() {
      if (!autoMakeup.value || !clipperPreview.value) return
      if (!state.selection || !state.currentFile) return

      const { start, end } = state.selection
      const seq = ++makeupSeq
      autoMakeupBusy.value = true
      try {
        const makeupDb = await computeSoftClipperAutoMakeup(
          state.segments, start, end,
          measurementParams(),
          state.currentFile.sampleRate, state.currentFile.channels,
        )
        if (seq !== makeupSeq) return // a newer measurement is already in flight
        // The floor is 0 and the clamp against it is belt-and-braces: nothing in
        // the stage raises the peak, so `inputPeak / outPeak` is at least 1 and
        // a negative makeup is unreachable. The TOP is the one that binds — a
        // deep ceiling undershoots rather than overshooting, which is what keeps
        // "never hotter than the source" true at every setting.
        outputTrimDb.value = Math.max(
          SOFT_CLIPPER_MAKEUP_MIN_DB, Math.min(SOFT_CLIPPER_MAKEUP_MAX_DB, makeupDb))
        pushParam('outputTrimDb', outputTrimDb.value)
      } catch (err) {
        console.error('Soft Clipper auto makeup measurement failed:', err)
      } finally {
        if (seq === makeupSeq) autoMakeupBusy.value = false
      }
    }

    if (!makeupThrottle) makeupThrottle = createMeasureThrottle(refreshAutoMakeup)
    function scheduleAutoMakeup() {
      if (!autoMakeup.value) return
      makeupThrottle.schedule()
    }

    /**
     * Leave AUTO with the knob exactly where it stands, so going manual is a
     * takeover rather than a jump back to 0 dB. Any in-flight measurement is
     * discarded by sequence number so it cannot land afterwards and move a value
     * the user now owns.
     */
    function disableAutoMakeup() {
      autoMakeup.value = false
      makeupThrottle?.cancel()
      makeupSeq++
      autoMakeupBusy.value = false
    }

    function toggleAutoMakeup() {
      if (autoMakeup.value) disableAutoMakeup()
      else {
        autoMakeup.value = true
        refreshAutoMakeup()
      }
    }

    /**
     * Measure the region and put the ceiling where the named preset says.
     *
     * Superseded calls are discarded by sequence number, so clicking two presets
     * quickly — or dragging a selection edge under one — cannot land an older
     * measurement after a newer one.
     *
     * ⚠ A null measurement LEAVES THE CEILING ALONE. A region with no measurable
     * content has no sensible ceiling, and moving the knob to some fallback would
     * be worse than not moving it: the user asked for a value derived from this
     * material and there isn't one.
     */
    async function applyCeilingPreset(id) {
      const preset = presetById(id)
      if (!preset || !state.selection || !state.currentFile) return

      const { start, end } = state.selection
      const seq = ++ceilingSeq
      ceilingBusy.value = true
      try {
        const measured = await computeSoftClipperCeiling(
          state.segments, start, end, preset.percentile,
          state.currentFile.sampleRate, state.currentFile.channels,
        )
        if (seq !== ceilingSeq) return // a newer measurement is already in flight
        if (measured === null) return
        fixedThresholdDb.value = measured
        ceilingPreset.value = preset.id
        pushParam('fixedThresholdDb', measured)
        // A new ceiling is a new peak reduction, so the makeup that went with the
        // old one is stale the instant this lands.
        scheduleAutoMakeup()
      } catch (err) {
        console.error('Soft Clipper ceiling measurement failed:', err)
      } finally {
        if (seq === ceilingSeq) ceilingBusy.value = false
      }
    }

    /**
     * Measure what every preset would write for the current region.
     *
     * Superseded by sequence number like the setter itself, so a stale pass
     * cannot relabel the buttons after a newer region has been measured. A region
     * with nothing measurable leaves the labels EMPTY rather than stale: a button
     * offering a number from a region the user has navigated away from is worse
     * than one offering none.
     */
    async function measureCeilingChoices() {
      if (!state.selection || !state.currentFile) { ceilingChoices.value = {}; return }
      const { start, end } = state.selection
      const seq = ++choicesSeq
      try {
        const measured = await Promise.all(CEILING_PRESETS.map(preset =>
          computeSoftClipperCeiling(
            state.segments, start, end, preset.percentile,
            state.currentFile.sampleRate, state.currentFile.channels,
          )))
        if (seq !== choicesSeq) return
        const next = {}
        CEILING_PRESETS.forEach((preset, i) => {
          if (measured[i] !== null) next[preset.id] = measured[i]
        })
        ceilingChoices.value = next
      } catch (err) {
        console.error('Soft Clipper ceiling measurement failed:', err)
        ceilingChoices.value = {}
      }
    }

    /**
     * Write a preset's ceiling. A SETTER: it moves the knob and then has no
     * further claim on the value.
     *
     * ⚠ IT PREFERS THE ALREADY-MEASURED NUMBER — the one the button is printing —
     * over measuring again. Re-measuring could land on a different value than the
     * label promised if the region moved in between, and a button that writes
     * something other than what it says is the worst of the three states.
     */
    /**
     * Make `id` the preset the panel places the ceiling with — as if it were the
     * default — and place it now when the panel is previewing. A settings write
     * (a marketing page's "Try it" clip) uses this, so the panel lands where the
     * page's render did; the ceiling is still measured on this file.
     */
    function chooseCeilingPreset(id) {
      if (!presetById(id)) return
      startPreset = id
      startPresetDocId = pinActiveDocument('Soft Clipper ceiling').docId
      userSetCeiling = false
      if (clipperPreview.value) applyCeilingPreset(id)
    }

    /** The preset to place the ceiling with: the chosen one on its own document, the default anywhere else. */
    function openingPreset() {
      const docId = pinActiveDocument('Soft Clipper ceiling').docId
      return docId !== null && docId === startPresetDocId ? startPreset : DEFAULT_CEILING_PRESET
    }

    function setCeilingFromPreset(id) {
      const measured = ceilingChoices.value[id]
      if (!Number.isFinite(measured)) return
      fixedThresholdDb.value = measured
      userSetCeiling = true
      pushParam('fixedThresholdDb', measured)
      scheduleAutoMakeup()
    }

    /**
     * Re-run the current preset for a changed region, debounced.
     *
     * Only if a preset is actually active: once the user has turned the ceiling
     * by hand it is THEIR number, and moving it because the selection changed
     * would be the panel overwriting a deliberate choice.
     *
     * ⚠ IT ALSO HAS TO PLACE THE FIRST ONE. Opening the panel runs the default
     * preset, but that measurement needs a region and there may not be one yet —
     * the presets are disabled until there is, and the ceiling then sat at the
     * kernel's arbitrary -10 dBFS until the user clicked a button they had no
     * reason to think was waiting for them. The first selection is exactly the
     * moment the opening measurement becomes possible, so it runs then instead.
     * Still never over a hand-set ceiling.
     */
    function scheduleCeilingPreset() {
      if (ceilingTimer !== null) clearTimeout(ceilingTimer)
      ceilingTimer = setTimeout(() => {
        ceilingTimer = null
        // The LABELS always follow the region — they describe what a click would
        // do here, so they are wrong the moment the region moves.
        measureCeilingChoices()
        // The VALUE follows it only while it is still the panel's to place. Once
        // the ceiling has been set — by a preset click or by hand — it is the
        // user's number and a region change must not overwrite it.
        if (!userSetCeiling && clipperPreview.value) applyCeilingPreset(openingPreset())
        // ⚠ UNCONDITIONALLY, unlike the ceiling. The ceiling stops following the
        // region once the user has set it by hand, because it is then their
        // number. The makeup is never the user's number while AUTO is on — it is
        // a measurement of the region, so a new region makes the old one wrong.
        scheduleAutoMakeup()
      }, CEILING_DEBOUNCE_MS)
    }

    /**
     * Params that change how much PEAK the stage removes change how much makeup
     * is needed, so each re-measures. The Output knob itself does not — it is
     * the answer, not an input to it.
     */
    const syncHeadroom = (v) => { headroomDb.value = v; pushParam('headroomDb', v); scheduleAutoMakeup() }
    const syncLimiter = (v) => { limiter.value = v; pushParam('limiter', v); scheduleAutoMakeup() }

    /**
     * Which of the two faceplate positions the current `limiter` value is, or ''
     * when the admin knob has been put somewhere between them — see
     * limiterModeFor.
     */
    const limiterMode = computed(() => limiterModeFor(limiter.value))

    /**
     * ⚠ THIS CHANGES THE STAGE'S LATENCY, about 1.1 ms to 5.1 ms (50 samples to
     * 226 at 44.1 kHz, 242 at 48 — the lookahead is a fixed number of
     * milliseconds, so the count moves with the rate and the time does not).
     * The offline apply
     * path reads the latency per render, so what lands on the timeline is right
     * either way; what moves is the PREVIEW, which shifts by ~4 ms the moment the
     * switch is thrown. That is inherent to putting a lookahead in circuit and is
     * why the panel says so rather than hiding it.
     */
    function setLimiterMode(id) {
      const mode = limiterModeById(id)
      if (mode) syncLimiter(mode.limiter)
    }

    /** Latency of the current mode in ms, at the file's own rate. */
    function limiterLatencyMs(sampleRate) {
      return limiterModeLatencyMs(limiter.value, sampleRate)
    }
    const syncEmphasis = (v) => { emphasisDb.value = v; pushParam('emphasisDb', v); scheduleAutoMakeup() }
    /**
     * Touch-to-take-over: turning Output while AUTO is on switches AUTO off and
     * ACCEPTS the value rather than discarding it.
     *
     * Discarding it is what OptoSmooth shipped once, and it reads as a broken
     * knob — an "OptoSmooth at 75 with no makeup gain" comparison turned out to
     * carry 9.45 dB because setting the knob to 0 never took and nothing said so.
     * AUTO owns the value right up to the moment the user disagrees with it.
     */
    const syncOutputTrim = (v) => {
      if (autoMakeup.value) disableAutoMakeup()
      outputTrimDb.value = v
      pushParam('outputTrimDb', v)
    }
    const syncFixedThreshold = (v) => {
      fixedThresholdDb.value = v
      userSetCeiling = true
      // Hand-turned: it is no longer the preset's number, so stop claiming it is.
      ceilingPreset.value = null
      pushParam('fixedThresholdDb', v)
      scheduleAutoMakeup()
    }

    function setShape(v) {
      shape.value = v
      pushParam('shape', v)
      scheduleAutoMakeup()
    }

    function setThresholdMode(mode) {
      thresholdMode.value = mode
      pushParam('thresholdMode', mode)
      scheduleAutoMakeup()
    }

    /** Render [start, end) of `segments` with the current settings, uncommitted. */
    function renderRegion(segments, start, end) {
      return applySoftClipperRegion(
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
      const pin = pinActiveDocument('Soft Clipper')

      const wasPreviewing = clipperPreview.value
      if (wasPreviewing) togglePreview()

      startProcessing('Applying Soft Clipper...', pin.docId, pin)
      try {
        const buffer = await renderRegion(state.segments, start, end)
        pin.check()
        const bufferId = replaceRegion(start, end, buffer, 'Soft Clip', pin.docId, pin.selection)
        const cache = await computePeakCache(buffer, 256)
        setPeakCache(bufferId, cache)
        showToast('Soft Clipper applied')
        return true
      } catch (err) {
        console.error('Soft Clipper failed:', err)
        showToast(err instanceof DocumentSwitchedError ? err.message : 'Soft Clipper failed')
        // The window stays open on a failure: hand back the preview it had.
        if (wasPreviewing && !clipperPreview.value) togglePreview()
        return false
      } finally {
        endProcessing(pin.docId)
      }
    }

    function teardown() {
      stopMeters()
      // A measurement landing after the panel is gone would push a param at a
      // chain that is no longer previewing, and leave `busy` lit forever.
      if (ceilingTimer !== null) {
        clearTimeout(ceilingTimer)
        ceilingTimer = null
      }
      // BOTH counters, or a labelling pass still in flight lands after the panel
      // has closed and writes ceilings measured for a region nobody is looking at.
      ceilingSeq++
      choicesSeq++
      ceilingBusy.value = false
      // Same reasoning for the makeup: a pass still in flight would push a param
      // at a chain that is no longer previewing and leave `busy` lit forever.
      makeupThrottle?.cancel()
      makeupSeq++
      autoMakeupBusy.value = false
      // Leaving DELTA latched would hand the next session a residual-only
      // monitor under a header that no longer says so. Read off the chain rather
      // than a retained handle — apply() has already dropped the meter loop's.
      if (clipperDelta.value) {
        clipperDelta.value = false
        getEffectChainIfExists()?.effects
          .find(e => e.id === softClipperEffect.id)?.nodes?.setMonitorDelta(false)
      }
    }

    /**
     * The settings a chain slot renders with. Its ceiling and makeup are
     * MEASURED on the selection, so later in a chain they must be measured on
     * what the slots before it produced — what applying the plugins one at a
     * time would have measured — not on the unprocessed file the panel reads.
     * A ceiling the user set (by hand or from a preset button) is theirs and is
     * kept; one still following the region, and an AUTO makeup, are re-measured.
     * At the head of the chain the segments are the file's and nothing changes.
     */
    async function chainRenderParams(segments, start, end) {
      const params = currentParams()
      if (segments === state.segments) return params
      const { sampleRate, channels } = state.currentFile
      if (!userSetCeiling) {
        const preset = presetById(ceilingPreset.value ?? openingPreset())
        const measured = preset
          ? await computeSoftClipperCeiling(segments, start, end, preset.percentile, sampleRate, channels)
          : null
        if (measured !== null) params.fixedThresholdDb = measured
      }
      if (autoMakeup.value) {
        const { outputTrimDb: _ignored, ...rest } = params
        const makeupDb = await computeSoftClipperAutoMakeup(segments, start, end, rest, sampleRate, channels)
        params.outputTrimDb = Math.max(
          SOFT_CLIPPER_MAKEUP_MIN_DB, Math.min(SOFT_CLIPPER_MAKEUP_MAX_DB, makeupDb))
      }
      return params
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
          if (clipperPreview.value || isOpen(windowId)) scheduleCeilingPreset()
        }, { deep: true })
      })
    }

    // Whether the scope's timeline waveform is what this copy hears: a chain slot
    // with live slots ahead hears their output instead (usePluginChain.js).
    const scopeHearsFile = computed(() => hearsFile(softClipperEffect.id))

    registerChainPlugin({
      id: softClipperEffect.id,
      windowId,
      label: 'Soft Clipper',
      dispose: life.dispose,
      isActive: () => clipperPreview.value,
      setActive: (on) => { if (clipperPreview.value !== on) togglePreview() },
      render: async (segments, start, end) => applySoftClipperRegion(
        segments, start, end,
        await chainRenderParams(segments, start, end),
        state.currentFile.sampleRate, state.currentFile.channels,
      ),
      resume: () => startMeters(initChain()),
      suspend: teardown,
    })

    function openModal() {
      openWindow(windowId)
    }

    function closeModal() {
      closeWindow(windowId)
    }

    /**
     * Why the ceiling setters are greyed out, or null when they are live. A
     * setter MEASURES THE SELECTED REGION, so the reason is an instruction:
     * turn the plugin on, select a region, or wait for the measurement.
     */
    const ceilingDisabledReason = computed(() => {
      if (!clipperPreview.value) return 'Turn Soft Clipper on to measure a ceiling'
      if (!hasSelection.value) return 'Select a region — the preset measures its peaks'
      if (ceilingBusy.value) return 'Measuring…'
      return null
    })

    /**
     * The line under the CLIP / LIMIT switch: the mode table's own caption, or —
     * with the tuning knob between the two positions — where the limiter is and
     * what it costs at the file's rate, rather than lighting a position it is
     * not at.
     */
    const limiterCaption = computed(() => {
      const mode = LIMITER_MODES.find(m => m.id === limiterMode.value)
      if (mode) return mode.caption
      const sr = state.currentFile?.sampleRate ?? 44100
      return `limiter ${limiter.value} · ${limiterLatencyMs(sr).toFixed(1)} ms`
    })

    /**
     * The four ceiling setters, each with the dBFS it would write (null until
     * the region is measured) and whether the ceiling is holding it now.
     *
     * ⚠ THE HIGHLIGHT IS DERIVED, NOT REMEMBERED: the setter's own number
     * against the live ceiling, so it lights when they agree and goes out when
     * they do not — a stored "last clicked" flag went stale the moment the knob
     * or the line moved. A setter with no number is not ready, never optimistic.
     */
    const ceilingSetters = computed(() => CEILING_PRESETS.map((p) => {
      const db = ceilingChoices.value[p.id]
      const ready = Number.isFinite(db)
      return { ...p, db: ready ? db : null, ready, active: ready && Math.abs(db - fixedThresholdDb.value) <= SETTER_MATCH_DB }
    }))

    return {
      scopeHearsFile,
      headroomDb,
      outputTrimDb,
      autoMakeup,
      autoMakeupBusy,
      toggleAutoMakeup,
      SOFT_CLIPPER_MAKEUP_MIN_DB,
      SOFT_CLIPPER_MAKEUP_MAX_DB,
      thresholdMode,
      fixedThresholdDb,
      ceilingPreset,
      ceilingBusy,
      ceilingChoices,
      setCeilingFromPreset,
      chooseCeilingPreset,
      measureCeilingChoices,
      CEILING_PRESETS,
      shape,
      limiter,
      limiterMode,
      LIMITER_MODES,
      setLimiterMode,
      limiterLatencyMs,
      limiterCaption,
      ceilingDisabledReason,
      ceilingSetters,
      emphasisDb,
      tuningOn,
      clipperPreview,
      clipperReduction,
      clipperReductionHeld,
      clipperReductionReadout,
      clipperEngagedPct,
      clipperEngagedReadout,
      clipperLiftDb,
      clipperResidualDbc,
      clipperDelta,
      clipperInputLevels,
      clipperOutputLevels,
      getScope,
      hasSelection,
      togglePreview,
      toggleDelta,
      syncHeadroom,
      syncLimiter,
      syncEmphasis,
      syncOutputTrim,
      syncFixedThreshold,
      setThresholdMode,
      setShape,
      applyCeilingPreset,
      scheduleCeilingPreset,
      apply,
      teardown,
      openModal,
      closeModal,
    }
  }

  return useSoftClipper
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useSoftClipper(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useSoftClipper.builtCopies = () => copies.built()
