import { reactive, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { useWindows } from './useWindows.js'
import { registerChainPlugin } from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import { applyMouthClickRegion } from '../audio/processing.js'
import { getEffectChain, getEffectChainIfExists } from '../audio/effectChain.js'
import { mouthClickEffect as soloMouthClickEffect, MOUTH_CLICK_DEFAULTS } from '../audio/effects/mouthClick.js'
import { FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ, CLICK_LENGTH_IDS } from '../audio/mouthClickParams.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const MOUTH_CLICK_WINDOW_ID = 'mouth-click'

/**
 * One copy of the plugin — the solo copy or the chain's (pluginCopies.js). Each
 * has its own state, its own node in the EffectChain and its own window.
 *
 * Nothing here is measured: the detector is relative to the audio's own
 * neighbourhood, so there is no file level to align to and no makeup.
 */
const copies = pluginCopies((copy, life) => {
  const mouthClickEffect = effectForCopy(soloMouthClickEffect, copy)
  const windowId = idForCopy(MOUTH_CLICK_WINDOW_ID, copy)

  const mcParams = reactive({ ...MOUTH_CLICK_DEFAULTS })
  const mcPreview = ref(false)
  // DELTA monitor: hear only what is being removed. Never part of the params
  // the apply path renders with.
  const mcDelta = ref(false)
  const mcClicks = ref(0)
  const mcRemovedDb = ref(-Infinity)
  const mcInputLevels = ref([])
  const mcOutputLevels = ref([])
  let meterId = null

  function useMouthClick() {
    const { state, getAudioContext, showToast } = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    function initChain() {
      const chain = getEffectChain(getAudioContext())
      if (!chain.effects.find(e => e.id === mouthClickEffect.id)) chain.addEffect(mouthClickEffect)
      return chain
    }

    function nodesOf(chain) {
      return chain.effects.find(e => e.id === mouthClickEffect.id)?.nodes
    }

    function liveNodes() {
      if (!mcPreview.value) return null
      return nodesOf(getEffectChain(getAudioContext())) ?? null
    }

    function startMeters(chain) {
      stopMeters()
      function tick() {
        const nodes = nodesOf(chain)
        if (nodes) {
          const chCount = state.currentFile?.channels ?? 1
          mcInputLevels.value = snapshotLevels(nodes.getInputLevels(chCount))
          mcOutputLevels.value = snapshotLevels(nodes.getOutputLevels(chCount))
          mcClicks.value = nodes.getCount()
          mcRemovedDb.value = nodes.getRemovedDb()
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
      mcInputLevels.value = []
      mcOutputLevels.value = []
      mcRemovedDb.value = -Infinity
    }

    function pushParam(name, value) {
      if (!mcPreview.value) return
      getEffectChain(getAudioContext()).updateParam(mouthClickEffect.id, name, value)
    }

    function togglePreview() {
      const chain = initChain()
      mcPreview.value = !mcPreview.value
      chain.setEnabled(mouthClickEffect.id, mcPreview.value)
      if (mcPreview.value) {
        for (const [name, value] of Object.entries(mcParams)) {
          chain.updateParam(mouthClickEffect.id, name, value)
        }
        nodesOf(chain)?.setListen(mcDelta.value ? 'delta' : 'off')
        startMeters(chain)
      } else {
        // Bypassed, there is nothing to hear in the delta.
        mcDelta.value = false
        stopMeters()
      }
    }

    const RANGES = { sensitivity: [0, 100], frequency: [FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ] }

    /** Set one user-facing param, clamped to its travel. */
    function syncParam(name, value) {
      if (name === 'length') {
        if (!CLICK_LENGTH_IDS.includes(value)) return
        mcParams.length = value
        pushParam('length', value)
        return
      }
      const range = RANGES[name]
      const v = Number(value)
      if (!range || !Number.isFinite(v)) return
      const clamped = Math.min(range[1], Math.max(range[0], v))
      mcParams[name] = clamped
      pushParam(name, clamped)
    }

    function toggleDelta() {
      if (!mcPreview.value) return
      mcDelta.value = !mcDelta.value
      liveNodes()?.setListen(mcDelta.value ? 'delta' : 'off')
    }

    /** The scope's ring, or null while the effect is not in the chain. */
    function getScope() {
      return liveNodes()?.getScope() ?? null
    }

    function holdScope(on) {
      liveNodes()?.holdScope(on)
    }

    function clearScope() {
      liveNodes()?.clearScope()
    }

    /** Zero the click counter on the panel. */
    function resetCount() {
      liveNodes()?.resetCount()
      mcClicks.value = 0
    }

    function renderRegion(segments, start, end, sampleRate, channels) {
      return applyMouthClickRegion(segments, start, end, { ...mcParams }, sampleRate, channels)
    }

    async function apply() {
      if (!state.selection) return false
      const { start, end } = state.selection
      const wasPreviewing = mcPreview.value
      if (wasPreviewing) togglePreview()
      // The shared render-and-commit (pin, processing overlay, peak cache,
      // refusal on a tab switch): CLAUDE.md, "Pin every apply to its document".
      const out = await applyToRegion({
        what: 'ClickTame Mouth De-click',
        label: 'ClickTame Mouth De-click',
        busy: 'Removing mouth clicks...',
        start,
        end,
        render: async ({ segments, start: a, end: b, sampleRate, channels }) => ({
          buffer: await renderRegion(segments, a, b, sampleRate, channels),
        }),
      })
      if (out) {
        showToast('Mouth clicks removed')
        return true
      }
      // The window stays open on a failure: hand back the preview it had.
      if (wasPreviewing && !mcPreview.value) togglePreview()
      return false
    }

    function teardown() {
      stopMeters()
      // Delta is a monitoring aid; never leave the chain auditioning it after
      // the window closes.
      mcDelta.value = false
      const chain = getEffectChainIfExists()
      if (chain) nodesOf(chain)?.setListen('off')
    }

    registerChainPlugin({
      id: mouthClickEffect.id,
      windowId,
      label: 'ClickTame Mouth De-click',
      dispose: life.dispose,
      isActive: () => mcPreview.value,
      setActive: (on) => { if (mcPreview.value !== on) togglePreview() },
      render: (segments, start, end) => {
        const file = state.currentFile
        return renderRegion(segments, start, end, file.sampleRate, file.channels)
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
      mcParams,
      mcPreview,
      mcDelta,
      mcClicks,
      mcRemovedDb,
      mcInputLevels,
      mcOutputLevels,
      togglePreview,
      syncParam,
      toggleDelta,
      getScope,
      holdScope,
      clearScope,
      resetCount,
      apply,
      teardown,
      openModal,
      closeModal,
    }
  }

  return useMouthClick
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useMouthClick(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useMouthClick.builtCopies = () => copies.built()
