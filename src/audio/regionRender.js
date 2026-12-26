/**
 * The timeline's samples as flat arrays: the read behind every apply,
 * measurement, save and export. Pure (no worker, no browser), so the suite
 * runs it over sources stored in chunks of any size
 * (test/ui/chunkedReads.test.js).
 */
import { getSegmentDuration } from './operations.js'
import { copySamples as copySourceSamples, isSilence } from './sources.js'

/**
 * Render a region of the timeline to a flat PCM buffer.
 * Used before applying processing effects.
 */
export function renderRegionToBuffer(segments, start, end, sampleRate, channels) {
  const durationSamples = Math.ceil((end - start) * sampleRate)
  const channelData = []
  for (let ch = 0; ch < channels; ch++) {
    channelData.push(new Float32Array(durationSamples))
  }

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

    for (let ch = 0; ch < channels; ch++) {
      // Clipped to the output here; the copy clamps to the source and is a
      // bulk TypedArray.set() per chunk (a memcpy, not a per-sample loop).
      const actualSamples = Math.min(copySamples, durationSamples - destSampleStart)
      if (actualSamples > 0) {
        copySourceSamples(seg.sourceBufferId, ch, sourceSampleStart, actualSamples, channelData[ch], destSampleStart)
      }
    }
  }

  return channelData
}

