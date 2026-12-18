/**
 * PHATaSS — real-time effect chain wrapper.
 *
 * The DSP lives in ../phatassProcessor.js (TAPE → makeup → Warmth → its peak
 * guard → the HF shelves) and runs in an AudioWorklet. The offline apply path renders through
 * the same worklet in an OfflineAudioContext, so preview and apply share one
 * code path.
 *
 * The worklet module loads asynchronously; until it's ready the effect passes
 * audio through unprocessed, then splices the worklet node in.
 */

import { ensurePhatassWorklet } from '../phatassWorkletLoader.js'
import { createLevelTap } from './levelTap.js'
import { PHATASS_DEFAULTS, toKernelParams, phatassLatencySamples } from '../phatassParams.js'
import { SaturationMeterFollower } from '../dsp/saturationMeter.js'

export { PHATASS_DEFAULTS, toKernelParams } from '../phatassParams.js'

export function createPhatass(audioContext) {
  const input = audioContext.createGain()
  // preOutput is a stable internal hand-off — see the note in airBand.js.
  const preOutput = audioContext.createGain()
  const output = audioContext.createGain()

  let params = { ...PHATASS_DEFAULTS }
  let worklet = null
  let destroyed = false
  // The saturation meter's energy followers, fed by the worklet's posts.
  const satMeter = new SaturationMeterFollower(audioContext.sampleRate)

  input.connect(preOutput)
  preOutput.connect(output)

  ensurePhatassWorklet(audioContext)
    .then(() => {
      if (destroyed) return
      worklet = new AudioWorkletNode(audioContext, 'phatass-processor', {
        processorOptions: { params: toKernelParams(params) },
      })
      worklet.port.onmessage = (e) => {
        if (e.data?.type === 'sat') satMeter.push(e.data, e.data.frames)
      }
      input.disconnect(preOutput)
      input.connect(worklet)
      worklet.connect(preOutput)
    })
    .catch((err) => {
      console.error('PHATaSS worklet failed to load, running bypassed:', err)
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
      return worklet ? phatassLatencySamples(audioContext.sampleRate) : 0
    },

    setParam(name, value) {
      if (!(name in params)) return
      params[name] = value
      worklet?.port.postMessage({ type: 'params', params: toKernelParams(params) })
    },

    getParam(name) {
      return params[name]
    },

    /** What TAPE and Warmth are adding, dB re the clean signal (−Infinity at rest). */
    getSaturationDb() {
      return satMeter.readingDb
    },

    // The tap sits ahead of the worklet, where Input is applied, so the IN
    // meter is offset by Input here: it reads what the plugin is driven with.
    getInputLevels(channelCount) {
      const levels = inputTap.getLevels(channelCount)
      const g = toKernelParams(params).inputGainDb
      if (!g) return levels
      return {
        count: levels.count,
        channels: levels.channels.map(c => ({ rmsDb: c.rmsDb + g, peakDb: c.peakDb + g })),
      }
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

export const phatassEffect = {
  id: 'phatass',
  name: 'PHATaSS',
  createNodes(audioContext) {
    return createPhatass(audioContext)
  },
}
