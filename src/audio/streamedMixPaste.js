/**
 * Mix Paste on a region too long to hold (regionStream.js): the clip read a
 * window at a time at its own rate and channel count, converted to the
 * file's rate in blocks (`createResampler`, which gives `resample` of the
 * whole clip sample for sample), mixed to mono when it has more channels
 * than the file, and added to the same frames of the timeline. The samples
 * are `renderMixPaste`'s (test/ui/streamedMixPaste.test.js compares them).
 *
 * The conversion runs here, on the calling thread, a window at a time.
 *
 * TODO: if a long clip at another sample rate makes the page sluggish while
 * this runs, move the rate conversion to a worker. The streamed import does
 * it that way already (import/resampleHelper.js, workers/resampleWorker.js);
 * a clip at the file's own rate needs no conversion and is not affected.
 */
import { regionFrameCount } from './regionRender.js'
import { createRenderedSink } from './renderedSource.js'
import { readWindow, regionWindows, STREAM_WINDOW_FRAMES } from './regionStream.js'
import { createResampler } from './dsp/resample.js'
import { toMono } from './dsp/mono.js'

/**
 * @param {{ segments: object[], duration: number, channels: number, sampleRate?: number }} clip
 * @returns {Promise<object>} a rendered source; its `peak` is the loudest sample of the mix
 */
export async function streamMixPaste(segments, start, clip, levelDb, sampleRate, channels, { onProgress = null, windowFrames = STREAM_WINDOW_FRAMES } = {}) {
  const end = start + clip.duration
  const total = regionFrameCount(start, end, sampleRate)
  const clipRate = clip.sampleRate || sampleRate
  const clipChannels = Math.max(1, clip.channels)
  const gain = 10 ** (levelDb / 20)
  const resamplers = clipRate === sampleRate ? null : Array.from({ length: clipChannels }, () => createResampler(clipRate, sampleRate))
  const sink = createRenderedSink({ sampleRate, channels, expectedFrames: total })
  // How much of the region has been written.
  let at = 0

  /** The next block of the clip at the file's rate: added to the timeline's frames from `at`. */
  async function mixIn(block) {
    let add = block
    if (add.length > channels) add = [toMono(add, 'all')]
    const count = Math.min(add[0].length, total - at)
    if (count <= 0) return
    const base = await readWindow(segments, start, end, sampleRate, channels, at, count, 'streamed mix paste')
    base.forEach((out, ch) => {
      const a = add[Math.min(ch, add.length - 1)]
      for (let i = 0; i < count; i++) out[i] += a[i] * gain
    })
    await sink.write(base)
    at += count
    onProgress?.(Math.min(1, at / total))
  }

  try {
    for await (const { data } of regionWindows(clip.segments, 0, clip.duration, clipRate, clipChannels, { windowFrames, why: 'streamed mix paste' })) {
      await mixIn(resamplers ? data.map((d, c) => resamplers[c].process(d)) : data)
    }
    if (resamplers) await mixIn(resamplers.map(r => r.flush()))
    // A clip that came out shorter than the region: the rest is the timeline's own.
    while (at < total) {
      const count = Math.min(windowFrames, total - at)
      await sink.write(await readWindow(segments, start, end, sampleRate, channels, at, count, 'streamed mix paste'))
      at += count
    }
    return await sink.finish()
  } catch (err) {
    sink.abort()
    throw err
  }
}
