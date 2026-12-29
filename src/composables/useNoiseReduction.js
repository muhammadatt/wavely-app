import { computed, reactive, ref } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useEntitlements } from './useEntitlements.js'
import { useWindows } from './useWindows.js'
import { computePeakCache } from '../audio/processing.js'
import { readRegion } from '../audio/regionAudio.js'
import { denoiseRegion } from '../api/noiseReduction.js'
import { blendDenoisedStream } from '../audio/streamedDenoise.js'
import { useServerJobs } from './useServerJobs.js'
import { timelineKey } from '../audio/serverJobRecord.js'
import {
  NOISE_REDUCTION_DEFAULTS,
  NR_ENGINE_LABELS,
  blendDryWet,
  engineFor,
  serverParamsKey,
  usesDf3,
  usesRnnoise,
} from '../audio/noiseReductionParams.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const NOISE_REDUCTION_WINDOW_ID = 'noise-reduction'

/**
 * VoxClear AI Noise Reduction — DeepFilterNet3 and/or RNNoise on the selection, run on the
 * server (see src/audio/noiseReductionParams.js for what each setting means).
 *
 * AN OFFLINE PROCESS, NOT A REAL-TIME PLUGIN. The models do not run in the
 * browser, so there is nothing to hear while a knob moves. The flow is the one
 * every desktop editor uses for a denoiser: choose the settings, Process the
 * selection, listen, and Undo if it is wrong. An earlier version auditioned a
 * ≤ 30 s server-processed excerpt inside the window (Preview → Listen →
 * Original / Denoised → Apply), and it read as a second, clunkier transport
 * rather than a preview — removed.
 *
 * Pro only (`noiseReduction` in src/auth/plans.js, `offline: true`): the
 * server refuses a non-Pro upload of any length.
 *
 * While it runs, the processing overlay names the stage (upload, server,
 * download) with the time spent so far — the server reports no fraction, so
 * the bar moves by stage rather than pretending to measure the model — and the
 * window offers Cancel. The last result is held (see `held`) so a retry that
 * only changes Mix needs no second round trip.
 *
 * ONE COPY, NOT pluginCopies(). The plugin cannot take a Plugin Chain slot: a
 * slot needs a node in the live chain, and a model that runs on the server has
 * none. So there is only ever the solo window to back.
 */

const params = reactive({ ...NOISE_REDUCTION_DEFAULTS })
const processing = ref(false)

let processSeq = 0
/** The run in flight: { seq, docId, timer }, or null. */
let run = null

/**
 * The last server result, held so the usual retry — Undo, change Mix, Process
 * again — commits at once instead of re-running the model. Undo restores the
 * timeline's revision, so `revision` matching means the audio under
 * [start, end) is exactly what was sent; `paramsKey` covers every setting the
 * server read (Mix is not one). Only the denoised side is held — the dry side
 * is re-rendered from the timeline — and only for selections up to
 * HOLD_MAX_SECONDS, since a chapter's worth of float audio is hundreds of MB.
 */
let held = null // { docId, revision, start, end, paramsKey, sampleRate, wet }
const HOLD_MAX_SECONDS = 10 * 60
const SAME_TIME_EPS = 1e-6

/**
 * VoxClear AI Noise Reduction's settings, for per-file save and restore. Known keys only,
 * written straight in: a run in flight took its own copy when it started.
 */
export const noiseReductionSettingsIO = {
  read: () => ({ ...params }),
  write: (p) => {
    for (const k of Object.keys(NOISE_REDUCTION_DEFAULTS)) {
      if (!p || !(k in p)) continue
      const d = NOISE_REDUCTION_DEFAULTS[k]
      // `engine` may be null (both passes off) as well as a string.
      if (k === 'engine' ? (p[k] === null || typeof p[k] === 'string') : typeof p[k] === typeof d) params[k] = p[k]
    }
  },
}

const STAGE_TEXT = {
  upload: 'Uploading the selection',
  denoise: 'Denoising on the server',
  download: 'Downloading the result',
  apply: 'Replacing the selection',
}
const STAGE_PROGRESS = { upload: 0.05, denoise: 0.15, download: 0.9, apply: 0.97 }

function clock(sec) {
  const m = Math.floor(sec / 60)
  return `${m}:${String(Math.floor(sec - m * 60)).padStart(2, '0')}`
}

export function useNoiseReduction() {
  const {
    state, getAudioContext, hasSelection, replaceRegion, setPeakCache,
    startProcessing, endProcessing, updateProcessingStage, updateProcessingProgress,
    pinActiveDocument, showToast,
  } = useEditorState()
  const entitlements = useEntitlements()
  const { openWindow, closeWindow } = useWindows()

  /** Which passes the mode runs: Clean (DF3) and Deep Clean (RNNoise). */
  const cleanOn = computed(() => usesDf3(params.engine))
  const deepOn = computed(() => usesRnnoise(params.engine))

  // Every setter refuses while a run is in flight (its controls are dimmed;
  // the run took its own copy of the settings when it started), and a pass's
  // own setting refuses while the mode leaves that pass out — its card is
  // dimmed too.

  function setEngine(engine) {
    if (processing.value) return
    params.engine = engine
  }

  /**
   * Turn one pass on or off. With both off `engine` is null: the settings are
   * kept and Process is disabled until one comes back on. Turning a pass back
   * on from that state brings back only that pass.
   */
  function setPass(pass, on) {
    if (processing.value) return
    const deep = pass === 'df3' ? on : usesDf3(params.engine)
    const light = pass === 'rnnoise' ? on : usesRnnoise(params.engine)
    params.engine = engineFor(deep, light)
  }

  function setDf3Limit(v) {
    if (processing.value || !cleanOn.value) return
    params.df3LimitDb = v
  }

  function setProtectConsonants(on) {
    if (processing.value || !deepOn.value) return
    params.protectConsonants = on
  }

  function toggleProtectConsonants() {
    setProtectConsonants(!params.protectConsonants)
  }

  function setMix(v) {
    if (processing.value) return
    params.mix = v
  }

  function resetParams() {
    Object.assign(params, NOISE_REDUCTION_DEFAULTS)
  }

  /** The held result, when it describes this audio, span and settings. */
  function heldFor(docId, start, end) {
    const h = held
    return h && h.docId === docId && h.revision === state.revision
      && Math.abs(h.start - start) < SAME_TIME_EPS && Math.abs(h.end - end) < SAME_TIME_EPS
      && h.paramsKey === serverParamsKey(params)
      ? h : null
  }

  /** Show a stage on the processing overlay, with the time spent so far. */
  function showStage(r, stage, serverText = null) {
    if (!run || run !== r) return
    r.stage = stage
    r.serverText = serverText
    updateProcessingProgress(STAGE_PROGRESS[stage], r.docId)
    renderStage(r)
  }

  function renderStage(r) {
    const elapsed = clock((Date.now() - r.startedAt) / 1000)
    const text = r.serverText ? `${STAGE_TEXT[r.stage]} — ${r.serverText}` : STAGE_TEXT[r.stage]
    updateProcessingStage(`${text} · ${elapsed}`, r.docId)
  }

  function finishRun(r) {
    clearInterval(r.timer)
    if (run !== r) return
    run = null
    processing.value = false
    endProcessing(r.docId)
  }

  /**
   * Denoise the selection on the server and commit it as one undo step.
   * Resolves true when something was committed.
   */
  async function apply() {
    if (!state.selection || !state.currentFile || processing.value || !params.engine) return false
    if (!entitlements.request('noiseReduction')) return false
    const { start, end } = state.selection
    const { sampleRate, channels } = state.currentFile
    const pin = pinActiveDocument('VoxClear AI Noise Reduction')
    const revision = state.revision
    const settings = { ...params }
    const paramsKey = serverParamsKey(settings)
    const engineLabel = NR_ENGINE_LABELS[settings.engine]
    const reuse = heldFor(pin.docId, start, end)

    const r = { seq: ++processSeq, docId: pin.docId, startedAt: Date.now(), stage: 'upload', serverText: null, timer: null }
    run = r
    processing.value = true
    startProcessing(`Reducing noise (${engineLabel})`, pin.docId, pin)
    r.timer = setInterval(() => renderStage(r), 1000)
    const cancelled = () => run !== r
    // Recorded once the server accepts it, so a reload or a closed tab can pick
    // the job up again (useServerJobs.js). Ended in the finally: committed,
    // failed and cancelled alike.
    const tracked = useServerJobs().beginJob({
      kind: 'noiseReduction', docId: pin.docId, name: state.name, timeline: timelineKey(state.segments),
      start, end, sampleRate, channels, extra: { mix: settings.mix, engine: settings.engine },
    })
    try {
      let wet
      let wetBlob = null   // a selection too long to hold: the result, still a file
      if (reuse) {
        wet = reuse.wet
      } else {
        const out = await denoiseRegion({
          segments: state.segments, start, end, sampleRate, channels,
          params: settings,
          isCancelled: cancelled,
          onStage: (stage, text) => showStage(r, stage, text),
          onSubmitted: tracked.submitted,
        })
        if (!out || cancelled()) return false
        wet = out.wet
        wetBlob = out.wetBlob ?? null
      }
      pin.check()
      if (state.revision !== revision) {
        showToast('Audio changed during noise reduction — try again')
        return false
      }
      held = wet && end - start <= HOLD_MAX_SECONDS
        ? { docId: pin.docId, revision, start, end, paramsKey, sampleRate, wet }
        : null

      showStage(r, 'apply')
      let buffer
      if (wetBlob) {
        // Blended a window at a time and written to disk as it goes.
        buffer = await blendDenoisedStream(state.segments, start, end, sampleRate, channels, wetBlob, settings.mix)
      } else {
        const dry = await readRegion(state.segments, start, end, sampleRate, channels)
        const blended = blendDryWet(dry, wet, settings.mix)
        buffer = getAudioContext().createBuffer(blended.length, blended[0].length, sampleRate)
        blended.forEach((d, ch) => buffer.copyToChannel(d, ch))
      }
      // The peak cache is the last await, so it runs BEFORE the commit and
      // everything is re-checked after it: a Cancel, a tab switch or an edit
      // landing while it computes must commit nothing (and say nothing).
      const cache = await computePeakCache(buffer, 256)
      // (A streamed result that is not committed is swept once nothing is processing.)
      if (cancelled()) return false
      pin.check()
      if (state.revision !== revision) {
        showToast('Audio changed during noise reduction — try again')
        return false
      }
      const bufferId = replaceRegion(start, end, buffer, 'noise reduction', pin.docId, pin.selection)
      setPeakCache(bufferId, cache)
      const mixNote = settings.mix < 1 ? ` at ${Math.round(settings.mix * 100)}% mix` : ''
      showToast(`Noise reduced with ${engineLabel}${mixNote} — undo to compare`)
      return true
    } catch (err) {
      if (cancelled()) return false
      console.error('Noise reduction failed:', err)
      if (err instanceof DocumentSwitchedError) showToast(err.message)
      else if (!entitlements.handleServerRefusal(err)) showToast(err.message || 'Noise reduction failed')
      return false
    } finally {
      tracked.end()
      finishRun(r)
    }
  }

  /**
   * Stop waiting for the run in flight. The server job is left to finish and
   * expire on its own (it holds nothing of the user's beyond the upload);
   * nothing is committed.
   */
  function cancel() {
    const r = run
    if (!r) return
    run = null
    clearInterval(r.timer)
    processing.value = false
    endProcessing(r.docId)
    showToast('Noise reduction cancelled')
  }

  function openModal() {
    openWindow(NOISE_REDUCTION_WINDOW_ID)
  }

  function closeModal() {
    closeWindow(NOISE_REDUCTION_WINDOW_ID)
  }

  return {
    params,
    processing,
    hasSelection,
    cleanOn,
    deepOn,
    setEngine,
    setPass,
    setDf3Limit,
    setProtectConsonants,
    toggleProtectConsonants,
    setMix,
    resetParams,
    apply,
    cancel,
    openModal,
    closeModal,
  }
}
