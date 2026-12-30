/**
 * Dereverb — worklet kernel: online WPE (dsp/wpeOnline.js) on a 2048 / 512
 * STFT with nara_wpe's periodic Blackman window, one filter per channel.
 *
 * This file is BOTH a normal ES module (exports DereverbKernel and
 * processDereverbBuffer, for the apply path's tests and scripts) AND an
 * AudioWorklet module (registers 'dereverb-processor' when loaded in a worklet
 * scope). The worklet loader pulls it through `?worker&url`.
 *
 * ⚠ THE WORK OF A FRAME IS SPREAD OVER THE NEXT HOP. A frame's RLS update
 * costs ~1.5 ms per channel (measured in Node, 1025 bins × 15 taps), against
 * 2.9 ms for a whole 128-sample render quantum at 44.1 kHz — done in the
 * quantum the frame completes in, stereo would overrun it on every fourth
 * quantum. So a completed frame's bins are solved a slice per block, in step
 * with the samples of the following hop, and the frame is synthesised when
 * the next one completes. That costs one hop of latency
 * (DEREVERB_LATENCY_SAMPLES = 2048 + 512) and makes the per-quantum cost even.
 *
 * Output is bit-for-bit independent of the block size (the bins are solved in
 * the same order on the same data whatever the slicing) — tested.
 *
 * MIX blends the input back in the spectrum (out = mix·Z + (1 − mix)·Y), so dry
 * and wet share the STFT and the latency. DELTA plays what is removed:
 * mix·(Y − Z).
 */

import { getFFT, rfftBinCount } from './dsp/fft.js'
import { OnlineWpe, WPE_ONLINE } from './dsp/wpeOnline.js'

/** nara's stft default: a periodic Blackman window (dsp/wpe.js has the same). */
function blackmanPeriodic(size) {
  const w = new Float64Array(size)
  for (let n = 0; n < size; n++) {
    const a = (2 * Math.PI * n) / size
    w[n] = 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a)
  }
  return w
}

/**
 * The order a frame's bins are solved in across the hop: every `stride`-th bin,
 * then the next offset. Speech puts its energy (and so most of the RLS work —
 * quiet bins skip the update) low in the spectrum; solved low to high, the
 * first render quanta of every hop carried most of it. The bins are independent,
 * so the result does not depend on the order.
 */
function interleavedOrder(F, stride) {
  const order = new Int32Array(F)
  let n = 0
  for (let o = 0; o < stride; o++) for (let f = o; f < F; f += stride) order[n++] = f
  return order
}

const SIZE = WPE_ONLINE.size
const HOP = WPE_ONLINE.shift

/** fftSize of the STFT, plus the hop the deferred solve adds. */
export const DEREVERB_LATENCY_SAMPLES = SIZE + HOP

/**
 * Audio the apply path renders before the region and throws away: the filter
 * starts from nothing, and with α 0.99 at a 512 hop it remembers ~1.2 s, so a
 * few seconds of the room before the selection let it arrive converged.
 * Measured: see test/dsp/dereverb.test.js.
 */
export const DEREVERB_PREROLL_S = 4

export const DEREVERB_KERNEL_DEFAULTS = Object.freeze({ mix: 1, delta: false })

/** One channel: framing, the deferred solve, synthesis. */
class DereverbChannel {
  constructor(fft, window, wpeOpts = {}) {
    this.fft = fft
    this.window = window
    this.F = rfftBinCount(SIZE)
    this.wpe = new OnlineWpe(this.F, wpeOpts)
    this.rebuild = null
    this.order = interleavedOrder(this.F, 8)
    this.inRing = new Float64Array(SIZE)
    this.inWrite = 0
    this.frame = new Float64Array(SIZE)
    // The frame being solved: Y (kept for MIX / DELTA) and Z (solved in place).
    this.yRe = new Float64Array(this.F)
    this.yIm = new Float64Array(this.F)
    this.zRe = new Float64Array(this.F)
    this.zIm = new Float64Array(this.F)
    this.ola = new Float64Array(SIZE)
    this.olaWin = new Float64Array(SIZE)
    this.outCap = SIZE + 2 * HOP
    this.outRing = new Float64Array(this.outCap)
    this.reset()
  }

  reset() {
    this.wpe.reset()
    this.inRing.fill(0)
    this.inWrite = 0
    this.ola.fill(0)
    this.olaWin.fill(0)
    this.outRing.fill(0)
    this.outRead = 0
    // Two hops of silence pre-loaded: one the plain STFT needs, one for the
    // deferred solve — together with the framing, exactly DEREVERB_LATENCY_SAMPLES.
    this.outWrite = 2 * HOP
    this.pending = false
    this.solved = 0
  }

  /** Window and transform the frame that just completed; nothing solved yet. */
  startFrame() {
    // A bench delay change rebuilds the filter here, on a frame boundary, so
    // no frame is ever begun on one filter and finished on another.
    if (this.rebuild) {
      this.wpe = new OnlineWpe(this.F, this.rebuild)
      this.rebuild = null
    }
    const { inRing, frame, window } = this
    let r = this.inWrite
    for (let i = 0; i < SIZE; i++) {
      frame[i] = inRing[r] * window[i]
      r = r + 1 === SIZE ? 0 : r + 1
    }
    this.fft.rfft(frame, this.zRe, this.zIm)
    this.yRe.set(this.zRe)
    this.yIm.set(this.zIm)
    this.wpe.beginFrame(this.zRe, this.zIm)
    this.pending = true
    this.solved = 0
  }

  /** Solve the pending frame's bins up to `upTo`. */
  solveTo(upTo) {
    if (!this.pending || upTo <= this.solved) return
    this.wpe.processBins(this.zRe, this.zIm, this.solved, upTo, this.order)
    this.solved = upTo
  }

  /** Finish the pending frame and overlap-add one hop into the output FIFO. */
  finishFrame(mix, delta) {
    this.solveTo(this.F)
    this.wpe.endFrame()
    const { zRe, zIm, yRe, yIm, frame, window, ola, olaWin } = this
    const dry = 1 - mix
    for (let f = 0; f < this.F; f++) {
      // ⚠ NEVER LOUDER THAN THE INPUT, bin by bin: removing reverb only takes
      // energy away, so a Z above Y is the prediction being wrong — after a
      // seek or a stop the past it predicts from is not this audio's, and the
      // filter subtracts a tail that is not there (heard as phasing, bursts
      // and sound out of silence). Z keeps its phase at Y's magnitude. The
      // filter still LEARNS from the unclamped Z (wpeOnline.js).
      let zr = zRe[f]
      let zi = zIm[f]
      const pz = zr * zr + zi * zi
      const py = yRe[f] * yRe[f] + yIm[f] * yIm[f]
      if (pz > py) {
        const g = pz > 0 ? Math.sqrt(py / pz) : 0
        zr *= g
        zi *= g
      }
      const wr = mix * zr + dry * yRe[f]
      const wi = mix * zi + dry * yIm[f]
      zRe[f] = delta ? yRe[f] - wr : wr
      zIm[f] = delta ? yIm[f] - wi : wi
    }
    this.fft.irfft(zRe, zIm, frame)
    for (let i = 0; i < SIZE; i++) {
      const w = window[i]
      ola[i] += frame[i] * w
      olaWin[i] += w * w
    }
    for (let i = 0; i < HOP; i++) {
      const d = olaWin[i]
      this.outRing[this.outWrite] = d > 1e-12 ? ola[i] / d : 0
      this.outWrite = this.outWrite + 1 === this.outCap ? 0 : this.outWrite + 1
    }
    ola.copyWithin(0, HOP)
    ola.fill(0, SIZE - HOP)
    olaWin.copyWithin(0, HOP)
    olaWin.fill(0, SIZE - HOP)
    this.pending = false
  }
}

export class DereverbKernel {
  constructor(sampleRate, channels = 2) {
    this.sampleRate = sampleRate
    this.fft = getFFT(SIZE)
    this.window = blackmanPeriodic(SIZE)
    this.channels = []
    this.sinceHop = 0
    this.mix = DEREVERB_KERNEL_DEFAULTS.mix
    this.delta = DEREVERB_KERNEL_DEFAULTS.delta
    this.wpeOpts = { delay: WPE_ONLINE.delay, alpha: WPE_ONLINE.alpha }
    this._ensure(channels)
  }

  _ensure(n) {
    while (this.channels.length < n) {
      const ch = new DereverbChannel(this.fft, this.window, this.wpeOpts)
      // ⚠ A channel that appears mid-stream (the worklet starts mono and turns
      // stereo at the first Play) must join IN STEP with channel 0: same ring
      // positions, same frame pending — the hop clock is shared, so a fresh
      // channel framed from its own zero came out up to a hop LATER than
      // channel 0, and L / R a few ms apart sound like phasing.
      const lead = this.channels[0]
      if (lead) {
        ch.inWrite = lead.inWrite
        ch.outRead = lead.outRead
        ch.outWrite = lead.outWrite
        if (lead.pending) ch.startFrame()
      }
      this.channels.push(ch)
    }
  }

  setParams(p = {}) {
    // BENCH ONLY (dev builds; DereverbModal): the prediction delay in frames
    // and the forgetting factor. A new delay changes the filter's shape, so
    // every channel starts over (at its next frame) and re-learns the room;
    // alpha only changes how fast it forgets and is taken at once.
    if ((p.delay === 2 || p.delay === 4) && p.delay !== this.wpeOpts.delay) {
      this.wpeOpts = { ...this.wpeOpts, delay: p.delay }
      for (const ch of this.channels) ch.rebuild = { ...this.wpeOpts }
    }
    if (typeof p.alpha === 'number' && p.alpha > 0.9 && p.alpha < 1 && p.alpha !== this.wpeOpts.alpha) {
      this.wpeOpts = { ...this.wpeOpts, alpha: p.alpha }
      for (const ch of this.channels) {
        ch.wpe.alpha = p.alpha
        if (ch.rebuild) ch.rebuild.alpha = p.alpha
      }
    }
    if (typeof p.mix === 'number' && Number.isFinite(p.mix)) this.mix = Math.max(0, Math.min(1, p.mix))
    if (p.delta !== undefined) this.delta = !!p.delta
  }

  /** Forget the room — a new file. */
  reset() {
    for (const ch of this.channels) ch.reset()
    this.sinceHop = 0
  }

  /**
   * input / output: arrays of channel Float32Arrays (output may alias input).
   * Every channel is advanced on one shared hop clock.
   */
  process(input, output, n) {
    this._ensure(output.length)
    // ⚠ EVERY CHANNEL ADVANCES EVERY BLOCK, even one the block does not carry:
    // Web Audio hands a worklet MONO while its input is silent (transport
    // stopped) and stereo again at Play. Advancing only the channels present
    // left channel 1 behind by those blocks while the shared hop clock moved
    // on, so after each stop the right channel came out 128·k samples off the
    // left — comb-filter phasing that grew with plays. A missing channel takes
    // the first input's samples and its output is thrown away.
    const nCh = this.channels.length
    const F = this.channels[0].F
    let since = this.sinceHop
    for (let i = 0; i < n; i++) {
      since++
      const hopDone = since === HOP
      for (let c = 0; c < nCh; c++) {
        const ch = this.channels[c]
        const src = input[c] ?? input[0]
        ch.inRing[ch.inWrite] = src ? src[i] : 0
        ch.inWrite = ch.inWrite + 1 === SIZE ? 0 : ch.inWrite + 1
        if (hopDone) {
          if (ch.pending) ch.finishFrame(this.mix, this.delta)
          ch.startFrame()
        }
        if (c < output.length) output[c][i] = ch.outRing[ch.outRead]
        ch.outRead = ch.outRead + 1 === ch.outCap ? 0 : ch.outRead + 1
      }
      if (hopDone) since = 0
    }
    this.sinceHop = since
    // Solve the pending frames in step with the hop: by the end of this block,
    // the share of bins the share of the hop that has passed.
    const upTo = Math.min(F, Math.ceil((F * since) / HOP))
    for (let c = 0; c < nCh; c++) this.channels[c].solveTo(upTo)
  }
}

/**
 * A whole buffer through a fresh kernel: the raw stream, DEREVERB_LATENCY_SAMPLES
 * late and as long as the input (what the worklet node gives; chunkRender.js).
 */
export function processDereverbStream(channelData, sampleRate, params = {}, block = 128) {
  const kernel = new DereverbKernel(sampleRate, channelData.length)
  kernel.setParams(params)
  const total = channelData[0].length
  const out = channelData.map(() => new Float32Array(total))
  for (let off = 0; off < total; off += block) {
    const len = Math.min(block, total - off)
    kernel.process(
      channelData.map(c => c.subarray(off, off + len)),
      out.map(c => c.subarray(off, off + len)),
      len,
    )
  }
  return { channelData: out }
}

/**
 * One-shot offline convenience: a whole buffer through a fresh kernel, the
 * latency trimmed. For tests and scripts; the app renders through the worklet.
 */
export function processDereverbBuffer(channelData, sampleRate, params = {}, block = 128) {
  const L = DEREVERB_LATENCY_SAMPLES
  const n = channelData[0].length
  const inp = channelData.map((c) => { const x = new Float32Array(n + L); x.set(c); return x })
  const out = processDereverbStream(inp, sampleRate, params, block).channelData
  return { channelData: out.map(c => c.slice(L, L + n)) }
}

// ── AudioWorklet registration (worklet scope only) ──────────────────────────

if (typeof registerProcessor === 'function') {
  class DereverbWorkletProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super()
      this.kernel = new DereverbKernel(sampleRate, options?.outputChannelCount?.[0] ?? 1)
      if (options?.processorOptions?.params) this.kernel.setParams(options.processorOptions.params)
      this.port.onmessage = (e) => {
        const d = e.data
        if (d?.type === 'params') this.kernel.setParams(d.params)
        else if (d?.type === 'reset') this.kernel.reset()
      }
    }

    process(inputs, outputs) {
      const output = outputs[0]
      if (!output || output.length === 0) return true
      const input = inputs[0]
      // No input connected: run on silence so the latency line keeps moving
      // (the silent frames are not learned from — SILENT_POWER).
      const src = input && input.length ? input : output.map(() => null)
      this.kernel.process(src, output, output[0].length)
      return true
    }
  }

  registerProcessor('dereverb-processor', DereverbWorkletProcessor)
}
