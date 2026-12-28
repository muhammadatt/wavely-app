/**
 * VoxPressor's exact per-stage restores (`measureVoxPressorExact`) for a
 * region too long to hold in memory (docs/disk-backed-audio-stage-2.md, step
 * 6): one pass over the region per stage, the stages run as the offline
 * renders run them, a window at a time.
 *
 * Each stage is `{ push(channels) → channels, flush() → channels }`. A kernel
 * runs in 128-sample blocks counted from its first sample, whatever the
 * window size, and its latency is dropped from the head and flushed with
 * zeros at the end, so the stages line up as the in-memory copies do.
 */
import { VoxPressorKernel } from './voxPressorProcessor.js'
import { LinkedPeakLimiter } from './dsp/peakLimiter.js'
import { float32AtOrBelow } from './dsp/makeupReference.js'
import { voxExactSteps } from './voxPressorSolve.js'
import { runStreamOp } from './streamSession.js'
import { blockStage, gainStage, aligned, emptyChannels as empty } from './streamStages.js'

/** `limitChannels`' limiter, in place on a copy of each window. */
function limiterStage(ceilingDb, sampleRate, chans) {
  const lim = new LinkedPeakLimiter(sampleRate)
  lim.setThreshold(Number.isFinite(ceilingDb) ? float32AtOrBelow(Math.exp(ceilingDb * (Math.LN10 / 20))) : 0)
  return {
    latency: lim.latencySamples,
    push(data) {
      const io = data.map(d => d.slice())
      if (io[0].length) lim.process(io, io[0].length)
      return io
    },
    flush: () => empty(chans),
  }
}

function kernelStage(sampleRate, chans, params) {
  const kernel = new VoxPressorKernel(sampleRate)
  kernel.setParams(params)
  return aligned(blockStage(kernel, chans), kernel.latencySamples, chans)
}

/**
 * The stream op (audio/streamOps.js) for one pass of `voxExactSteps`: the
 * region through the Peaks stage — and, `upTo: 'body'`, the Body stage after
 * it — to the peak the pass ends on, dBFS.
 */
export function voxExactPassOp(params, sampleRate, channels) {
  const { solved, sourcePeakDb, upTo, peaksGainDb = 0, bodyAlignDb = 0 } = params
  const base = {
    ...solved, oversample: false, listen: 'off', outputDb: 0, makeupDb: 0,
    deEssOn: false, parallelOn: false, density: 0, sourcePeakDb: null,
  }
  const limiter = () => {
    const stage = limiterStage(sourcePeakDb, sampleRate, channels)
    return aligned(stage, stage.latency, channels)
  }
  const stages = []
  if (solved.peaksOn) {
    stages.push(
      kernelStage(sampleRate, channels, { ...base, peaksOn: true, bodyOn: false, peaksMakeupDb: 0, peaksCeilingDb: null }),
      gainStage(peaksGainDb, channels),
      limiter(),
    )
  }
  if (upTo === 'body') {
    stages.push(
      kernelStage(sampleRate, channels, {
        ...base, peaksOn: false, bodyOn: true, bodyAlignDb, bodyMakeupDb: solved.bodyMakeupDb, bodyCeilingDb: null,
      }),
      limiter(),
    )
  }
  let peak = 0
  const read = (data) => {
    for (const ch of data) {
      for (let i = 0; i < ch.length; i++) {
        const a = ch[i] < 0 ? -ch[i] : ch[i]
        if (a > peak) peak = a
      }
    }
  }
  /** Send `data` in at stage `from`, and each later stage's flush after it when `flushing`. */
  const through = (data, from, flushing) => {
    let cur = data
    for (let s = from; s < stages.length; s++) {
      cur = stages[s].push(cur)
      if (!cur[0].length && !flushing) return
    }
    read(cur)
  }
  return {
    push(channelData) {
      through(channelData, 0, false)
      return null
    },
    finish() {
      // Each stage's held audio goes through the stages after it, in order.
      for (let s = 0; s < stages.length; s++) {
        const rest = stages[s].flush()
        if (s + 1 < stages.length) through(rest, s + 1, true)
        else read(rest)
      }
      return { result: { peakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity } }
    },
  }
}

/** `measureVoxPressorExact` over a region read once per stage. Resolves the corrected params. */
export async function streamVoxPressorExact(segments, start, end, sampleRate, channels, solved, sourcePeakDb, {
  createWorker, job = { cancelled: false }, windowFrames,
}) {
  const steps = voxExactSteps(solved, sourcePeakDb)
  let step = steps.next()
  while (!step.done) {
    const { result } = await runStreamOp(segments, start, end, sampleRate, channels, {
      op: 'voxExactPass', params: { solved, sourcePeakDb, ...step.value }, createWorker, job, windowFrames, why: 'VoxPressor measurement',
    })
    step = steps.next(result.peakDb)
  }
  return step.value
}
