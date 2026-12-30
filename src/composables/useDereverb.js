import { ref, watch } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useEntitlements } from './useEntitlements.js'
import { useWindows } from './useWindows.js'
import { registerChainPlugin } from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import { applyDereverbRegion, computePeakCache } from '../audio/processing.js'
import { getEffectChain, getEffectChainIfExists } from '../audio/effectChain.js'
import { dereverbEffect as soloDereverbEffect, DEREVERB_DEFAULTS, DEREVERB_BENCH_DEFAULTS } from '../audio/effects/dereverb.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const DEREVERB_WINDOW_ID = 'dereverb'

export { DEREVERB_DEFAULTS, DEREVERB_BENCH_DEFAULTS }

/**
 * Dereverb — online WPE (src/audio/dsp/wpeOnline.js), live in the playback
 * chain and as a Plugin Chain slot.
 *
 * The filter LEARNS THE ROOM AS IT PLAYS: it starts from nothing when the
 * plugin is switched on or the file changes, and is converged within a couple
 * of seconds of speech (forgetting factor 0.99 at a 512 hop, ~1.2 s of memory).
 * Apply renders with DEREVERB_PREROLL_S of the audio before the selection so it
 * arrives converged too.
 *
 * ⚠ RUN IT BEFORE SPECTRAL DENOISE AND BEFORE COMPRESSION: WPE models a fixed
 * linear room, which a denoiser's or a compressor's moving gains are not.
 *
 * Preview free; Apply needs Pro (`dereverb` in src/auth/plans.js).
 */
const copies = pluginCopies((copy, life) => {
  const effect = effectForCopy(soloDereverbEffect, copy)
  const windowId = idForCopy(DEREVERB_WINDOW_ID, copy)

  const mix = ref(DEREVERB_DEFAULTS.mix)
  // Bench only (DereverbModal, dev builds): not in pluginSettingsExtra, so
  // never saved, shared or carried per file.
  const delay = ref(DEREVERB_BENCH_DEFAULTS.delay)
  const memory = ref(DEREVERB_BENCH_DEFAULTS.memory)
  const engaged = ref(false)
  const delta = ref(false)
  const inputLevels = ref([])
  const outputLevels = ref([])
  let meterId = null
  let following = false

  function useDereverb() {
    const {
      state, appState, getAudioContext, replaceRegion, setPeakCache,
      startProcessing, endProcessing, pinActiveDocument, showToast,
    } = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    const nodesOf = chain => chain.effects.find(e => e.id === effect.id)?.nodes ?? null

    function initChain() {
      const chain = getEffectChain(getAudioContext())
      if (!chain.effects.find(e => e.id === effect.id)) chain.addEffect(effect)
      return chain
    }

    function startMeters(chain) {
      stopMeters()
      function tick() {
        const nodes = nodesOf(chain)
        if (nodes) {
          const ch = state.currentFile?.channels ?? 1
          inputLevels.value = snapshotLevels(nodes.getInputLevels(ch))
          outputLevels.value = snapshotLevels(nodes.getOutputLevels(ch))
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
      inputLevels.value = []
      outputLevels.value = []
    }

    function toggleEngaged() {
      const chain = initChain()
      engaged.value = !engaged.value
      chain.setEnabled(effect.id, engaged.value)
      if (engaged.value) {
        // A copy turned back on may have been off across a tab switch (the
        // watcher below resets only an engaged copy): start from no room.
        nodesOf(chain)?.reset()
        chain.updateParam(effect.id, 'mix', mix.value)
        chain.updateParam(effect.id, 'delay', delay.value)
        chain.updateParam(effect.id, 'memory', memory.value)
        startMeters(chain)
      } else {
        clearDelta()
        stopMeters()
      }
    }

    function toggleDelta() {
      delta.value = !delta.value
      const nodes = engaged.value ? nodesOf(getEffectChain(getAudioContext())) : null
      nodes?.setDelta(delta.value)
      if (!engaged.value) delta.value = false
    }

    // DELTA off, in the ref AND the node — the node keeps playing what is
    // removed until told otherwise, whether the copy is engaged or not.
    function clearDelta() {
      delta.value = false
      const chain = getEffectChainIfExists()
      if (chain) nodesOf(chain)?.setDelta(false)
    }

    function setMix(v) {
      mix.value = Math.max(0, Math.min(100, v))
      if (engaged.value) getEffectChain(getAudioContext()).updateParam(effect.id, 'mix', mix.value)
    }

    function setDelay(v) {
      if (v !== 2 && v !== 4) return
      delay.value = v
      if (engaged.value) getEffectChain(getAudioContext()).updateParam(effect.id, 'delay', v)
    }

    function setMemory(v) {
      if (v !== 'short' && v !== 'long') return
      memory.value = v
      if (engaged.value) getEffectChain(getAudioContext()).updateParam(effect.id, 'memory', v)
    }

    /** Render [start, end) of `segments` with the current settings, uncommitted. */
    function renderRegion(segments, start, end) {
      return applyDereverbRegion(
        segments, start, end, { mix: mix.value, delay: delay.value, memory: memory.value },
        state.currentFile.sampleRate, state.currentFile.channels,
      )
    }

    async function apply() {
      if (!state.selection) return false
      if (!useEntitlements().request('dereverb')) return false
      const { start, end } = state.selection
      const pin = pinActiveDocument('DeReverb')
      startProcessing('Applying Dereverb...', pin.docId, pin)
      try {
        const buffer = await renderRegion(state.segments, start, end)
        pin.check()
        const bufferId = replaceRegion(start, end, buffer, 'DeReverb', pin.docId, pin.selection)
        setPeakCache(bufferId, await computePeakCache(buffer, 256))
        showToast('DeReverb applied')
        return true
      } catch (err) {
        console.error('Dereverb failed:', err)
        showToast(err instanceof DocumentSwitchedError ? err.message : 'DeReverb failed')
        return false
      } finally {
        endProcessing(pin.docId)
      }
    }

    function teardown() {
      stopMeters()
      // A monitoring aid: never leave a slot playing only what is removed
      // after its window closes.
      clearDelta()
    }

    // A tab switch: the live filter forgets the last file's room and learns
    // this one's — it must not filter one recording with another's. Installed
    // once per copy, in the copy's own scope.
    if (!following) {
      following = true
      life.scope.run(() => {
        watch(() => appState.activeDocumentId, () => {
          if (engaged.value) nodesOf(getEffectChain(getAudioContext()))?.reset()
        })
      })
    }

    registerChainPlugin({
      id: effect.id,
      windowId,
      label: 'DeReverb',
      dispose: life.dispose,
      isActive: () => engaged.value,
      setActive: (on) => { if (engaged.value !== on) toggleEngaged() },
      render: renderRegion,
      resume: () => startMeters(initChain()),
      suspend: teardown,
    })

    return {
      mix,
      delay,
      memory,
      engaged,
      delta,
      inputLevels,
      outputLevels,
      toggleEngaged,
      toggleDelta,
      setMix,
      setDelay,
      setMemory,
      apply,
      teardown,
      openModal: () => openWindow(windowId),
      closeModal: () => closeWindow(windowId),
    }
  }

  return useDereverb
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useDereverb(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useDereverb.builtCopies = () => copies.built()
