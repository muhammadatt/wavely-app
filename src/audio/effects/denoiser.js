/**
 * Spectral Denoise — real-time effect chain wrapper (prototype).
 *
 * The DSP lives in ../denoiserProcessor.js and runs in an AudioWorklet; the
 * offline apply path renders through the same worklet in an
 * OfflineAudioContext, so preview and apply share one code path. The noise
 * profile is learned separately (processing.js → workers/noiseProfileWorker.js)
 * and handed in as a param.
 *
 * The worklet module loads asynchronously; until it's ready the effect passes
 * audio through unprocessed, then splices the worklet node in.
 */

import { ensureDenoiserWorklet } from '../denoiserWorkletLoader.js'
import { createLevelTap } from './levelTap.js'
import { DENOISE_DISPLAY_BANDS } from '../dsp/spectralDenoise.js'
import { DENOISER_KERNEL_DEFAULTS, DENOISER_LATENCY_SAMPLES, distanceMixFor } from '../denoiserProcessor.js'

export const DENOISER_DEFAULTS = {
  profile: null, // Float32Array |X|² per bin, from learnNoiseProfile
  noiseMode: 'learned', // 'learned' (the profile, frozen) | 'adaptive' (tracked, seeded from it)
  reduction: 12, // dB
  threshold: 3, // dB above the learned profile
  smoothing: 100, // 0–100 (100 since December 2026: lower cut in and out in DELTA)
  reverb: 0, // 0–100: late-reverb reduction, 0 = off (50 = the model's own estimate of the tail)
  reverbDecay: null, // s: the room's measured decay (dsp/roomDecay.js), null = the kernel's 0.4 — never saved
  // BENCH only, never saved: ROOM's speech-aware weight (denoiserProcessor.js, REVERB_WEIGHT_*).
  roomFloor: 10, // % of the predicted tail kept where the sound is steady or rising
  roomFall: 9, // dB below the recent peak at which all of the tail counts
  echoStart: 46, // ms: where the predicted tail starts (whole hops; 46 = four, the shipping 50 ms)
  transients: true, // the gain held to the burst on a click (kernel transientLocal), ON ships (owner, December 2026)
  // REVERB on the panel: 0–100 (0.4 dB a step, distanceMixFor), online WPE
  // dereverberation (the Dereverb plugin's) on the same STFT, before the
  // noise gain. 0 = off.
  distance: 0,
}

/** UI param name → kernel param name (toKernelParams). */
const KERNEL_KEY = {
  profile: 'profile', noiseMode: 'noiseMode', reduction: 'reductionDb', threshold: 'thresholdDb', smoothing: 'smoothing',
  reverb: 'reverbAmount', reverbDecay: 'reverbDecayS',
  roomFloor: 'reverbWeightMin', roomFall: 'reverbWeightHiDb', echoStart: 'reverbLateS',
  transients: 'transientLocal',
  distance: 'distanceMix',
}

/** Map UI param names to kernel param names. */
export function toKernelParams(params) {
  return {
    profile: params.profile ?? null,
    noiseMode: params.noiseMode === 'adaptive' ? 'adaptive' : 'learned',
    reductionDb: params.reduction,
    thresholdDb: params.threshold,
    smoothing: params.smoothing,
    reverbAmount: params.reverb ?? 0,
    reverbDecayS: params.reverbDecay ?? DENOISER_KERNEL_DEFAULTS.reverbDecayS,
    reverbWeightMin: (params.roomFloor ?? DENOISER_DEFAULTS.roomFloor) / 100,
    reverbWeightHiDb: params.roomFall ?? DENOISER_DEFAULTS.roomFall,
    reverbLateS: params.echoStart == null || params.echoStart === DENOISER_DEFAULTS.echoStart
      ? DENOISER_KERNEL_DEFAULTS.reverbLateS : params.echoStart / 1000,
    distanceMix: distanceMixFor(params.distance),
    transientLocal: params.transients ? 1 : 0,
  }
}

export function createDenoiser(audioContext) {
  const input = audioContext.createGain()
  // preOutput is a stable internal hand-off — see the note in airBand.js.
  const preOutput = audioContext.createGain()
  const output = audioContext.createGain()

  let params = { ...DENOISER_DEFAULTS }
  let worklet = null
  let destroyed = false
  // Monitor, kept out of `params` on purpose: parameters are what the apply
  // path renders with, and a monitor mode must never be one of them.
  let delta = false

  // Latest meter frame from the kernel.
  let reductionDb = 0
  const inBands = new Float32Array(DENOISE_DISPLAY_BANDS).fill(1e-12)
  const outBands = new Float32Array(DENOISE_DISPLAY_BANDS).fill(1e-12)
  let meterSeq = 0
  // ADAPTIVE only: the tracked noise level (dBFS) and, × Threshold, per band; null in LEARNED.
  let noiseDb = null
  const noiseBands = new Float32Array(DENOISE_DISPLAY_BANDS)
  let hasNoiseBands = false

  input.connect(preOutput)
  preOutput.connect(output)

  ensureDenoiserWorklet(audioContext)
    .then(() => {
      if (destroyed) return
      worklet = new AudioWorkletNode(audioContext, 'denoiser-processor', {
        processorOptions: { params: toKernelParams(params) },
      })
      worklet.port.onmessage = (e) => {
        if (e.data?.type !== 'meter') return
        reductionDb = e.data.reductionDb
        inBands.set(e.data.inBands)
        outBands.set(e.data.outBands)
        noiseDb = e.data.noiseDb ?? null
        hasNoiseBands = !!e.data.noiseBands
        if (hasNoiseBands) noiseBands.set(e.data.noiseBands)
        meterSeq++
      }
      worklet.port.postMessage({ type: 'delta', on: delta })
      input.disconnect(preOutput)
      input.connect(worklet)
      worklet.connect(preOutput)
    })
    .catch((err) => {
      console.error('Spectral Denoise worklet failed to load, running bypassed:', err)
    })

  const inputMonitor = audioContext.createGain()
  input.connect(inputMonitor)
  const outputMonitor = audioContext.createGain()
  preOutput.connect(outputMonitor)
  const inputTap = createLevelTap(audioContext, inputMonitor)
  const outputTap = createLevelTap(audioContext, outputMonitor)

  return {
    input,
    output,

    /**
     * Samples the output currently lags the input by — 0 until the worklet
     * is spliced in. The chain sums it so the playhead follows the audio.
     */
    getLatencySamples() {
      return worklet ? DENOISER_LATENCY_SAMPLES : 0
    },

    /**
     * Sends ONLY the changed param: the worklet gets a structured clone, so a
     * profile resent with every knob move arrived as a new array each time and
     * the kernel (which compares it by identity) reseeded ADAPTIVE's tracker,
     * throwing away what it had tracked. The same profile is not resent at all.
     */
    setParam(name, value) {
      if (!(name in params)) return
      if (name === 'profile' && params.profile === value) return
      params[name] = value
      const key = KERNEL_KEY[name]
      worklet?.port.postMessage({ type: 'params', params: { [key]: toKernelParams(params)[key] } })
    },

    /**
     * Start the noise estimate over (a file switch): ADAPTIVE re-seeds from the
     * profile it holds, or tracks from nothing — never the last file's noise.
     */
    resetTracking() {
      worklet?.port.postMessage({ type: 'reset' })
    },

    getParam(name) {
      return params[name]
    },

    /** Hear only what is being removed. */
    setDelta(on) {
      delta = !!on
      worklet?.port.postMessage({ type: 'delta', on: delta })
    },

    /**
     * { seq, reductionDb, inBands, outBands, noiseDb, noiseBands } — bands are
     * mean power per bin (live views); the noise pair is ADAPTIVE's tracked
     * estimate, null in LEARNED.
     */
    getMeter() {
      return {
        seq: meterSeq, reductionDb, inBands, outBands,
        noiseDb, noiseBands: hasNoiseBands ? noiseBands : null,
      }
    },

    getInputLevels(channelCount) {
      return inputTap.getLevels(channelCount)
    },

    getOutputLevels(channelCount) {
      return outputTap.getLevels(channelCount)
    },

    destroy() {
      destroyed = true
      input.disconnect()
      worklet?.disconnect()
      preOutput.disconnect()
      output.disconnect()
      inputMonitor.disconnect()
      outputMonitor.disconnect()
      inputTap.destroy()
      outputTap.destroy()
    },
  }
}

export const denoiserEffect = {
  id: 'spectral-denoise',
  name: 'Spectral Denoise',
  createNodes(audioContext) {
    return createDenoiser(audioContext)
  },
}
