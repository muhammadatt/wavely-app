import { ref } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useWindows } from './useWindows.js'
import { registerChainPlugin } from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import { applyAirBandRegion, computePeakCache } from '../audio/processing.js'
import { getEffectChain } from '../audio/effectChain.js'
import { airBandEffect as soloAirBandEffect, AIR_BAND_DEFAULTS } from '../audio/effects/airBand.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'
import { airBandSections } from '../audio/airBandProcessor.js'
import { magnitudeResponseDb } from '../audio/dsp/biquad.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const AIR_BAND_WINDOW_ID = 'air-band'

/**
 * One copy of the plugin — the solo copy or the chain's (pluginCopies.js). Each
 * has its own state, its own node in the EffectChain and its own window.
 */
const copies = pluginCopies((copy, life) => {
  const airBandEffect = effectForCopy(soloAirBandEffect, copy)
  const windowId = idForCopy(AIR_BAND_WINDOW_ID, copy)

  // Reactive state shared by every caller of this copy.
  const airBandAir = ref(AIR_BAND_DEFAULTS.air)
  const airBandOutput = ref(AIR_BAND_DEFAULTS.output)
  const airBandPreview = ref(false)
  const airBandInputLevels = ref([])
  const airBandOutputLevels = ref([])
  let meterId = null

  function currentParams() {
    return {
      air: airBandAir.value,
      output: airBandOutput.value,
    }
  }

  function useAirBand() {
    const {
      state, getAudioContext, hasSelection, replaceRegion, setPeakCache,
      startProcessing, endProcessing, pinActiveDocument, showToast,
    } = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    function initChain() {
      const ctx = getAudioContext()
      const chain = getEffectChain(ctx)
      if (!chain.effects.find(e => e.id === airBandEffect.id)) {
        chain.addEffect(airBandEffect)
      }
      return chain
    }

    function startMeters(chain) {
      stopMeters()
      function tick() {
        const nodes = chain.effects.find(e => e.id === airBandEffect.id)?.nodes
        if (nodes) {
          // Only meter channels the source really has: the splitter is
          // discrete, so asking for stereo on a mono file adds a dead bar.
          const chCount = state.currentFile?.channels ?? 1
          airBandInputLevels.value = snapshotLevels(nodes.getInputLevels(chCount))
          airBandOutputLevels.value = snapshotLevels(nodes.getOutputLevels(chCount))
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
      airBandInputLevels.value = []
      airBandOutputLevels.value = []
    }

    function pushAllParams(chain) {
      for (const [name, value] of Object.entries(currentParams())) {
        chain.updateParam(airBandEffect.id, name, value)
      }
    }

    function togglePreview() {
      const chain = initChain()
      airBandPreview.value = !airBandPreview.value
      chain.setEnabled(airBandEffect.id, airBandPreview.value)

      if (airBandPreview.value) {
        pushAllParams(chain)
        startMeters(chain)
      } else {
        stopMeters()
      }
    }

    function pushParam(name, value) {
      if (!airBandPreview.value) return
      const chain = getEffectChain(getAudioContext())
      chain.updateParam(airBandEffect.id, name, value)
    }

    function syncAir(v) {
      airBandAir.value = v
      pushParam('air', v)
    }

    function syncOutput(v) {
      airBandOutput.value = v
      pushParam('output', v)
    }

    /** A preset's controls, through the same paths a knob turn takes. */
    function applyParams(p) {
      if (p.air !== undefined) syncAir(p.air)
      if (p.output !== undefined) syncOutput(p.output)
    }

    /** Render [start, end) of `segments` with the current settings, uncommitted. */
    function renderRegion(segments, start, end) {
      return applyAirBandRegion(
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
      const pin = pinActiveDocument('AirBoost')

      const wasPreviewing = airBandPreview.value
      if (wasPreviewing) togglePreview()

      startProcessing('Applying AirBoost...', pin.docId, pin)
      try {
        const buffer = await renderRegion(state.segments, start, end)
        pin.check()
        const bufferId = replaceRegion(start, end, buffer, 'AirBoost', pin.docId, pin.selection)
        const cache = await computePeakCache(buffer, 256)
        setPeakCache(bufferId, cache)
        showToast('AirBoost applied')
        return true
      } catch (err) {
        console.error('AirBoost failed:', err)
        showToast(err instanceof DocumentSwitchedError ? err.message : 'AirBoost failed')
        // The window stays open on a failure: hand back the preview it had.
        if (wasPreviewing && !airBandPreview.value) togglePreview()
        return false
      } finally {
        endProcessing(pin.docId)
      }
    }

    function teardown() {
      stopMeters()
    }

    registerChainPlugin({
      id: airBandEffect.id,
      windowId,
      label: 'AirBoost',
      dispose: life.dispose,
      isActive: () => airBandPreview.value,
      setActive: (on) => { if (airBandPreview.value !== on) togglePreview() },
      render: renderRegion,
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
     * The Air curve's frequency response at `freqs`, dB, at the file's rate
     * (44.1 kHz before a file is loaded) — what the panel draws.
     */
    function responseDb(freqs) {
      const sr = state.currentFile?.sampleRate ?? 44100
      return magnitudeResponseDb(airBandSections(sr, airBandAir.value), freqs, sr)
    }

    return {
      responseDb,
      airBandAir,
      airBandOutput,
      airBandPreview,
      airBandInputLevels,
      airBandOutputLevels,
      hasSelection,
      togglePreview,
      syncAir,
      syncOutput,
      applyParams,
      apply,
      teardown,
      openModal,
      closeModal,
    }
  }

  return useAirBand
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useAirBand(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useAirBand.builtCopies = () => copies.built()
