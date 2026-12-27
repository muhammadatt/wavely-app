/**
 * A region read a window at a time and sent through one op on a worker
 * (audio/streamOps.js): what a measurement, or a render, does with a region
 * too long to hold in memory (docs/disk-backed-audio-stage-2.md, step 6).
 *
 * One window is in flight at a time: the next is read once the worker has
 * answered for the last, so neither side queues audio.
 *
 * Worker construction is injected so the suite runs it in-process.
 */
import { createRenderedSink } from './renderedSource.js'
import { regionFrameCount } from './regionRender.js'
import { regionWindows } from './regionStream.js'

/** What a superseded or cancelled pass rejects with (`err.cancelled`). */
export function cancelledError() {
  const err = new Error('superseded')
  err.cancelled = true
  return err
}

function waitFor(worker, type) {
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      const msg = e.data
      if (msg?.type === 'error') reject(new Error(msg.message ?? 'the measurement failed'))
      else if (msg?.type === type) resolve(msg)
    }
    worker.onerror = err => reject(err instanceof Error ? err : new Error(err?.message ?? 'the stream worker failed'))
  })
}

/**
 * @param {object} o
 * @param {string} o.op  a key of STREAM_OPS
 * @param {object} [o.params]
 * @param {() => Worker} o.createWorker  a stream op worker (workers/streamOpWorker.js)
 * @param {boolean} [o.write]  write the audio the op hands back as a rendered source
 * @param {{ cancelled: boolean, stop?: () => void }} [o.job]  set `cancelled` to stop;
 *   `stop` is filled in with what ends the worker at once
 * @returns {Promise<{ result: any, rendered: object | null }>}
 */
export async function runStreamOp(segments, start, end, sampleRate, channels, {
  op, params = {}, createWorker, write = false, job = { cancelled: false }, onProgress = null, windowFrames, why = 'streamed measurement',
}) {
  const total = regionFrameCount(start, end, sampleRate)
  const worker = createWorker()
  const sink = write ? createRenderedSink({ sampleRate, channels, expectedFrames: total }) : null
  let stopped = null
  // A cancel ends the wait as well as the worker: a terminated worker never answers.
  const stop = new Promise((_, reject) => { stopped = reject })
  stop.catch(() => {})
  job.stop = () => {
    job.cancelled = true
    worker.terminate()
    stopped(cancelledError())
  }
  const answer = type => Promise.race([waitFor(worker, type), stop])
  try {
    if (job.cancelled) throw cancelledError()
    const ready = answer('ready')
    worker.postMessage({ type: 'open', op, params, sampleRate, channels })
    await ready
    for await (const { from, data } of regionWindows(segments, start, end, sampleRate, channels, { frames: total, windowFrames, why })) {
      if (job.cancelled) throw cancelledError()
      const pushed = answer('pushed')
      worker.postMessage({ type: 'push', channelData: data }, data.map(d => d.buffer))
      const out = (await pushed).channelData
      if (sink && out?.[0]?.length) await sink.write(out)
      onProgress?.(Math.min(1, (from + data[0].length) / Math.max(1, total)))
    }
    if (job.cancelled) throw cancelledError()
    const done = answer('done')
    worker.postMessage({ type: 'finish' })
    const { result, channelData } = await done
    if (sink && channelData?.[0]?.length) await sink.write(channelData)
    return { result, rendered: sink ? await sink.finish() : null }
  } catch (err) {
    sink?.abort()
    throw err
  } finally {
    job.stop = null
    worker.terminate()
  }
}
