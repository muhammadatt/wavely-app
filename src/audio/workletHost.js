/**
 * The plugins' AudioWorklet processors run OUTSIDE an audio context, in a
 * plain worker (docs/disk-backed-audio-stage-2.md, step 6): how a region too
 * long to hold is rendered through a plugin, a window at a time.
 *
 * Apply renders a region in an OfflineAudioContext, which wants its whole
 * input and gives back its whole output: two copies of the region in memory.
 * The processors themselves are plain classes with `process(inputs, outputs)`
 * called once per 128-sample block; given the three globals they expect
 * (`AudioWorkletProcessor`, `registerProcessor`, `sampleRate`) they run here
 * exactly as they do there, the same code on the same block grid, fed and
 * drained in windows. So EVERY plugin streams, with no kernel of its own for
 * the purpose, and what it renders is what the OfflineAudioContext renders
 * (measured in the browser by `npm run apply:check`).
 *
 * ⚠ THE GLOBALS MUST BE THERE BEFORE A PROCESSOR MODULE IS EVALUATED: each
 * registers under `if (typeof registerProcessor === 'function')` at module
 * scope. So workletGlobals.js, which installs them as it loads, is this
 * file's FIRST import, ahead of the processors. A processor module some other
 * code imported earlier in the same realm registered nothing, which is why
 * the render worker is a realm of its own and the main thread never imports
 * this file.
 *
 * ⚠ ONE RENDER PER REALM AT A TIME: `sampleRate` is a global the processors
 * read, as it is in a worklet.
 */

// FIRST, before any processor module below is evaluated.
import { installWorkletGlobals, registeredProcessor } from './workletGlobals.js'
import './airBandProcessor.js'
import './deEsserProcessor.js'
import './denoiserProcessor.js'
import './dereverbProcessor.js'
import './eqProcessor.js'
import './eventDeEsserProcessor.js'
import './fet1176Processor.js'
import './hfLimiterProcessor.js'
import './humNotchProcessor.js'
import './inflatorProcessor.js'
import './la2aProcessor.js'
import './phatassProcessor.js'
import './plosiveProcessor.js'
import './resonanceProcessor.js'
import './saturationBenchProcessor.js'
import './schepsProcessor.js'
import './softClipperProcessor.js'
import './vocalSatProcessor.js'
import './voxPressorProcessor.js'

/** The render quantum. */
export const WORKLET_BLOCK = 128

/** Every processor the host can run, by its registered name. */
export const HOSTED_PROCESSORS = [
  'air-band-processor', 'de-esser-processor', 'denoiser-processor', 'dereverb-processor', 'manual-eq-processor',
  'event-de-esser-processor', 'fet1176-processor', 'hf-limiter-processor', 'hum-notch-processor', 'inflator-processor',
  'la2a-processor', 'phatass-processor', 'plosive-processor', 'resonance-processor', 'saturation-bench-processor',
  'scheps-processor', 'soft-clipper-processor', 'vocal-sat-processor', 'vox-pressor-processor',
]

function processorClass(name) {
  const ctor = registeredProcessor(name)
  if (!ctor) {
    throw new Error(HOSTED_PROCESSORS.includes(name)
      ? `"${name}" did not register: its module was loaded before the worklet globals were installed`
      : `No worklet processor named "${name}"`)
  }
  return ctor
}

/**
 * A chain of processors as one stream: the plugin and any stages before or
 * after it, connected in series as `applyWorkletRegion` connects their nodes.
 *
 * @param {{ processorName: string, kernelParams: object, processorOptions?: object }[]} stages  in signal order
 * @returns {Promise<{ process(channelData: Float32Array[]): Float32Array[] }>}
 *   `process` takes any number of frames — every call but the last a whole
 *   number of blocks — and returns as many, delayed by the chain's latency.
 */
export async function createWorkletChain(stages, sampleRate, channels, scope = globalThis) {
  installWorkletGlobals(scope)
  scope.sampleRate = sampleRate
  scope.currentFrame = 0
  scope.currentTime = 0
  const nodes = []
  for (const st of stages) {
    const Ctor = processorClass(st.processorName)
    nodes.push({
      processor: new Ctor({
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: channels,
        outputChannelCount: [channels],
        processorOptions: { params: st.kernelParams, ...(st.processorOptions ?? {}) },
      }),
      out: Array.from({ length: channels }, () => new Float32Array(WORKLET_BLOCK)),
    })
  }
  const feed = Array.from({ length: channels }, () => new Float32Array(WORKLET_BLOCK))
  let ended = false

  return {
    process(channelData) {
      if (ended) throw new Error('The worklet chain was given audio after a short last block')
      const n = channelData[0].length
      if (n % WORKLET_BLOCK !== 0) ended = true
      const result = Array.from({ length: channels }, () => new Float32Array(n))
      for (let at = 0; at < n; at += WORKLET_BLOCK) {
        const take = Math.min(WORKLET_BLOCK, n - at)
        for (let c = 0; c < channels; c++) {
          // A short last block is padded with silence: an offline context
          // renders whole quanta, and its source has ended by then.
          if (take < WORKLET_BLOCK) feed[c].fill(0)
          feed[c].set(channelData[c].subarray(at, at + take))
        }
        let input = feed
        for (const node of nodes) {
          // A node's output starts each quantum as silence.
          for (const o of node.out) o.fill(0)
          node.processor.process([input], [node.out], {})
          input = node.out
        }
        for (let c = 0; c < channels; c++) result[c].set(take < WORKLET_BLOCK ? input[c].subarray(0, take) : input[c], at)
        scope.currentFrame += WORKLET_BLOCK
        scope.currentTime = scope.currentFrame / sampleRate
      }
      return result
    },
  }
}
