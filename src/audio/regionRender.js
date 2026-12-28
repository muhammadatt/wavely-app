/**
 * The timeline's samples as flat arrays: the read behind every apply,
 * measurement, save and export. Pure (no worker, no browser), so the suite
 * runs it over sources stored in chunks of any size
 * (test/ui/chunkedReads.test.js).
 */
import { getSegmentDuration } from './operations.js'
import { copySamples as copySourceSamples, isSilence } from './sources.js'

/** How many frames a read of timeline [start, end) holds. */
export function regionFrameCount(start, end, sampleRate) {
  return Math.ceil((end - start) * sampleRate)
}

/**
 * Render a region of the timeline to a flat PCM buffer.
 * Used before applying processing effects.
 */
export function renderRegionToBuffer(segments, start, end, sampleRate, channels) {
  return renderRegionFrames(segments, start, end, sampleRate, channels, 0, regionFrameCount(start, end, sampleRate))
}

/**
 * Frames [from, from + count) of what `renderRegionToBuffer(segments, start,
 * end, …)` returns, without reading the rest: the window a streamed render or
 * measurement works on. Every piece lands on the sample the whole read puts
 * it on, because its place is worked out from the region's own start, never
 * the window's; frames past the region's end are zeros.
 */
export function renderRegionFrames(segments, start, end, sampleRate, channels, from, count) {
  const durationSamples = regionFrameCount(start, end, sampleRate)
  const channelData = []
  for (let ch = 0; ch < channels; ch++) {
    channelData.push(new Float32Array(Math.max(0, count)))
  }
  const to = Math.min(from + count, durationSamples)

  for (const seg of segments) {
    const dur = getSegmentDuration(seg)
    const segEnd = seg.outputStart + dur

    // Skip segments outside range
    if (segEnd <= start || seg.outputStart >= end) continue

    if (isSilence(seg)) continue // silence

    // Calculate overlap
    const overlapStart = Math.max(start, seg.outputStart)
    const overlapEnd = Math.min(end, segEnd)

    const sourceOffset = seg.sourceStart + (overlapStart - seg.outputStart)
    const destOffset = overlapStart - start

    // A piece runs from its own first sample to the NEXT piece's, both floored
    // on the region's grid. Flooring its length by itself lost a sample
    // whenever the fractions added up, and that hole, one zero between two
    // pieces, is a click. The epsilon keeps a time that means sample n, and is
    // stored as n − 1e-12, on n.
    const sourceSampleStart = Math.floor(sourceOffset * sampleRate + 1e-6)
    const destSampleStart = Math.floor(destOffset * sampleRate + 1e-6)
    const copySamples = Math.floor((overlapEnd - start) * sampleRate + 1e-6) - destSampleStart
    // Clipped to the output, then to the window asked for.
    const a = Math.max(destSampleStart, from)
    const b = Math.min(destSampleStart + copySamples, to)
    if (b <= a) continue

    for (let ch = 0; ch < channels; ch++) {
      // The copy clamps to the source and is a bulk TypedArray.set() per
      // chunk (a memcpy, not a per-sample loop).
      copySourceSamples(seg.sourceBufferId, ch, sourceSampleStart + (a - destSampleStart), b - a, channelData[ch], a - from)
    }
  }

  return channelData
}
