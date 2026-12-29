import { whenRegionSteps } from '../audio/regionAudio.js'
import { computed, ref, watch } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useWindows } from './useWindows.js'
import { hearsFile, registerChainPlugin } from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import { applyDeEsserPluginRegion, computePeakCache, measureDeEsserAutoAir } from '../audio/processing.js'
import { regionAlignSteps } from '../audio/analysisWindow.js'
import { ALIGN_TARGET_DBFS } from '../audio/dsp/inputAlign.js'
import { levelOffsetDbFor } from '../audio/deEsserProcessor.js'
import { getEffectChain, getEffectChainIfExists } from '../audio/effectChain.js'
import { deEsserEffect as soloDeEsserEffect, DE_ESSER_DEFAULTS } from '../audio/effects/deEsser.js'
import { splitAmount, amountSplitOf, SENSITIVITY_MAX_DB } from '../audio/deEsserParams.js'
import { softenLaw } from '../audio/deEsserSoftenStage.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const DE_ESSER_WINDOW_ID = 'de-esser'

/**
 * One copy of the plugin — the solo copy or the chain's (pluginCopies.js). Each
 * has its own state, its own node in the EffectChain and its own window.
 */
const copies = pluginCopies((copy, life) => {
  const deEsserEffect = effectForCopy(soloDeEsserEffect, copy)
  const windowId = idForCopy(DE_ESSER_WINDOW_ID, copy)

  // Reactive state shared by every caller of this copy.
  const hfAmount = ref(DE_ESSER_DEFAULTS.amount)
  // Lisp guard strength, 0–100 % (0 = off), and the Band corner.
  const hfGuard = ref(DE_ESSER_DEFAULTS.guard)
  const hfBand = ref(DE_ESSER_DEFAULTS.band)
  // The band-limited ResoTame ahead of the softener — an A/B of the pairing,
  // with fixed settings (see deEsserResoStage.js).
  const hfResoAmount = ref(DE_ESSER_DEFAULTS.resoAmount)
  // Soften: the onset softener at the end of the chain (deEsserSoftenStage.js),
  // on the panel in the slot Reso's knob had.
  const hfSoften = ref(DE_ESSER_DEFAULTS.soften)
  // Air makeup: Air Boost's curve after the cut — ONE value, the knob's. While AUTO
  // (`hfComp`) is on the measurement writes it (a fraction of the top end the
  // chain removes, deEsserAutoAir.js); touching the knob takes over.
  const hfAir = ref(DE_ESSER_DEFAULTS.air)
  const hfComp = ref(DE_ESSER_DEFAULTS.comp)
  const hfAirLossDb = ref(null)
  let autoAirTimer = null
  let autoAirSeq = 0
  // Bumped when the user takes the Air knob back from AUTO: a measurement that
  // started under AUTO may still report the loss, but must not move the knob.
  let autoOwnerSeq = 0
  // The detector's high-pass corner, Hz: raise it when bright vowels trip the cut.
  const hfDetect = ref(DE_ESSER_DEFAULTS.detect)
  const hfDetectHigh = ref(DE_ESSER_DEFAULTS.detectHigh)
  // VOICED: the lift follows the voicing, so it brightens vowels without
  // handing the cut back to the sibilants. STATIC: Air Boost's behaviour.
  const hfAirMode = ref(DE_ESSER_DEFAULTS.airMode)
  // How the reduction is taken: 0 all as the band cut, 100 all as a broadband duck.
  const hfDuck = ref(DE_ESSER_DEFAULTS.duck)
  // AMOUNT and SPLIT are a view over Duck (wide band) and EQ (split band), not a
  // third control: duck = amount x (1 - split), eq = amount x split, so the two
  // stages always share the Amount. Duck and EQ stay the state and what presets
  // store; the Split is remembered here because it cannot be read back from a
  // pair that is 0 / 0.
  const hfSplit = ref(amountSplitOf(DE_ESSER_DEFAULTS.duck, DE_ESSER_DEFAULTS.amount).split)
  const hfTotal = computed(() => amountSplitOf(hfDuck.value, hfAmount.value).total)
  const hfBroadband = ref(0)
  // DYNAMIC (Duck + EQ) or EVENT (one gain per "s", with lookahead) — see
  // DE_ESSER_MODES. EVENT has its own Amount, Threshold and Split.
  const hfMode = ref(DE_ESSER_DEFAULTS.mode)
  const hfEventAmount = ref(DE_ESSER_DEFAULTS.eventAmount)
  const hfEventThreshold = ref(DE_ESSER_DEFAULTS.eventThreshold)
  const hfEventSplit = ref(DE_ESSER_DEFAULTS.eventSplit)
  // ADVANCED: a Sensitivity offset (dB) on the threshold Amount sets, both
  // modes, acting only while Advanced is on (sensitivityDbOf).
  const hfAdvanced = ref(DE_ESSER_DEFAULTS.advanced)
  const hfSensitivity = ref(DE_ESSER_DEFAULTS.sensitivity)
  const hfEventCut = ref(0)
  // The file's gated RMS and the offset it puts on every detector level. A
  // property of the audio, measured, never a user setting.
  const hfFileLevelDb = ref(null)
  const hfLevelOffset = ref(0)
  let levelMeasuredFor = null
  // DELTA monitor: hear only what is being removed. Never part of the params
  // the apply path renders with.
  const hfDelta = ref(false)
  // AUDITION monitor: hear only what the detector hears (its band). Same rule as
  // DELTA, and the two are exclusive — one monitor tap at a time.
  const hfAudition = ref(false)
  const listenMode = () => (hfAudition.value ? 'sidechain' : hfDelta.value ? 'delta' : 'off')
  const hfPreview = ref(false)
  const hfReduction = ref(0)
  // The Reso stage's reduction and the Air lamp, read with the other meters.
  const hfReso = ref(0)
  const hfSoftenCut = ref(0)
  const hfAirLamp = ref(0)
  const hfThresholdLift = ref(0)
  const hfInputLevels = ref([])
  const hfOutputLevels = ref([])
  let meterId = null

  /**
   * Everything the plugin is taking off right now, dB: Duck + EQ, plus Reso
   * and Soften only while they are in (their meters hold a last value).
   */
  const hfTotalReduction = computed(() => hfReduction.value + hfBroadband.value
    + (hfMode.value === 'event' ? hfEventCut.value : 0)
    + (hfResoAmount.value > 0 ? hfReso.value : 0) + (hfSoften.value > 0 ? hfSoftenCut.value : 0))
  /** The deepest cut the Soften knob allows on one attack, dB (0 = off). */
  const hfSoftenDepthDb = computed(() => softenLaw(hfSoften.value).depthDb)

  function currentParams() {
    return {
      amount: hfAmount.value,
      // Pinned after listening, and off the panel: Context at 50 %, the rotator
      // on the detector only, a 40 ms release, and the fast release as each
      // vowel starts. The kernel keeps all four switchable for the bench and the
      // tests.
      context: DE_ESSER_DEFAULTS.context,
      rotator: DE_ESSER_DEFAULTS.rotator,
      release: DE_ESSER_DEFAULTS.release,
      vowelRelease: DE_ESSER_DEFAULTS.vowelRelease,
      shape: DE_ESSER_DEFAULTS.shape, // pinned
      guard: hfGuard.value,
      band: hfBand.value,
      resoAmount: hfResoAmount.value,
      soften: hfSoften.value,
      air: hfAir.value,
      comp: hfComp.value,
      airMode: hfAirMode.value,
      duck: hfDuck.value,
      detect: hfDetect.value,
      detectHigh: hfDetectHigh.value,
      levelOffset: hfLevelOffset.value,
      mode: hfMode.value,
      eventAmount: hfEventAmount.value,
      eventThreshold: hfEventThreshold.value,
      eventSplit: hfEventSplit.value,
      advanced: hfAdvanced.value,
      sensitivity: hfSensitivity.value,
    }
  }

  // A chain copy whose slot is removed is disposed (pluginCopies.js): nothing
  // it scheduled may run on, and a pass still in flight must land nowhere.
  life.onDispose(() => {
    clearTimeout(autoAirTimer)
    autoAirTimer = null
    autoAirSeq++
  })

  // Whether this copy's file-following watchers are installed (see below).
  let following = false

  function useDeEsser() {
    const {
      state, appState, getAudioContext, hasSelection, replaceRegion, setPeakCache,
      startProcessing, endProcessing, pinActiveDocument, showToast, totalDuration,
    } = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    function initChain() {
      const ctx = getAudioContext()
      const chain = getEffectChain(ctx)
      if (!chain.effects.find(e => e.id === deEsserEffect.id)) {
        chain.addEffect(deEsserEffect)
      }
      return chain
    }

    function nodesOf(chain) {
      return chain.effects.find(e => e.id === deEsserEffect.id)?.nodes
    }

    function startMeters(chain) {
      stopMeters()
      function tick() {
        const nodes = nodesOf(chain)
        if (nodes) {
          const chCount = state.currentFile?.channels ?? 1
          hfInputLevels.value = snapshotLevels(nodes.getInputLevels(chCount))
          hfOutputLevels.value = snapshotLevels(nodes.getOutputLevels(chCount))
          hfReduction.value = nodes.getReduction()
          hfThresholdLift.value = nodes.getThresholdLift()
          hfBroadband.value = nodes.getBroadband?.() ?? 0
          hfReso.value = nodes.getReso?.() ?? 0
          hfSoftenCut.value = nodes.getSoften?.() ?? 0
          hfEventCut.value = nodes.getEvent?.() ?? 0
          const lamps = nodes.getLamps?.()
          hfAirLamp.value = lamps?.air ?? 0
        }
        meterId = requestAnimationFrame(tick)
      }
      meterId = requestAnimationFrame(tick)
    }

    /**
     * The activity scope's ring and the input spectrum tap, or null while the
     * effect is not in the chain. Functions, not refs: canvases read them every
     * frame, and typed arrays have no business going through reactivity.
     */
    function getScope() {
      if (!hfPreview.value) return null
      return nodesOf(getEffectChain(getAudioContext()))?.getScope?.() ?? null
    }

    /** The detector against its threshold, `{ lvl, thr, sib }` in dB, or null; read every frame. */
    function getDetector() {
      if (!hfPreview.value) return null
      return nodesOf(getEffectChain(getAudioContext()))?.getDetector?.() ?? null
    }

    /** Freeze the scope while the transport is stopped; see the effect wrapper. */
    function holdScope(on) {
      if (!hfPreview.value) return
      nodesOf(getEffectChain(getAudioContext()))?.holdScope?.(on)
    }

    function clearScope() {
      if (!hfPreview.value) return
      nodesOf(getEffectChain(getAudioContext()))?.clearScope?.()
    }

    function getInputSpectrum() {
      if (!hfPreview.value) return null
      return nodesOf(getEffectChain(getAudioContext()))?.getInputSpectrum?.() ?? null
    }

    function stopMeters() {
      if (meterId !== null) {
        cancelAnimationFrame(meterId)
        meterId = null
      }
      hfInputLevels.value = []
      hfOutputLevels.value = []
      hfReduction.value = 0
      hfThresholdLift.value = 0
      hfBroadband.value = 0
      hfReso.value = 0
      hfSoftenCut.value = 0
      hfEventCut.value = 0
      hfAirLamp.value = 0
    }

    function pushAllParams(chain) {
      for (const [name, value] of Object.entries(currentParams())) {
        chain.updateParam(deEsserEffect.id, name, value)
      }
    }

    /**
     * Measure the file's level and move every detector threshold with it, so an
     * Amount setting means the same thing on a quiet recording and a hot one.
     *
     * ⚠ THE WHOLE FILE, NEVER THE SELECTION — the same rule OptoSmooth's input
     * alignment follows (see `regionAlignSteps`). Measured per selection, a phrase
     * and the paragraph containing it would get different thresholds, and the
     * same edit applied twice would disagree with itself. Same gated-RMS
     * statistic too, so the two plugins read one number for one file.
     */
    function refreshLevel(segments = state.segments) {
      if (!state.currentFile) return
      // `segments` is the document's timeline, or — during a chain apply — the
      // chain's running result, which is no revision of the document: always
      // measured, and recorded under a key no real revision matches.
      const own = segments === state.segments
      const key = own ? `${appState.activeDocumentId}:${state.revision}` : `${appState.activeDocumentId}:chain`
      if (own && levelMeasuredFor === key) return
      const end = totalDuration.value
      if (!(end > 0)) return
      // regionAlignSteps answers "how far below the alignment target", so the
      // gated level itself is the target minus that.
      const { sampleRate, channels } = state.currentFile
      // Recorded now, so a second call while the audio loads measures nothing twice.
      levelMeasuredFor = key
      // Done at once when the file's audio is in memory; otherwise a promise,
      // which an apply awaits and a preview lets land when it lands.
      return whenRegionSteps(segments, 0, end, () => regionAlignSteps(segments, 0, end, sampleRate, channels), (db) => {
        const gated = ALIGN_TARGET_DBFS - db
        hfFileLevelDb.value = gated
        hfLevelOffset.value = levelOffsetDbFor(gated)
        pushParam('levelOffset', hfLevelOffset.value)
        scheduleAutoAir()
      }, {
        cache: ['align', sampleRate, channels],
        current: () => !own || state.segments === segments,
        failed: () => { if (levelMeasuredFor === key) levelMeasuredFor = null },
      })
    }

    /**
     * Measure the chain's top-end loss and, while AUTO is on, set the Air knob from it.
     * Over the selection (the usual capped window), since that is what apply
     * will render; the whole file when nothing is selected. Stale answers — a
     * newer request went out, or AUTO was dropped meanwhile — are discarded.
     */
    async function refreshAutoAir(segments = state.segments) {
      if (!state.currentFile) return
      const sel = state.selection
      const start = sel ? sel.start : 0
      const end = sel ? sel.end : totalDuration.value
      if (!(end > start)) return
      const seq = ++autoAirSeq
      const owner = autoOwnerSeq
      try {
        const { lossDb, airDb } = await measureDeEsserAutoAir(
          segments, start, end, currentParams(),
          state.currentFile.sampleRate, state.currentFile.channels,
        )
        if (seq !== autoAirSeq) return
        // The HF LOST readout follows the cut whether or not AUTO is on — but
        // only while the preview runs: bypassed, the panel cleared it, and a
        // pass that was already in flight must not put it back.
        if (hfPreview.value) hfAirLossDb.value = lossDb
        if (!hfComp.value || owner !== autoOwnerSeq) return
        // AUTO owns the knob: the measurement IS its value.
        hfAir.value = airDb
        pushParam('air', airDb)
      } catch (err) {
        console.error('Satin De-Esser auto Air failed:', err)
      }
    }

    /** Re-measure shortly after the last change: every control that moves the cut moves the answer. */
    function scheduleAutoAir() {
      // Runs with AUTO off too: the panel's HF LOST bar reads the measured loss.
      if (!hfComp.value && !hfPreview.value) return
      clearTimeout(autoAirTimer)
      autoAirTimer = setTimeout(refreshAutoAir, 250)
    }

    /** The AUTO pill. On: the measurement takes the knob. Off: the knob keeps what it holds. */
    function syncComp(on) {
      if (!on) {
        disableAuto()
        return
      }
      hfComp.value = true
      pushParam('comp', true)
      scheduleAutoAir()
    }

    function togglePreview() {
      const chain = initChain()
      hfPreview.value = !hfPreview.value
      chain.setEnabled(deEsserEffect.id, hfPreview.value)

      if (hfPreview.value) {
        refreshLevel()
        pushAllParams(chain)
        scheduleAutoAir()
        nodesOf(chain)?.setListen(listenMode())
        startMeters(chain)
      } else {
        // Bypassed, there is nothing to hear in the delta.
        hfDelta.value = false
        hfAudition.value = false
        stopMeters()
        // HF LOST reads the live chain: with nothing playing through it the
        // last figure would describe a selection (or file) no longer in view.
        hfAirLossDb.value = null
        // With AUTO off nothing else wants the pending pass: drop it, and
        // retire one in flight. (AUTO on still owns the knob, so it runs.)
        if (!hfComp.value) {
          clearTimeout(autoAirTimer)
          autoAirTimer = null
          autoAirSeq++
        }
      }
    }

    function pushParam(name, value) {
      if (!hfPreview.value) return
      const chain = getEffectChain(getAudioContext())
      chain.updateParam(deEsserEffect.id, name, value)
    }

    function syncAmount(v) {
      hfAmount.value = v
      pushParam('amount', v)
      scheduleAutoAir()
    }

    function syncDuck(v) {
      hfDuck.value = v
      pushParam('duck', v)
      scheduleAutoAir()
    }

    function syncAirMode(v) {
      hfAirMode.value = v
      pushParam('airMode', v)
    }

    /**
     * The Air knob. Touching it while AUTO is on takes over: AUTO drops, and any
     * measurement still in flight is discarded so it cannot land afterwards and
     * move a knob the user now owns. The value stays where they put it.
     */
    function syncAir(v) {
      if (hfComp.value) disableAuto()
      hfAir.value = v
      pushParam('air', v)
    }

    function disableAuto() {
      hfComp.value = false
      autoOwnerSeq++
      pushParam('comp', false)
    }

    function syncDetect(v) {
      hfDetect.value = v
      pushParam('detect', v)
      scheduleAutoAir()
    }

    function syncDetectHigh(v) {
      hfDetectHigh.value = v
      pushParam('detectHigh', v)
      scheduleAutoAir()
    }

    function syncResoAmount(v) {
      hfResoAmount.value = v
      pushParam('resoAmount', v)
      scheduleAutoAir()
    }

    // Soften acts on onsets only, so it does not move AUTO's measurement.
    function syncSoften(v) {
      hfSoften.value = v
      pushParam('soften', v)
    }

    function syncGuard(v) {
      hfGuard.value = v
      pushParam('guard', v)
      scheduleAutoAir()
    }

    function syncBand(v) {
      hfBand.value = v
      pushParam('band', v)
      scheduleAutoAir()
    }

    /** DYNAMIC or EVENT. Moves the cut, so AUTO's measurement follows. */
    function syncMode(v) {
      if (v !== 'dynamic' && v !== 'event') return
      hfMode.value = v
      pushParam('mode', v)
      scheduleAutoAir()
    }

    function syncEventAmount(v) {
      hfEventAmount.value = v
      pushParam('eventAmount', v)
      scheduleAutoAir()
    }

    function syncEventThreshold(v) {
      hfEventThreshold.value = v
      pushParam('eventThreshold', v)
      scheduleAutoAir()
    }

    function syncEventSplit(v) {
      hfEventSplit.value = v
      pushParam('eventSplit', v)
      scheduleAutoAir()
    }

    function syncAdvanced(v) {
      hfAdvanced.value = !!v
      pushParam('advanced', hfAdvanced.value)
      scheduleAutoAir()
    }

    function syncSensitivity(v) {
      const n = Math.min(SENSITIVITY_MAX_DB, Math.max(-SENSITIVITY_MAX_DB, Number(v) || 0))
      hfSensitivity.value = n
      pushParam('sensitivity', n)
      if (hfAdvanced.value) scheduleAutoAir()
    }

    /**
     * The panel's Sensitivity knob, which works like HF Restore's: while AUTO is
     * lit (ADVANCED off) it shows the offset in effect, 0 dB, and turning it takes
     * over — AUTO drops and the knob's value is the offset. Preset loads go
     * through syncAdvanced / syncSensitivity, which never flip each other.
     */
    function turnSensitivity(v) {
      if (!hfAdvanced.value) syncAdvanced(true)
      syncSensitivity(v)
    }

    /** Spread an Amount over the two stages by the Split (the % that goes to the EQ). */
    function spread(total, split) {
      const { duck, amount } = splitAmount(total, split)
      syncDuck(duck)
      syncAmount(amount)
    }

    function syncTotal(v) {
      spread(v, hfSplit.value)
    }

    function syncSplit(v) {
      hfSplit.value = v
      spread(hfTotal.value, v)
    }

    /**
     * A preset's controls, through the same paths a knob turn takes. The Air
     * Mode is pinned (VOICED) and the measured values (AUTO's measured figure, the
     * file's level) are not preset params, so neither arrives here.
     */
    function applyParams(p) {
      const set = (key, ref, sync) => { if (p[key] !== undefined && p[key] !== ref.value) sync(p[key]) }
      set('duck', hfDuck, syncDuck)
      set('amount', hfAmount, syncAmount)
      set('guard', hfGuard, syncGuard)
      set('band', hfBand, syncBand)
      set('detect', hfDetect, syncDetect)
      set('detectHigh', hfDetectHigh, syncDetectHigh)
      // AUTO first: when it is on the measurement owns the Air, and a preset's
      // stored value must not take the knob over.
      set('comp', hfComp, syncComp)
      if (!hfComp.value) set('air', hfAir, syncAir)
      set('soften', hfSoften, syncSoften)
      set('mode', hfMode, syncMode)
      set('eventAmount', hfEventAmount, syncEventAmount)
      set('eventSplit', hfEventSplit, syncEventSplit)
      set('advanced', hfAdvanced, syncAdvanced)
      set('sensitivity', hfSensitivity, syncSensitivity)
      // The Split follows what the preset put in the two stages (kept when both are 0).
      const { split } = amountSplitOf(hfDuck.value, hfAmount.value)
      if (split !== null) hfSplit.value = split
    }

    function toggleDelta() {
      if (!hfPreview.value) return
      hfDelta.value = !hfDelta.value
      if (hfDelta.value) hfAudition.value = false
      nodesOf(getEffectChain(getAudioContext()))?.setListen(listenMode())
    }

    function toggleAudition() {
      if (!hfPreview.value) return
      hfAudition.value = !hfAudition.value
      if (hfAudition.value) hfDelta.value = false
      nodesOf(getEffectChain(getAudioContext()))?.setListen(listenMode())
    }

    /** What apply re-measures first, so it renders with exact rather than live values. */
    async function prepareApply(segments = state.segments) {
      await refreshLevel(segments)
      // With AUTO on, render with the Air measured for exactly these settings, not
      // whatever a debounced request last left on the knob.
      if (hfComp.value) {
        clearTimeout(autoAirTimer)
        await refreshAutoAir(segments)
      }
    }

    /** Render [start, end) of `segments` with the current settings, uncommitted. */
    function renderRegion(segments, start, end) {
      return applyDeEsserPluginRegion(
        segments, start, end,
        currentParams(),
        state.currentFile.sampleRate, state.currentFile.channels,
      )
    }

    async function apply() {
      if (!state.selection) return false
      const { start, end } = state.selection
      // Pinned to the document Apply was pressed on: tabs stay usable while it
      // renders, and `state` follows the active one (pinActiveDocument).
      const pin = pinActiveDocument('Satin De-Esser')

      const wasPreviewing = hfPreview.value
      if (wasPreviewing) togglePreview()
      await prepareApply()

      startProcessing('Applying Satin De-Esser...', pin.docId, pin)
      try {
        const buffer = await renderRegion(state.segments, start, end)
        pin.check()
        const bufferId = replaceRegion(start, end, buffer, 'Satin De-Esser', pin.docId, pin.selection)
        const cache = await computePeakCache(buffer, 256)
        setPeakCache(bufferId, cache)
        showToast('Satin De-Esser applied')
        return true
      } catch (err) {
        console.error('Satin De-Esser failed:', err)
        showToast(err instanceof DocumentSwitchedError ? err.message : 'Satin De-Esser failed')
        // The window stays open on a failure: hand back the preview it had.
        if (wasPreviewing && !hfPreview.value) togglePreview()
        return false
      } finally {
        endProcessing(pin.docId)
      }
    }

    function teardown() {
      stopMeters()
      // Delta is a monitoring aid; never leave the chain auditioning it after
      // the window closes.
      hfDelta.value = false
      hfAudition.value = false
      const chain = getEffectChainIfExists()
      if (chain) nodesOf(chain)?.setListen('off')
    }

    // The measurements that follow the selection and the file run for as long
    // as this copy can be HEARD, not only while its window is open: a chain
    // slot keeps playing with its window closed, and its preview would
    // otherwise keep the last selection's numbers. Installed once per copy,
    // in the copy's own scope, so they stop when a removed slot is disposed.
    if (!following) {
      following = true
      life.scope.run(() => {
        const { appState } = useEditorState()
        watch(() => state.selection, () => {
          if (hfPreview.value) scheduleAutoAir()
        }, { deep: true })
        watch(() => [state.revision, appState.activeDocumentId], () => {
          if (hfPreview.value) refreshLevel()
        })
        // Another file's HF LOST figure is not this one's: blank it until the
        // next measurement lands.
        watch(() => appState.activeDocumentId, () => { hfAirLossDb.value = null })
      })
    }

    // Whether the scope's timeline waveform is what this copy hears: a chain slot
    // with live slots ahead hears their output instead (usePluginChain.js).
    const scopeHearsFile = computed(() => hearsFile(deEsserEffect.id))

    registerChainPlugin({
      id: deEsserEffect.id,
      windowId,
      label: 'Satin De-Esser',
      dispose: life.dispose,
      isActive: () => hfPreview.value,
      setActive: (on) => { if (hfPreview.value !== on) togglePreview() },
      render: async (segments, start, end) => {
        await prepareApply(segments)
        return renderRegion(segments, start, end)
      },
      resume: () => startMeters(initChain()),
      suspend: teardown,
    })

    function openModal() {
      openWindow(windowId)
    }

    function closeModal() {
      closeWindow(windowId)
    }

    return {
      scopeHearsFile,
      hfAmount,
      hfResoAmount,
      hfSoften,
      hfSoftenCut,
      hfAir,
      hfComp,
      hfAirLossDb,
      hfDetect,
      hfDetectHigh,
      hfAudition,
      hfAirMode,
      hfDuck,
      hfBroadband,
      hfMode,
      hfEventAmount,
      hfEventThreshold,
      hfEventSplit,
      hfAdvanced,
      hfSensitivity,
      hfEventCut,
      syncMode,
      syncEventAmount,
      syncEventThreshold,
      syncEventSplit,
      syncAdvanced,
      syncSensitivity,
      turnSensitivity,
      hfSplit,
      hfTotal,
      hfGuard,
      hfBand,
      hfFileLevelDb,
      hfLevelOffset,
      hfDelta,
      hfPreview,
      hfReduction,
      hfTotalReduction, hfSoftenDepthDb,
      hfReso,
      hfAirLamp,
      getScope,
      getDetector,
      holdScope,
      clearScope,
      getInputSpectrum,
      hfThresholdLift,
      hfInputLevels,
      hfOutputLevels,
      hasSelection,
      togglePreview,
      syncAmount,
      syncResoAmount,
      syncSoften,
      syncAir,
      syncComp,
      syncDetect,
      syncDetectHigh,
      refreshAutoAir,
      scheduleAutoAir,
      syncAirMode,
      syncDuck,
      syncTotal,
      syncSplit,
      syncGuard,
      syncBand,
      applyParams,
      toggleDelta,
      toggleAudition,
      refreshLevel,
      apply,
      teardown,
      openModal,
      closeModal,
    }
  }

  return useDeEsser
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useDeEsser(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useDeEsser.builtCopies = () => copies.built()
