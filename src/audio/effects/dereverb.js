/**
 * Dereverb — real-time effect chain wrapper around the online WPE kernel
 * (../dereverbProcessor.js). The apply path renders the same worklet in an
 * OfflineAudioContext, with a pre-roll so the filter arrives converged.
 *
 * The worklet module loads asynchronously; until it is ready the effect passes
 * audio through unprocessed (and reports no latency), then splices it in.
 */
import { ensureDereverbWorklet } from '../dereverbWorkletLoader.js'
import { DEREVERB_LATENCY_SAMPLES } from '../dereverbProcessor.js'
import { createLevelTap } from './levelTap.js'

/** Panel params: Mix 0–100 %. */
export const DEREVERB_DEFAULTS = Object.freeze({ mix: 100 })

/** Map panel params to the kernel's. */
export function toKernelParams(params) {
  return { mix: Math.max(0, Math.min(100, params.mix)) / 100 }
}

export function createDereverb(audioContext) {
  const input = audioContext.createGain()
  // preOutput is the stable internal hand-off (see effects/airBand.js): the
  // chain disconnects `output` on every rebuild.
  const preOutput = audioContext.createGain()
  const output = audioContext.createGain()

  const params = { ...DEREVERB_DEFAULTS }
  let delta = false
  let worklet = null
  let destroyed = false

  input.connect(preOutput)
  preOutput.connect(output)

  ensureDereverbWorklet(audioContext)
    .then(() => {
      if (destroyed) return
      worklet = new AudioWorkletNode(audioContext, 'dereverb-processor', {
        processorOptions: { params: { ...toKernelParams(params), delta } },
      })
      input.disconnect(preOutput)
      input.connect(worklet)
      worklet.connect(preOutput)
    })
    .catch((err) => {
      console.error('Dereverb worklet failed to load, running bypassed:', err)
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

    /** 0 until the worklet is spliced in; the chain sums it for the playhead. */
    getLatencySamples() {
      return worklet ? DEREVERB_LATENCY_SAMPLES : 0
    },

    setParam(name, value) {
      if (!(name in params)) return
      params[name] = value
      worklet?.port.postMessage({ type: 'params', params: toKernelParams(params) })
    },

    getParam(name) {
      return params[name]
    },

    /** Hear only what is being removed. */
    setDelta(on) {
      delta = !!on
      worklet?.port.postMessage({ type: 'params', params: { delta } })
    },

    /** Forget the room (a file switch): the next file's is learned afresh. */
    reset() {
      worklet?.port.postMessage({ type: 'reset' })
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

export const dereverbEffect = {
  id: 'dereverb',
  name: 'Dereverb',
  latencySamples: DEREVERB_LATENCY_SAMPLES,
  createNodes(audioContext) {
    return createDereverb(audioContext)
  },
}
