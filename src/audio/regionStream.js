/**
 * Working on a region too long to hold in memory, a window at a time
 * (docs/disk-backed-audio-stage-2.md, 4.5; step 6).
 *
 * A region read (`readRegion`) is fine while the region fits. Past a cap the
 * work STREAMS instead: it reads a window of the timeline, works on it, and
 * writes the result into a new source a chunk at a time (renderedSource.js),
 * so neither the input nor the output is ever in memory whole.
 *
 *   if (await regionStreams(frames, channels)) …        // which way to go
 *   for await (const { from, data } of regionWindows(…)) …
 *   const rendered = await streamMap(…, { map })         // window in, window out
 *
 * ⚠ A WINDOW IS FRAMES OF THE WHOLE READ, never a region of its own: its
 * samples are the ones `readRegion` of the whole region holds at those
 * indices (`renderRegionFrames`), so a streamed result can be compared with
 * the in-memory one sample for sample.
 *
 * The editor installs the policy (`setRegionStreamPolicy`): streaming needs a
 * working disk, and the cap is a share of the device's budget. With none
 * installed nothing streams, which is what the tests of the in-memory paths
 * and a browser without storage get.
 */
import { readRegionFrames } from './regionAudio.js'
import { regionFrameCount } from './regionRender.js'
import { createRenderedSink } from './renderedSource.js'

/** Frames per window: 5.5 s at 48 kHz, 1 MB a channel, and a multiple of the 128-sample render block. */
export const STREAM_WINDOW_FRAMES = 1 << 18

let policy = { shouldStream: async () => false, budgetBytes: () => Infinity, afterRead: () => {} }

/**
 * @param {object} next
 * @param {(bytes: number) => Promise<boolean>} next.shouldStream
 * @param {() => number} [next.budgetBytes]
 * @param {() => object|null} [next.openOutput]  a new output file on disk
 * @param {() => void} [next.afterRead]  a window was read and let go: the
 *   editor lets its residency pass run, so the chunks a long read loads leave
 *   memory again as it moves on
 */
export function setRegionStreamPolicy(next) {
  const prev = policy
  policy = { budgetBytes: () => Infinity, afterRead: () => {}, ...next }
  return prev
}

/** Whether work on a region of this size streams rather than holding it. */
export async function regionStreams(frames, channels) {
  if (!(frames > 0)) return false
  try {
    return !!(await policy.shouldStream(frames * Math.max(1, channels) * 4))
  } catch {
    return false
  }
}

/**
 * A new file on this tab's disk, for a streamed Save, export or upload
 * (streamedSave.js): `{ write(bytes, at), finish() → File, abort(), remove() }`,
 * or null when the policy has no disk to offer.
 */
export function openStreamOutput() {
  return policy.openOutput?.() ?? null
}

/** The device's memory budget, as the policy states it (Infinity when none is installed). */
export function streamBudgetBytes() {
  return policy.budgetBytes()
}

/** One window of the region (`readRegionFrames`), for a streamed pass. */
export async function readWindow(segments, start, end, sampleRate, channels, from, count, why = 'streamed read') {
  const data = await readRegionFrames(segments, start, end, sampleRate, channels, from, count, { why })
  policy.afterRead()
  return data
}

/**
 * The region's frames, a window at a time, in order. `frames` defaults to the
 * whole read; `from` / `frames` take a part of it; frames past the region's
 * end are zeros (a render's latency tail).
 */
export async function* regionWindows(segments, start, end, sampleRate, channels, {
  from = 0, frames = regionFrameCount(start, end, sampleRate) - from, windowFrames = STREAM_WINDOW_FRAMES, why = 'streamed read',
} = {}) {
  const to = from + frames
  for (let at = from; at < to; at += windowFrames) {
    const count = Math.min(windowFrames, to - at)
    const data = await readWindow(segments, start, end, sampleRate, channels, at, count, why)
    yield { from: at, data }
  }
}

/**
 * Read the region a window at a time and hand each to `fn(data, from)`
 * (awaited). For a measurement that accumulates.
 */
export async function scanRegion(segments, start, end, sampleRate, channels, fn, options) {
  for await (const { from, data } of regionWindows(segments, start, end, sampleRate, channels, options)) {
    await fn(data, from)
  }
}

/**
 * The region through `map(data, from)` — one window's channels in, the same
 * number of frames out (in place is fine), possibly on another channel count
 * — written as a rendered source. `frames` limits how much of the read is
 * taken (a render that drops a spare last sample).
 */
export async function streamMap(segments, start, end, sampleRate, channels, {
  map, outChannels = channels, frames, onProgress = null, windowFrames,
}) {
  const total = frames ?? regionFrameCount(start, end, sampleRate)
  const sink = createRenderedSink({ sampleRate, channels: outChannels, expectedFrames: total })
  try {
    for await (const { from, data } of regionWindows(segments, start, end, sampleRate, channels, { frames: total, windowFrames })) {
      await sink.write(await map(data, from))
      onProgress?.(Math.min(1, (from + data[0].length) / total))
    }
    return await sink.finish()
  } catch (err) {
    sink.abort()
    throw err
  }
}
