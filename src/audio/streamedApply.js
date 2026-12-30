/**
 * A plugin applied to a region too long to hold in memory
 * (docs/disk-backed-audio-stage-2.md, 4.5; step 6). Two ways, both reading
 * the timeline a window at a time (regionStream.js) and writing the result
 * as a rendered source, chunk by chunk (renderedSource.js):
 *
 * - `streamWorkletRegion`: the plugin's own worklet processors in ONE worker
 *   (workletHost.js), fed the region in order. State carries from window to
 *   window, so it is the continuous render, exact, for every plugin, on one
 *   thread.
 * - `streamChunkedRegion`: for the plugins whose state a run-in settles
 *   (`chunk`, chunkedApply.js): chunks rendered on several workers, each from
 *   a run-in of the audio before it, written in order. The plan is
 *   `planChunks`, the in-memory parallel apply's, with more and shorter
 *   chunks, so each seam is the one test/dsp/chunkedApply*.test.js measures.
 *
 * Both take the input the in-memory render takes: `preRoll` of the audio
 * before the region, the region, and `latency` after it, the head dropped
 * from the output.
 *
 * Worker construction is injected so the suite runs both in-process.
 */
import { createRenderedSink } from './renderedSource.js'
import { applyTimer } from './applyTiming.js'
import { readWindow, regionWindows, STREAM_WINDOW_FRAMES } from './regionStream.js'
import { planChunks, MIN_CHUNK_S, MAX_CHUNK_WORKERS } from './chunkedApply.js'

/** The shortest chunk length a streamed parallel apply plans with, seconds: its input and output are in memory while it renders. */
export const STREAM_CHUNK_S = 30
/** The chunk lengths it chooses from, longest first (`streamChunkPlan`). */
export const STREAM_CHUNK_LENGTHS_S = [120, 60, STREAM_CHUNK_S]

function waitFor(worker, types) {
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      const msg = e.data
      if (msg?.type === 'error') reject(new Error(msg.message ?? 'render failed'))
      else if (types.includes(msg?.type)) resolve(msg)
    }
    worker.onerror = err => reject(err instanceof Error ? err : new Error(err?.message ?? 'the render worker failed'))
  })
}

/**
 * @param {object} o
 * @param {{ processorName, kernelParams, processorOptions? }[]} o.stages  in signal order
 * @param {number} o.numSamples  the region's frames
 * @param {number} o.preRoll     frames of real audio before the region that are rendered and dropped
 * @param {number} o.latency     the chain's delay, frames
 * @param {() => Worker} o.createWorker  a render worker (workers/renderWorker.js)
 * @param {(fraction: number) => void} [o.onProgress]
 * @param {boolean} [o.perChannel]  a worker PER CHANNEL, each a mono instance
 *   of the chain fed that channel's windows. Only for a plugin whose channels
 *   share nothing (Dereverb: a filter per channel) — then it is the same
 *   render, on as many threads as there are channels.
 * @returns {Promise<object>} a rendered source of `numSamples` frames
 */
export async function streamWorkletRegion(segments, start, end, sampleRate, channels, {
  stages, numSamples, preRoll = 0, latency = 0, createWorker, onProgress = null, windowFrames = STREAM_WINDOW_FRAMES,
  perChannel = false,
}) {
  const head = preRoll + latency
  const total = head + numSamples
  const from = start - preRoll / sampleRate
  const to = end + latency / sampleRate
  const split = perChannel && channels > 1
  // Filled inside the try: a worker that cannot start must not leave the ones before it running.
  const pool = []
  const sink = createRenderedSink({ sampleRate, channels, expectedFrames: numSamples })
  try {
    for (let c = 0; c < (split ? channels : 1); c++) pool.push(createWorker())
    await Promise.all(pool.map((worker) => {
      const ready = waitFor(worker, ['ready'])
      worker.postMessage({ type: 'open', stages, sampleRate, channels: split ? 1 : channels })
      return ready
    }))
    for await (const { from: at, data } of regionWindows(segments, from, to, sampleRate, channels, { frames: total, windowFrames, why: 'streamed apply' })) {
      const replies = pool.map((worker, c) => {
        const part = split ? [data[c]] : data
        const reply = waitFor(worker, ['out'])
        worker.postMessage({ type: 'block', channelData: part }, part.map(d => d.buffer))
        return reply
      })
      const out = (await Promise.all(replies)).flatMap(r => r.channelData)
      // Output frame i answers input frame i − latency; the region's first is at `head`.
      const a = Math.max(head, at)
      const b = Math.min(total, at + out[0].length)
      if (b > a) await sink.write(out.map(d => d.subarray(a - at, b - at)))
      onProgress?.(Math.min(1, b / total))
    }
    return await sink.finish()
  } catch (err) {
    sink.abort()
    throw err
  } finally {
    for (const worker of pool) worker.terminate()
  }
}

/**
 * How many chunks, and how many workers, a streamed parallel apply uses.
 *
 * ⚠ THE CHUNKS ARE AS LONG AS MEMORY ALLOWS, because every chunk after the
 * first renders CHUNK_RUN_IN_S (6 s) of audio it throws away: at 30 s a chunk
 * that is a fifth more rendering on every long apply, at two minutes a
 * twentieth. A longer chunk is more memory in flight, so the length is the
 * longest of STREAM_CHUNK_LENGTHS_S that still lets every worker the cores
 * give run at once; on a small budget it falls back to the shortest. A region
 * too short to give every worker a chunk of that length is cut into one chunk
 * a worker instead (never under MIN_CHUNK_S).
 */
export function streamChunkPlan(numSamples, sampleRate, channels, { cores = 1, budgetBytes = Infinity } = {}) {
  const byCores = Math.max(1, Math.min(MAX_CHUNK_WORKERS, Math.floor(cores) - 1))
  // A chunk in flight is its input (with run-in) and its output; a finished
  // one waiting its turn is its output. A quarter of the budget for all of it.
  const byMemoryAt = chunkS => Math.floor((budgetBytes / 4) / (3 * chunkS * sampleRate * channels * 4))
  const chunkS = STREAM_CHUNK_LENGTHS_S.find(s => byMemoryAt(s) >= byCores) ?? STREAM_CHUNK_S
  const most = Math.max(1, Math.floor(numSamples / (MIN_CHUNK_S * sampleRate)))
  const workers = Math.max(1, Math.min(byCores, byMemoryAt(chunkS), most))
  const count = Math.max(1, Math.ceil(numSamples / (chunkS * sampleRate)), Math.min(workers, most))
  return { count, workers: Math.min(workers, count) }
}

/**
 * @param {object} o
 * @param {{ renderer, kernelParams, options? }[]} o.stages  chunkRender.js stages, the plugin first
 * @param {number} [o.grid]  the grid each chunk starts on (chunkedApply.js)
 * @param {number} o.workers how many render at once
 * @param {() => Worker} o.createWorker  a process worker (it answers `renderChunk`)
 */
export async function streamChunkedRegion(segments, start, end, sampleRate, channels, {
  stages, numSamples, preRoll = 0, latency = 0, grid, count, workers = 1, createWorker, onProgress = null,
}) {
  const from = start - preRoll / sampleRate
  const to = end + latency / sampleRate
  const plan = planChunks(numSamples, preRoll, latency, sampleRate, count, grid ? { grid } : {})
  const pool = Array.from({ length: Math.max(1, Math.min(workers, plan.length)) }, () => createWorker())
  const sink = createRenderedSink({ sampleRate, channels, expectedFrames: numSamples })
  const timer = applyTimer(`${stages[0]?.renderer ?? 'render'} render`, { seconds: numSamples / sampleRate, workers: pool.length, chunks: plan.length })
  let failed = null

  async function render(worker, c) {
    const data = await timer.read(readWindow(segments, from, to, sampleRate, channels, c.from, c.to - c.from, 'streamed apply'))
    const reply = new Promise((resolve, reject) => {
      worker.onmessage = (e) => {
        if (e.data?.type === 'done') resolve(e.data.channelData)
        else reject(new Error(e.data?.message ?? 'chunk render failed'))
      }
      worker.onerror = err => reject(err instanceof Error ? err : new Error(err?.message ?? 'the chunk worker failed'))
    })
    worker.postMessage(
      { __id: 0, type: 'renderChunk', channelData: data, sampleRate, params: { stages, latency, skip: c.skip, length: c.length } },
      data.map(d => d.buffer),
    )
    return timer.busy(reply)
  }

  try {
    // Chunk k renders on worker k mod pool; each worker takes its next chunk
    // only once the chunk a pool's length before it has been WRITTEN, so no
    // more than a pool of finished chunks ever waits its turn.
    const results = plan.map(() => {
      let resolve, reject
      const promise = new Promise((res, rej) => { resolve = res; reject = rej })
      promise.catch(() => {})
      return { promise, resolve, reject }
    })
    const written = plan.map(() => {
      let resolve
      const promise = new Promise((res) => { resolve = res })
      return { promise, resolve }
    })
    const lanes = pool.map(async (worker, w) => {
      for (let k = w; k < plan.length; k += pool.length) {
        if (k >= pool.length) await written[k - pool.length].promise
        if (failed) return
        try {
          results[k].resolve(await render(worker, plan[k]))
        } catch (err) {
          failed = err
          results[k].reject(err)
          return
        }
      }
    })
    for (let k = 0; k < plan.length; k++) {
      const part = await results[k].promise
      await timer.write(sink.write(part))
      written[k].resolve()
      onProgress?.((k + 1) / plan.length)
    }
    await Promise.all(lanes)
    if (failed) throw failed
    const rendered = await sink.finish()
    timer.done()
    return rendered
  } catch (err) {
    failed = failed ?? err
    sink.abort()
    throw failed
  } finally {
    for (const w of pool) w.terminate()
  }
}

/** Below this many frames a region is one chunk and a parallel plan buys nothing. */
export function worthChunking(numSamples, sampleRate) {
  return numSamples >= 2 * MIN_CHUNK_S * sampleRate
}
