/**
 * The simple region renders in their streamed form (regionStream.js): what
 * Volume, Peak Normalize, Fade, Invert, Reverse, Convert to mono and the
 * Channel Mixer write when the region is too long to hold. Each gives the
 * samples its in-memory render gives (test/ui/streamedOps.test.js compares
 * them), and resolves a rendered source (renderedSource.js).
 */
import { regionFrameCount } from './regionRender.js'
import { createRenderedSink } from './renderedSource.js'
import { readWindow, scanRegion, streamMap, STREAM_WINDOW_FRAMES } from './regionStream.js'
import { fadeGain, playedSampleCount, FADE_TYPES } from './dsp/fade.js'
import { toMono } from './dsp/mono.js'
import { mixChannels } from './dsp/channelMix.js'

/** The largest sample magnitude in the whole read of the region. */
export async function streamedPeak(segments, start, end, sampleRate, channels) {
  let peak = 0
  await scanRegion(segments, start, end, sampleRate, channels, (data) => {
    for (const d of data) {
      for (let i = 0; i < d.length; i++) {
        const a = Math.abs(d[i])
        if (a > peak) peak = a
      }
    }
  })
  return peak
}

/** A linear gain, clamped to full scale as the worker's `adjustVolume` clamps it; `clamp: false` is a plain multiply. */
export function streamGain(segments, start, end, sampleRate, channels, gain, { clamp = true, ...options } = {}) {
  return streamMap(segments, start, end, sampleRate, channels, {
    ...options,
    map: (data) => {
      for (const d of data) {
        if (clamp) for (let i = 0; i < d.length; i++) d[i] = Math.max(-1, Math.min(1, d[i] * gain))
        else for (let i = 0; i < d.length; i++) d[i] *= gain
      }
      return data
    },
  })
}

/** Volume: `gainDb` on every sample. */
export function streamVolume(segments, start, end, sampleRate, channels, gainDb, options) {
  return streamGain(segments, start, end, sampleRate, channels, Math.pow(10, gainDb / 20), options)
}

/** Peak Normalize: the region's own peak, read first, moved to `targetPeakDb`. A silent region is copied. */
export async function streamPeakNormalize(segments, start, end, sampleRate, channels, targetPeakDb, options) {
  const peak = await streamedPeak(segments, start, end, sampleRate, channels)
  if (peak === 0) return streamMap(segments, start, end, sampleRate, channels, { ...options, map: data => data })
  return streamGain(segments, start, end, sampleRate, channels, Math.pow(10, targetPeakDb / 20) / peak, options)
}

/** Fade in / out over the samples that play (dsp/fade.js `fadeRegionChannels`). */
export function streamFade(segments, start, end, sampleRate, channels, { type, curve }, options) {
  if (!FADE_TYPES.includes(type)) throw new Error(`Unknown fade direction: ${type}`)
  const m = Math.min(playedSampleCount(end - start, sampleRate), regionFrameCount(start, end, sampleRate))
  if (m < 1) throw new Error('The selection is too short to fade')
  return streamMap(segments, start, end, sampleRate, channels, {
    ...options,
    map: (data, from) => {
      const n = data[0].length
      for (let k = 0; k < n; k++) {
        const i = from + k
        if (i >= m) {
          if (type === 'out') for (const d of data) d[k] = 0
          continue
        }
        const g = fadeGain(curve, type === 'in' ? i / m : (m - 1 - i) / m)
        for (const d of data) d[k] *= g
      }
      return data
    },
  })
}

/** Polarity flipped. */
export function streamInvert(segments, start, end, sampleRate, channels, options) {
  return streamMap(segments, start, end, sampleRate, channels, {
    ...options,
    map: (data) => {
      for (const d of data) for (let i = 0; i < d.length; i++) d[i] = -d[i]
      return data
    },
  })
}

/** One channel out of the region's (dsp/mono.js). */
export function streamMono(segments, start, end, sampleRate, channels, source, options) {
  return streamMap(segments, start, end, sampleRate, channels, {
    ...options, outChannels: 1, map: data => [toMono(data, source)],
  })
}

/** A stereo region through the Channel Mixer. Resolves `{ buffer, peak }`. */
export async function streamChannelMix(segments, start, end, sampleRate, shares, options) {
  const buffer = await streamMap(segments, start, end, sampleRate, 2, {
    ...options, map: (data) => { mixChannels(data, shares); return data },
  })
  return { buffer, peak: buffer.peak }
}

/** The region played backwards: its windows read from the end. Only the samples that play. */
export async function streamReverse(segments, start, end, sampleRate, channels, { onProgress = null, windowFrames = STREAM_WINDOW_FRAMES } = {}) {
  const played = Math.max(1, playedSampleCount(end - start, sampleRate))
  const sink = createRenderedSink({ sampleRate, channels, expectedFrames: played })
  try {
    for (let to = played; to > 0; to -= windowFrames) {
      const from = Math.max(0, to - windowFrames)
      const data = await readWindow(segments, start, end, sampleRate, channels, from, to - from, 'streamed reverse')
      await sink.write(data.map(d => d.reverse()))
      onProgress?.(1 - from / played)
    }
    return await sink.finish()
  } catch (err) {
    sink.abort()
    throw err
  }
}
