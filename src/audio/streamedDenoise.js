/**
 * Noise Reduction's commit for a selection too long to hold in memory
 * (docs/disk-backed-audio-stage-2.md, step 7): the server's WAV stays a Blob
 * and is read a window at a time beside the same window of the selection, the
 * dry/wet blend written straight to disk as a rendered source.
 *
 * The in-memory path is `denoisedFromBlob` + `blendDryWet`; this gives the
 * same samples (test/ui/streamedSave.test.js).
 */
import { wavLayout, wavFrames } from './wavDecode.js'
import { blendDryWet } from './noiseReductionParams.js'
import { streamMap } from './regionStream.js'

const HEAD_BYTES = 1 << 16

/**
 * @param {Blob} blob   the server's result
 * @param {number} mix  0–1
 * @returns {Promise<object>} a rendered source (renderedSource.js)
 */
export async function blendDenoisedStream(segments, start, end, sampleRate, channels, blob, mix, { onProgress, windowFrames } = {}) {
  const layout = wavLayout(await blob.slice(0, HEAD_BYTES).arrayBuffer(), blob.size)
  if (layout.sampleRate !== sampleRate) {
    throw new Error(`Noise reduction came back at ${layout.sampleRate} Hz, expected ${sampleRate} Hz`)
  }
  return streamMap(segments, start, end, sampleRate, channels, {
    onProgress,
    windowFrames,
    map: async (dry, from) => {
      // The result fitted to what was sent: cut where it is longer, silence where it is shorter.
      const count = Math.max(0, Math.min(dry[0].length, layout.frames - from))
      const at = layout.dataOffset + from * layout.stride
      const bytes = count ? await blob.slice(at, at + count * layout.stride).arrayBuffer() : new ArrayBuffer(0)
      return blendDryWet(dry, wavFrames(bytes, layout, 0, count), mix)
    },
  })
}
