/**
 * Mouth De-Click — real-time effect chain wrapper.
 *
 * The DSP lives in ../mouthClickProcessor.js (find each click on the high
 * band's neighbourhood, rebuild the band above the split over it) and runs in
 * an AudioWorklet. The offline apply path renders through the same worklet in
 * an OfflineAudioContext, so preview and apply share one code path.
 *
 * The worklet module loads asynchronously; until it's ready the effect passes
 * audio through unprocessed, then splices the worklet node in.
 */

import { ensureMouthClickWorklet } from '../mouthClickWorkletLoader.js'
import { createLevelTap } from './levelTap.js'
import { createScopeRing } from '../deEsserScope.js'
import { MOUTH_CLICK_DEFAULTS, toKernelParams } from '../mouthClickParams.js'

export { MOUTH_CLICK_DEFAULTS, toKernelParams } from '../mouthClickParams.js'

export function createMouthClick(audioContext) {
  const input = audioContext.createGain()
  // preOutput is a stable internal hand-off — see the note in airBand.js.
  const preOutput = audioContext.createGain()
  const output = audioContext.createGain()

  const params = { ...MOUTH_CLICK_DEFAULTS }
  let worklet = null
  let destroyed = false
  // The kernel's running click count, and where it stood when last reset.
  let clicks = 0
  let clicksBase = 0
  let removedDb = -Infinity
  // Activity scope: the De-Esser's ring and drawing, one point per quantum,
  // a repaired quantum carrying the ring's plosive mark.
  const scope = createScopeRing(audioContext.sampleRate)
  // Held while the transport is stopped (the De-Esser's `scopeHeld`).
  let scopeHeld = false
  // Monitor tap, kept out of `params` on purpose: parameters are what the
  // apply path renders with, and a monitor mode must never be one of them.
  let listen = 'off'

  input.connect(preOutput)
  preOutput.connect(output)

  ensureMouthClickWorklet(audioContext)
    .then(() => {
      if (destroyed) return
      worklet = new AudioWorkletNode(audioContext, 'mouth-click-processor', {
        processorOptions: { params: toKernelParams(params) },
      })
      worklet.port.onmessage = (e) => {
        if (e.data?.type !== 'meters') return
        clicks = e.data.clicks
        removedDb = e.data.removedDb
        if (!scopeHeld) scope.push(e.data.scope)
      }
      worklet.port.postMessage({ type: 'listen', mode: listen })
      input.disconnect(preOutput)
      input.connect(worklet)
      worklet.connect(preOutput)
    })
    .catch((err) => {
      console.error('ClickTame Mouth De-click worklet failed to load, running bypassed:', err)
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

    setParam(name, value) {
      if (!(name in params)) return
      params[name] = value
      worklet?.port.postMessage({ type: 'params', params: toKernelParams(params) })
    },

    getParam(name) {
      return params[name]
    },

    /** Clicks repaired since the last resetCount(). */
    getCount() {
      return clicks - clicksBase
    },

    resetCount() {
      clicksBase = clicks
    },

    /** The largest sample a repair changed since the last meter post, dBFS. */
    getRemovedDb() {
      return removedDb
    },

    /** The activity scope's ring — see deEsserScope.js. Read, do not retain. */
    getScope() {
      return scope.view()
    },

    holdScope(on) {
      scopeHeld = !!on
    },

    clearScope() {
      scope.clear()
    },

    setListen(mode) {
      listen = mode
      worklet?.port.postMessage({ type: 'listen', mode })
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

export const mouthClickEffect = {
  id: 'mouth-click',
  name: 'ClickTame Mouth De-click',
  createNodes(audioContext) {
    return createMouthClick(audioContext)
  },
}
