/**
 * Satin De-Esser — real-time effect chain wrapper.
 *
 * The DSP lives in ../deEsserProcessor.js (dynamic 4.5 kHz shelf, HF
 * detector with an optional phase rotator, adaptive threshold from low/mid
 * energy) and runs in an AudioWorklet. The offline apply path renders through
 * the same worklet in an OfflineAudioContext, so preview and apply share one
 * code path.
 *
 * The worklet module loads asynchronously; until it's ready the effect passes
 * audio through unprocessed, then splices the worklet node in.
 */

import { ensureDeEsserWorklet } from '../deEsserWorkletLoader.js'
import { ensureResonanceWorklet } from '../resonanceWorkletLoader.js'
import { ensureHFLimiterWorklet } from '../hfLimiterWorkletLoader.js'
import { ensureEventDeEsserWorklet } from '../eventDeEsserWorkletLoader.js'
import { eventLatencySamples } from '../dsp/eventDeEsser.js'
import { softenLatencySamples } from '../deEsserSoftenStage.js'
import { HF_RESO_FRAME_SIZE, HF_RESO_LATENCY_SAMPLES } from '../deEsserResoStage.js'
import { createLevelTap, createSpectrumTap } from './levelTap.js'
import { createScopeRing } from '../deEsserScope.js'
import { DE_ESSER_DEFAULTS, toKernelParams, resoOn, resoKernelParams, softenOn, softenStageKernelParams, eventOn, eventKernelParams } from '../deEsserParams.js'

export { DE_ESSER_DEFAULTS, toKernelParams, resoOn, resoKernelParams, softenOn, softenStageKernelParams, eventOn, eventKernelParams } from '../deEsserParams.js'

/** The params the EVENT stage reads (eventKernelParams). */
const EVENT_KEYS = new Set(['eventAmount', 'eventThreshold', 'eventSplit', 'guard', 'lispGuard', 'detect', 'detectHigh', 'levelOffset', 'mode', 'advanced', 'sensitivity'])

export function createDeEsser(audioContext) {
  const input = audioContext.createGain()
  // preOutput is a stable internal hand-off — see the note in airBand.js.
  const preOutput = audioContext.createGain()
  const output = audioContext.createGain()

  let params = { ...DE_ESSER_DEFAULTS }
  let worklet = null
  let destroyed = false
  let reductionDb = 0
  let thresholdLiftDb = 0
  let broadbandDb = 0
  let resoDb = 0
  let softenDb = 0
  // EVENT mode's cut, the deepest since its last meter post.
  let eventDb = 0
  // Lamp: the Air lift, since the last meter post.
  let airLamp = 0
  // Activity scope: one point per kernel quantum, appended as they arrive.
  const scope = createScopeRing(audioContext.sampleRate)
  // Held while the transport is stopped: the worklet keeps running on
  // silence, and without the hold that silence scrolled what just played
  // off the scope within its two seconds of history.
  let scopeHeld = false

  // Monitor tap, kept out of `params` on purpose: parameters are what the
  // apply path renders with, and a monitor mode must never be one of them.
  let listen = 'off'

  // ── Routing ──────────────────────────────────────────────────────────────
  // input → softener (Duck → EQ → Air) → [Reso post-stage] → preOutput.
  // ⚠ RESO RUNS AFTER THE CUT: turning the "s" down first keeps its shape,
  // and Reso's voice-relative guard then reads the already-softened "s", so
  // it is left little to take on all but the hottest. With Reso in, DELTA is
  // built here — (input delayed by Reso's latency) − (final output) — from
  // the softener's pre-air output, so it shows only what was removed. ⚠ The
  // delay is a DelayNode at 512/fs, whose float32 time may land a hair off an
  // integer sample — a monitoring-only imprecision; apply never uses this path.
  const inputMonitor = audioContext.createGain()
  const outputMonitor = audioContext.createGain()
  preOutput.connect(outputMonitor)

  let resoNode = null
  // Soften: the HF Limiter's kernel with the shelf out (deEsserSoftenStage.js),
  // after Reso. Like Reso it is in the chain only while its knob is above 0.
  let softenNode = null
  // EVENT mode: one gain per "s" (dsp/eventDeEsser.js), right after the
  // softener (which then runs Air alone). In the chain only in EVENT mode; it
  // brings EVENT_LOOKAHEAD_MS of latency, so the preview plays that much late.
  let eventNode = null
  // What the post-stages wired in delay the output by (the softener itself
  // adds none) — kept by rewire() for getLatencySamples.
  let liveLatencySamples = 0
  // ⚠ The delay must hold EVERY post-stage's latency at once: it was made with
  // a 0.1 s maximum, EVENT's 200 ms was clamped to it, and DELTA played the
  // input and the output 100 ms apart — the voice twice instead of what was cut.
  const postDelayMaxS = (eventLatencySamples(audioContext.sampleRate) + HF_RESO_LATENCY_SAMPLES
    + softenLatencySamples(audioContext.sampleRate)) / audioContext.sampleRate + 0.05
  const postDelay = audioContext.createDelay(postDelayMaxS)
  const invert = audioContext.createGain()
  invert.gain.value = -1
  // The input spectrum is read through a delay of the chain's latency, so it
  // lines up with the output spectrum (and with what is heard): the panel
  // shades in − out per frequency, and in EVENT the output is 200 ms behind.
  const spectrumDelay = audioContext.createDelay(postDelayMaxS)
  inputMonitor.connect(spectrumDelay)

  function rewire() {
    for (const n of [input, eventNode, resoNode, softenNode, worklet, postDelay, invert]) n?.disconnect()
    input.connect(inputMonitor)
    if (!worklet) {
      liveLatencySamples = 0
      input.connect(preOutput)
      return
    }
    // The post-stages in, in chain order, with their latencies.
    const post = []
    if (eventOn(params) && eventNode) post.push([eventNode, eventLatencySamples(audioContext.sampleRate)])
    if (resoOn(params) && resoNode) post.push([resoNode, HF_RESO_LATENCY_SAMPLES])
    if (softenOn(params) && softenNode) post.push([softenNode, softenLatencySamples(audioContext.sampleRate)])
    input.connect(worklet)
    const delta = listen === 'delta'
    // AUDITION: the detector's own signal (its band), straight out of the
    // softener — the post-stages would only process a signal that is not audio.
    const audition = listen === 'sidechain'
    // With a post-stage in, the softener hands over its output WITHOUT the air
    // makeup ('preair'), so the wrapper's delta is only what was removed.
    worklet.port.postMessage({ type: 'listen', mode: audition ? 'sidechain' : delta ? (post.length ? 'preair' : 'delta') : 'off' })
    liveLatencySamples = audition ? 0 : post.reduce((s, [, l]) => s + l, 0)
    spectrumDelay.delayTime.value = liveLatencySamples / audioContext.sampleRate
    // In EVENT the scope reads the EVENT stage's output, D samples behind its
    // input; the softener's own points are not delayed.
    scope.setLatency(eventOn(params) && eventNode ? eventLatencySamples(audioContext.sampleRate) / audioContext.sampleRate : 0)
    let last = worklet
    for (const [node] of audition ? [] : post) {
      last.connect(node)
      last = node
    }
    if (delta && post.length && !audition) {
      postDelay.delayTime.value = post.reduce((s, [, l]) => s + l, 0) / audioContext.sampleRate
      input.connect(postDelay)
      postDelay.connect(preOutput)
      last.connect(invert)
      invert.connect(preOutput)
    } else {
      last.connect(preOutput)
    }
  }

  function ensureReso() {
    if (resoNode || !resoOn(params)) return
    ensureResonanceWorklet(audioContext)
      .then(() => {
        if (destroyed || resoNode) return
        resoNode = new AudioWorkletNode(audioContext, 'resonance-processor', {
          processorOptions: { params: resoKernelParams(params), frameSize: HF_RESO_FRAME_SIZE },
        })
        resoNode.port.onmessage = (e) => {
          if (e.data?.type === 'gr') resoDb = e.data.grDb ?? 0
        }
        rewire()
      })
      .catch((err) => {
        console.error('Satin De-Esser ResoTame pre-stage failed to load, running without it:', err)
      })
  }

  // The detector against its threshold, both in dB on the axis the S reports
  // use (0 = the threshold Amount sets): `lvl` the loudest reading since the
  // last post, `thr` the live threshold (it moves with Sensitivity and, in
  // CLASSIC, with the voice), `sib` whether that reading counted as an S.
  let det = null
  function clearDet() {
    det = null
  }
  function pushDet(d) {
    if (d && !scopeHeld) det = d
  }

  function ensureEvent() {
    if (eventNode || !eventOn(params)) return
    ensureEventDeEsserWorklet(audioContext)
      .then(() => {
        if (destroyed || eventNode) return
        eventNode = new AudioWorkletNode(audioContext, 'event-de-esser-processor', {
          processorOptions: { params: eventKernelParams(params) },
        })
        eventNode.port.onmessage = (e) => {
          if (e.data?.type !== 'gr') return
          eventDb = e.data.cutDb ?? 0
          // In EVENT mode the scope reads the EVENT stage: the softener cuts nothing.
          if (eventOn(params) && !scopeHeld) scope.push(e.data.scope)
          if (eventOn(params)) pushDet(e.data.det)
        }
        rewire()
      })
      .catch((err) => {
        console.error('Satin De-Esser EVENT stage failed to load, running without it:', err)
      })
  }

  function ensureSoften() {
    if (softenNode || !softenOn(params)) return
    ensureHFLimiterWorklet(audioContext)
      .then(() => {
        if (destroyed || softenNode) return
        softenNode = new AudioWorkletNode(audioContext, 'hf-limiter-processor', {
          processorOptions: { params: softenStageKernelParams(params) },
        })
        softenNode.port.onmessage = (e) => {
          if (e.data?.type === 'gr') softenDb = e.data.transientDb ?? 0
        }
        rewire()
      })
      .catch((err) => {
        console.error('Satin De-Esser Soften stage failed to load, running without it:', err)
      })
  }

  preOutput.connect(output)
  rewire() // bypassed until the worklet loads

  ensureDeEsserWorklet(audioContext)
    .then(() => {
      if (destroyed) return
      worklet = new AudioWorkletNode(audioContext, 'de-esser-processor', {
        processorOptions: { params: toKernelParams(params) },
      })
      worklet.port.onmessage = (e) => {
        if (e.data?.type !== 'gr') return
        reductionDb = e.data.reductionDb
        thresholdLiftDb = e.data.thresholdLiftDb
        broadbandDb = e.data.broadbandDb ?? 0
        airLamp = e.data.air ?? 0
        if (!scopeHeld && !eventOn(params)) scope.push(e.data.scope)
        if (!eventOn(params)) pushDet(e.data.det)
      }
      ensureEvent()
      ensureReso()
      ensureSoften()
      rewire()
    })
    .catch((err) => {
      console.error('Satin De-Esser worklet failed to load, running bypassed:', err)
    })

  const inputTap = createLevelTap(audioContext, inputMonitor)
  const outputTap = createLevelTap(audioContext, outputMonitor)
  // The input's spectrum, drawn behind the response curve with the Detect and
  // Band corners over it. Created on first read, so a closed panel costs no FFT.
  let spectrumTap = null

  return {
    input,
    output,

    /**
     * Samples the output currently lags the input by — 0 until the worklet
     * is spliced in. The chain sums it so the playhead follows the audio.
     */
    getLatencySamples() {
      return liveLatencySamples
    },

    setParam(name, value) {
      if (!(name in params)) return
      const wasOn = resoOn(params)
      const wasSoften = softenOn(params)
      const wasEvent = eventOn(params)
      params[name] = value
      if (EVENT_KEYS.has(name)) {
        eventNode?.port.postMessage({ type: 'params', params: eventKernelParams(params) })
      }
      if (name === 'mode') {
        // The mode moves the cut between the softener and the EVENT stage, and
        // puts the stage (and its latency) in or out of the chain.
        worklet?.port.postMessage({ type: 'params', params: toKernelParams(params) })
        if (eventOn(params) !== wasEvent) {
          scope.clear()
          clearDet()
          ensureEvent()
          rewire()
        }
        return
      }
      if (name === 'eventAmount' || name === 'eventThreshold' || name === 'eventSplit') return
      if (name === 'resoAmount' || name === 'guard') {
        resoNode?.port.postMessage({ type: 'params', params: resoKernelParams(params) })
      }
      if (name === 'soften' || name === 'levelOffset') {
        softenNode?.port.postMessage({ type: 'params', params: softenStageKernelParams(params) })
      }
      if (name === 'soften') {
        // Crossing 0 puts the Soften stage in or takes it out of the chain.
        if (softenOn(params) !== wasSoften) {
          ensureSoften()
          rewire()
        }
        return
      }
      if (name === 'resoAmount') {
        // Crossing 0 puts the Reso stage in or takes it out of the chain.
        if (resoOn(params) !== wasOn) {
          ensureReso()
          rewire()
        }
        return
      }
      worklet?.port.postMessage({ type: 'params', params: toKernelParams(params) })
    },

    getParam(name) {
      return params[name]
    },

    /** Shelf depth, positive dB — the max since the last meter post. */
    getReduction() {
      return reductionDb
    },

    /** The Duck stage's reduction, positive dB — max since the last post. */
    getBroadband() {
      return broadbandDb
    },

    /** The Reso stage's reduction, positive dB; 0 while it is out. */
    getReso() {
      return resoOn(params) && resoNode ? resoDb : 0
    },

    /** The EVENT stage's deepest cut since its last post, positive dB; 0 outside EVENT mode. */
    getEvent() {
      return eventOn(params) && eventNode ? eventDb : 0
    },

    /** The Soften stage's deepest onset cut, positive dB; 0 while it is out. */
    getSoften() {
      return softenOn(params) && softenNode ? softenDb : 0
    },

    /** Air lamp (0–1), from the last meter post. */
    getLamps() {
      return { air: airLamp }
    },

    /** The activity scope's ring — see deEsserScope.js. Read, do not retain. */
    getScope() {
      return scope.view()
    },


    /** The detector's last reading `{ lvl, thr, sib }` (dB re the Amount threshold), or null. */
    getDetector() {
      return det
    },

    /** Freeze (or release) the scope's history — see `scopeHeld`. */
    holdScope(on) {
      scopeHeld = !!on
    },

    /** Drop the scope's history, e.g. after a seek made it describe other audio. */
    clearScope() {
      scope.clear()
      clearDet()
    },

    /** The input's spectrum tap (delayed to line up with the output), created on first call. */
    getInputSpectrum() {
      if (!spectrumTap && !destroyed) spectrumTap = createSpectrumTap(audioContext, spectrumDelay)
      return spectrumTap
    },


    /** How far Context is currently holding the threshold up, dB. */
    getThresholdLift() {
      return thresholdLiftDb
    },

    setListen(mode) {
      listen = mode
      rewire()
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
      resoNode?.disconnect()
      softenNode?.disconnect()
      eventNode?.disconnect()
      postDelay.disconnect()
      invert.disconnect()
      preOutput.disconnect()
      output.disconnect()
      inputMonitor.disconnect()
      outputMonitor.disconnect()
      inputTap.destroy()
      outputTap.destroy()
      spectrumTap?.destroy()
      spectrumDelay.disconnect()
    },
  }
}

export const deEsserEffect = {
  id: 'de-esser',
  name: 'Satin De-Esser',
  createNodes(audioContext) {
    return createDeEsser(audioContext)
  },
}
