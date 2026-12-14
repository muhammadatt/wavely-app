/**
 * The De-Esser's EVENT stage as an AudioWorklet (see dsp/eventDeEsser.js):
 * one gain per "s", decided with lookahead. A post-stage after the softener
 * kernel, like Soften; the apply path trims its constant latency.
 *
 * Meter message ~30 Hz: { type: 'gr', cutDb, scope, s } — the deepest cut since
 * the last message, and one activity-scope point per quantum in the
 * De-Esser's layout ([input peak, output peak, held dB, 0], SCOPE_STRIDE),
 * and `s`, the "s" sounds heard since the last message (kernel.takeS) or null.
 */

import { EventDeEsserKernel } from './dsp/eventDeEsser.js'

const STRIDE = 4
const BATCH_MAX = 64

if (typeof registerProcessor === 'function') {
  class EventDeEsserWorkletProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super()
      this.kernel = new EventDeEsserKernel(sampleRate, options?.outputChannelCount?.[0] ?? 2)
      if (options?.processorOptions?.params) this.kernel.setParams(options.processorOptions.params)
      this.scope = new Float32Array(BATCH_MAX * STRIDE)
      this.scopeCount = 0
      this.period = Math.max(1, Math.round(sampleRate / 30 / 128))
      this.quanta = 0
      this.port.onmessage = (e) => {
        if (e.data?.type === 'params') this.kernel.setParams(e.data.params)
      }
    }

    process(inputs, outputs) {
      const input = inputs[0]
      const output = outputs[0]
      if (!output || output.length === 0) return true
      const n = output[0].length
      // No input connected: keep the delay line running on silence so what was
      // already inside it still plays out.
      const ins = input && input.length ? input : output.map(() => new Float32Array(n))
      if (ins.length !== output.length) {
        // Channel count mismatch (a mono source into a stereo node): pad or drop.
        const padded = output.map((_, c) => ins[Math.min(c, ins.length - 1)])
        this.kernel.process(padded, output, n)
      } else {
        this.kernel.process(ins, output, n)
      }
      const k = this.kernel
      const sc = this.scope
      if (this.scopeCount < BATCH_MAX) {
        const o = this.scopeCount * STRIDE
        sc[o] = k.scopeIn; sc[o + 1] = k.scopeOut; sc[o + 2] = k.scopeHeld; sc[o + 3] = 0
        this.scopeCount++
      } else {
        const o = (BATCH_MAX - 1) * STRIDE
        sc[o] = Math.max(sc[o], k.scopeIn)
        sc[o + 1] = Math.max(sc[o + 1], k.scopeOut)
        sc[o + 2] = Math.max(sc[o + 2], k.scopeHeld)
      }
      if (++this.quanta >= this.period) {
        this.quanta = 0
        this.port.postMessage({ type: 'gr', cutDb: k.takeCut(), scope: sc.subarray(0, this.scopeCount * STRIDE), s: k.takeS(), det: k.takeDet() })
        this.scopeCount = 0
      }
      return true
    }
  }
  registerProcessor('event-de-esser-processor', EventDeEsserWorkletProcessor)
}
