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
import { applyTimer } from './applyTiming.js'
import { VoxPressorKernel } from './voxPressorProcessor.js'
import { LinkedPeakLimiter } from './dsp/peakLimiter.js'
import { float32AtOrBelow } from './dsp/makeupReference.js'
import { voxExactSteps } from './voxPressorSolve.js'
import { runStreamOp } from './streamSession.js'
import { blockStage, gainStage, aligned, emptyChannels as empty } from './streamStages.js'
import { planChunks, RENDER_BLOCK } from './chunkedApply.js'
import { readWindow } from './regionStream.js'
import { regionPeakBoundDb } from './analysisWindow.js'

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
  const { solved, sourcePeakDb, upTo, peaksGainDb = 0, bodyAlignDb = 0, skip = 0, length = Infinity } = params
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
  // Output frame i answers input frame i (every stage is latency-aligned), so
  // a chunk of a parallel pass reads its own part and skips its run-in.
  let seen = 0
  const read = (data) => {
    const n = data[0]?.length ?? 0
    const a = Math.max(0, skip - seen)
    const b = Math.min(n, skip + length - seen)
    seen += n
    for (const ch of data) {
      for (let i = a; i < b; i++) {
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

/**
 * Audio a chunk of a parallel pass is given past its own end, seconds: the
 * limiters and the LA-2A look ahead (4 ms and up to 20), and a chunk that
 * stopped at its last sample would see zeros there.
 */
export const VOX_EXACT_TAIL_S = 0.1

/** One chunk of a parallel pass, whole, in the worker: the peak of its own part, dBFS. */
export function voxExactChunkPeakDb(channelData, sampleRate, params) {
  const op = voxExactPassOp(params, sampleRate, channelData.length)
  // The kernels count their 128-sample blocks from the first sample whatever
  // the window, so the chunk goes in at once.
  op.push(channelData)
  return op.finish().result.peakDb
}

/** The chunks of a parallel pass over `numSamples` (chunkedApply.js's, with the tail). */
export function voxExactChunks(numSamples, sampleRate, count) {
  const tail = Math.round(VOX_EXACT_TAIL_S * sampleRate)
  return planChunks(numSamples, 0, tail, sampleRate, count).map(c => ({
    ...c, to: Math.min(numSamples, Math.ceil(c.to / RENDER_BLOCK) * RENDER_BLOCK),
  }))
}

/**
 * A parallel pass's chunk, seconds. SHORT, because the pass is a search (see
 * `chunkedVoxPressorExact`) and a short chunk is a small thing to render to
 * rule a stretch in or out; not shorter, because every chunk renders the
 * shared 6 s run-in on top of itself. Reasoned, not tuned on real files.
 */
export const VOX_EXACT_CHUNK_S = 15

/**
 * How far over (its input's peak + its makeup) a stage's output peak can
 * stand, dB. The Peaks stage is a gain never above 1 on each sample, so its
 * margin is rounding. The Body stage's valve and filters move a peak a
 * little: measured on four voice clips at three settings and two levels, a
 * block's output peak stood at most 0.41 dB over (0.25 / 1 / 5 s blocks), so
 * 1.5 dB. Too small a margin would skip a chunk that held the peak; too large
 * only renders chunks that could not.
 */
export const VOX_PEAKS_BOUND_MARGIN_DB = 0.1
export const VOX_BODY_BOUND_MARGIN_DB = 1.5

/** A search stops once nothing left could beat the peak found by more than this, dB. */
export const VOX_EXACT_SEARCH_TOLERANCE_DB = 0.0005

/**
 * The most a pass's peak could be over a stretch whose input peaks at
 * `inputPeakDb`, dBFS: each stage in the pass adds at most its gain and its
 * margin, and each stage's limiter holds the source peak.
 */
export function voxExactBoundDb(inputPeakDb, solved, sourcePeakDb, pass) {
  const ceiling = Number.isFinite(sourcePeakDb) ? sourcePeakDb : Infinity
  let db = inputPeakDb
  if (solved.peaksOn) db = Math.min(ceiling, db + (pass.peaksGainDb ?? 0) + VOX_PEAKS_BOUND_MARGIN_DB)
  if (pass.upTo === 'body') db = Math.min(ceiling, db + (solved.bodyMakeupDb ?? 0) + VOX_BODY_BOUND_MARGIN_DB)
  return db
}

/**
 * `streamVoxPressorExact` with each pass cut into chunks that render on
 * `workers` process workers at once (they answer `voxExactChunk`). A pass ends
 * on a PEAK, and the region's is the largest of its chunks'; a chunk's stages
 * settle on the shared run-in as VoxPressor's own chunks do (chunkStitch.js),
 * so the restores come out the one-pass ones (pinned to 0.001 dB by
 * test/ui/streamedMeasure.test.js).
 *
 * ⚠ A PASS IS A SEARCH, LOUDEST FIRST, AND MOSTLY RENDERS A FEW CHUNKS. A
 * stage only turns its input down and then adds its makeup, so a chunk's
 * peak cannot pass its input's peak plus the makeups (`voxExactBoundDb`), and
 * the input's peak is in the peak cache, unread (`regionPeakBoundDb`). The
 * chunks are taken in order of that bound, and the pass stops when the next
 * one could not beat the peak already found — at once when the loudest chunk
 * reaches the limiter, which is the usual case since the makeups lift the
 * peaks over the source's. It was every chunk of the file, twice: a minute of
 * a two-hour apply. `search: false` renders them all (the tests compare).
 */
export async function chunkedVoxPressorExact(segments, start, end, sampleRate, channels, solved, sourcePeakDb, {
  createWorker, count = null, workers, onProgress = null, search = true,
}) {
  const numSamples = Math.ceil((end - start) * sampleRate)
  const plan = voxExactChunks(numSamples, sampleRate, count ?? Math.max(1, Math.ceil(numSamples / (VOX_EXACT_CHUNK_S * sampleRate))))
  // Each chunk's own part of the region, and the most its input could peak at.
  const inputBoundDb = plan.map((c) => {
    if (!search) return Infinity
    const a = start + (c.from + c.skip) / sampleRate
    return regionPeakBoundDb(segments, a, Math.min(end, a + c.length / sampleRate), sampleRate, channels)
  })
  // Filled inside the try below: a worker that cannot start must not leave the ones before it running.
  const pool = []
  let timer = null
  const ask = (worker, c, pass) => timer.read(readWindow(segments, start, end, sampleRate, channels, c.from, c.to - c.from, 'VoxPressor measurement'))
    .then(data => timer.busy(new Promise((resolve, reject) => {
      worker.onmessage = (e) => {
        if (e.data?.type === 'done') resolve(e.data.peakDb)
        else reject(new Error(e.data?.message ?? 'the VoxPressor measurement failed'))
      }
      worker.onerror = err => reject(err instanceof Error ? err : new Error(err?.message ?? 'the measurement worker failed'))
      worker.postMessage({
        __id: 0, type: 'voxExactChunk', channelData: data, sampleRate,
        params: { solved, sourcePeakDb, ...pass, skip: c.skip, length: c.length },
      }, data.map(d => d.buffer))
    })))
  try {
    for (let k = Math.max(1, Math.min(workers, plan.length)); k > 0; k--) pool.push(createWorker())
    const steps = voxExactSteps(solved, sourcePeakDb)
    let step = steps.next()
    // A pass per stage that is in (voxExactSteps): Peaks, then Body.
    const passes = (solved.peaksOn ? 1 : 0) + (solved.bodyOn ? 1 : 0) || 1
    let passesDone = 0
    while (!step.done) {
      const pass = step.value
      timer = applyTimer(`voxPressor measurement, ${pass.upTo} pass`, { seconds: numSamples / sampleRate, workers: pool.length, chunks: plan.length })
      // Loudest first; a chunk of silence can hold no peak at all.
      const queue = plan
        .map((c, i) => ({ c, boundDb: search ? voxExactBoundDb(inputBoundDb[i], solved, sourcePeakDb, pass) : Infinity }))
        .filter(q => q.boundDb > -Infinity)
        .sort((x, y) => y.boundDb - x.boundDb)
      let next = 0
      let rendered = 0
      let peakDb = -Infinity
      await Promise.all(pool.map(async (worker) => {
        // The queue is in order, so the first chunk that cannot win ends it for every worker.
        while (next < queue.length && queue[next].boundDb > peakDb + VOX_EXACT_SEARCH_TOLERANCE_DB) {
          const db = await ask(worker, queue[next++].c, pass)
          rendered++
          if (db > peakDb) peakDb = db
          onProgress?.(Math.min(1, (passesDone + rendered / plan.length) / passes))
        }
      }))
      timer.done({ rendered })
      onProgress?.(Math.min(1, ++passesDone / passes))
      step = steps.next(peakDb)
    }
    return step.value
  } finally {
    for (const w of pool) w.terminate()
  }
}
