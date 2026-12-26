/**
 * A clipboard clip made fit for a mono file: every piece with more than one
 * channel is mixed to one, in a new buffer holding only the part it plays.
 *
 * Done at the PASTE, not where audio is read. A stereo buffer in a mono file
 * plays both sides but renders (save, effects) only the left, so half of what
 * the user heard would be missing from the file.
 */
import { v4 as uuidv4 } from 'uuid'
import { toMono } from './dsp/mono.js'
import { segmentBuffer } from './sources.js'

export const PEAK_SAMPLES = 256

/** Peak-cache lane in peakWorker.js's layout: [min0, max0, min1, max1, …]. */
export function peaksOf(data) {
  const n = Math.ceil(data.length / PEAK_SAMPLES)
  const out = new Float32Array(n * 2)
  for (let i = 0; i < n; i++) {
    let min = 1
    let max = -1
    const end = Math.min((i + 1) * PEAK_SAMPLES, data.length)
    for (let j = i * PEAK_SAMPLES; j < end; j++) {
      if (data[j] < min) min = data[j]
      if (data[j] > max) max = data[j]
    }
    out[i * 2] = min
    out[i * 2 + 1] = max
  }
  return out
}

/**
 * @param {object[]} segments  the clip; left untouched
 * @param {(length: number, sampleRate: number) => AudioBuffer} makeBuffer  an empty mono buffer
 * @returns {{ segments: object[], peaks: Map<string, object>, buffers: Map<string, AudioBuffer> }}
 *   `buffers`: the new buffers by id, for the caller to store BEFORE the segments are read;
 *   `peaks`: a peak cache per new buffer id
 */
export function clipToMono(segments, makeBuffer) {
  const peaks = new Map()
  const buffers = new Map()
  const out = segments.map((seg) => {
    const src = segmentBuffer(seg)
    if (!src || !(src.numberOfChannels > 1)) return seg
    const from = Math.max(0, Math.floor(seg.sourceStart * src.sampleRate))
    const to = Math.min(src.length, Math.ceil(seg.sourceEnd * src.sampleRate))
    if (!(to > from)) return seg
    const parts = Array.from({ length: src.numberOfChannels }, (_, c) => {
      const data = src.getChannelData(c)
      // toMono mixes into the first array, so only that one is a copy.
      return c === 0 ? data.slice(from, to) : data.subarray(from, to)
    })
    const mono = toMono(parts, 'all')
    const buffer = makeBuffer(mono.length, src.sampleRate)
    buffer.copyToChannel(mono, 0)
    const id = uuidv4()
    buffers.set(id, buffer)
    peaks.set(id, { samplesPerPx: PEAK_SAMPLES, channels: [peaksOf(mono)] })
    const shift = from / src.sampleRate
    return {
      ...seg,
      sourceBufferId: id,
      // ⚠ NEVER BELOW ZERO: rounding can leave -3e-18, which a source node
      // refuses to start at and a render floors to sample -1, copying nothing.
      sourceStart: Math.max(0, seg.sourceStart - shift),
      sourceEnd: seg.sourceEnd - shift,
    }
  })
  return { segments: out, peaks, buffers }
}
