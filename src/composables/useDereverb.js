import { reactive, ref } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useEntitlements } from './useEntitlements.js'
import { useWindows } from './useWindows.js'
import { computePeakCache, renderRegionToBuffer } from '../audio/processing.js'
import { blendDereverb, DEREVERB_CONTEXT_S } from '../audio/dereverbApply.js'
import { dereverbOnWorkers } from '../audio/dereverbWorkers.js'
import { WPE_STRENGTHS } from '../audio/dsp/wpe.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const DEREVERB_WINDOW_ID = 'dereverb'

export const DEREVERB_DEFAULTS = Object.freeze({ strength: 'medium', mix: 1 })

/**
 * Dereverb — WPE (src/audio/dsp/wpe.js) on the selection, in the browser.
 *
 * AN OFFLINE PROCESS. WPE solves one prediction filter per frequency from the
 * statistics of the whole selection, so there is nothing to hear while a knob
 * moves: choose a strength, Process, listen in the editor, Undo if it is
 * wrong. The work is spread over worker threads (dereverbWorkers.js), and the
 * overlay shows the fraction solved and the time spent.
 *
 * ⚠ RUN IT BEFORE SPECTRAL DENOISE, not after: WPE models a fixed room, which
 * a denoiser's moving gains are not (see dsp/wpe.js).
 *
 * Pro only (`dereverb` in src/auth/plans.js, `offline: true`), like the other
 * offline processes.
 *
 * ONE COPY, NOT pluginCopies(): no live node, so no Plugin Chain slot.
 */

const params = reactive({ ...DEREVERB_DEFAULTS })
const processing = ref(false)
/** The run in flight: { docId, startedAt, timer, progress }, or null. */
let run = null

export const dereverbSettingsIO = {
  read: () => ({ ...params }),
  write: (p) => {
    if (!p) return
    if (typeof p.strength === 'string' && p.strength in WPE_STRENGTHS) params.strength = p.strength
    if (typeof p.mix === 'number' && p.mix >= 0 && p.mix <= 1) params.mix = p.mix
  },
}

function clock(sec) {
  const m = Math.floor(sec / 60)
  return `${m}:${String(Math.floor(sec - m * 60)).padStart(2, '0')}`
}

export function useDereverb() {
  const {
    state, getAudioContext, replaceRegion, setPeakCache, editBlockedByProcessing,
    startProcessing, endProcessing, updateProcessingStage, updateProcessingProgress,
    pinActiveDocument, showToast,
  } = useEditorState()
  const entitlements = useEntitlements()
  const { openWindow, closeWindow } = useWindows()

  function setStrength(s) {
    if (processing.value || !(s in WPE_STRENGTHS)) return
    params.strength = s
  }

  function setMix(v) {
    if (processing.value) return
    params.mix = Math.max(0, Math.min(1, v))
  }

  function showProgress(r) {
    if (run !== r) return
    updateProcessingProgress(r.progress, r.docId)
    updateProcessingStage(
      `Removing the room · ${Math.round(r.progress * 100)}% · ${clock((Date.now() - r.startedAt) / 1000)}`,
      r.docId,
    )
  }

  function finishRun(r) {
    clearInterval(r.timer)
    if (run !== r) return
    run = null
    processing.value = false
    endProcessing(r.docId)
  }

  /** Dereverberate the selection and commit one undo step. True when committed. */
  async function apply() {
    if (!state.selection || !state.currentFile || processing.value) return false
    if (editBlockedByProcessing()) return false
    if (!entitlements.request('dereverb')) return false
    const { start, end } = state.selection
    if (!(end > start)) return false
    const { sampleRate, channels } = state.currentFile
    const pin = pinActiveDocument('Dereverb')
    const settings = { ...params }
    const segments = state.segments

    const r = { docId: pin.docId, startedAt: Date.now(), timer: null, progress: 0 }
    run = r
    processing.value = true
    startProcessing('Dereverb', pin.docId)
    showProgress(r)
    r.timer = setInterval(() => showProgress(r), 1000)
    const cancelled = () => run !== r
    try {
      // Up to a second of the audio before the selection, so its first frames
      // have a past to predict their tail from; dropped from the result.
      const ctxS = Math.min(DEREVERB_CONTEXT_S, start)
      const skip = Math.round(ctxS * sampleRate)
      const input = renderRegionToBuffer(segments, start - ctxS, end, sampleRate, channels)
      const dry = input.map(x => x.slice(skip))
      const wet = await dereverbOnWorkers(input, sampleRate, {
        strength: settings.strength,
        skip,
        isCancelled: cancelled,
        onProgress: (f) => { r.progress = f * 0.97; showProgress(r) },
      })
      if (!wet || cancelled()) return false
      const out = blendDereverb(dry, wet, settings.mix)
      const n = Math.min(out[0].length, Math.ceil((end - start) * sampleRate))
      const buffer = getAudioContext().createBuffer(out.length, n, sampleRate)
      out.forEach((d, ch) => buffer.copyToChannel(d.subarray(0, n), ch))
      const cache = await computePeakCache(buffer, 256)
      if (cancelled()) return false
      pin.check()
      const bufferId = replaceRegion(start, end, buffer, 'dereverb', pin.docId, pin.selection)
      setPeakCache(bufferId, cache)
      const mixNote = settings.mix < 1 ? ` at ${Math.round(settings.mix * 100)}% mix` : ''
      showToast(`Room removed${mixNote} — undo to compare`)
      return true
    } catch (err) {
      if (cancelled()) return false
      console.error('Dereverb failed:', err)
      showToast(err instanceof DocumentSwitchedError ? err.message : (err?.message || 'Dereverb failed'))
      return false
    } finally {
      finishRun(r)
    }
  }

  /** Stop the run in flight: its workers are terminated, nothing is committed. */
  function cancel() {
    const r = run
    if (!r) return
    finishRun(r)
    run = null
    showToast('Dereverb cancelled')
  }

  return {
    params,
    processing,
    setStrength,
    setMix,
    apply,
    cancel,
    openModal: () => openWindow(DEREVERB_WINDOW_ID),
    closeModal: () => closeWindow(DEREVERB_WINDOW_ID),
  }
}
