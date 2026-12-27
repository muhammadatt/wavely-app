/**
 * API client for synchronous spot-effect operations.
 *
 * Spot effects run on a short user selection, bypass the preset chain on the
 * server, and return the processed WAV directly. No job polling — the request
 * resolves with the processed audio.
 *
 * Currently unused by the client: vocal saturation was the only caller and now
 * runs in an AudioWorklet (src/audio/vocalSatProcessor.js), which removed the
 * upload round-trip. Kept for synchronous spot operations. Noise reduction
 * does NOT use it: its route is job-based (`async` in server/routes/spot.js),
 * and its client is src/api/noiseReduction.js.
 * The server's /api/spot/vocal_saturation route also remains, and the preset
 * chain's own Python vocalSaturation stage is untouched.
 */

import { floatChannelsToWavBlob } from '../audio/processing.js'
import { readRegion } from '../audio/regionAudio.js'
import { encodeRegionStreamed, disposeFile, UPLOAD_WAV } from '../audio/export.js'
import { uploadAudio, postWithUpload } from './uploadAudio.js'

/**
 * Run a spot effect on a region of the timeline.
 *
 * @param {object} options
 * @param {string} options.operation   - Server operation id (e.g. 'vocal_saturation')
 * @param {Array}  options.segments    - Timeline segments
 * @param {number} options.start       - Region start (seconds)
 * @param {number} options.end         - Region end (seconds)
 * @param {number} options.sampleRate  - Sample rate
 * @param {number} options.channels    - Channel count
 * @param {object} [options.params]    - Operation-specific parameters
 * @returns {Promise<Blob>}            - Processed WAV blob
 */
export async function runSpotEffect({
  operation, segments, start, end, sampleRate, channels, params = {},
}) {
  // A selection too long to hold is written to disk as the WAV to send. The
  // result comes back as a Blob either way, never decoded here: a caller
  // blends or opens it a window at a time (audio/streamedDenoise.js,
  // composables/serverResult.js).
  const sent = await encodeRegionStreamed(segments, start, end, sampleRate, channels, UPLOAD_WAV(sampleRate), { why: 'spot effect' })
  let uploadId
  try {
    const wavBlob = sent ? sent.blob
      : floatChannelsToWavBlob(await readRegion(segments, start, end, sampleRate, channels), sampleRate, channels)
    uploadId = await uploadAudio(wavBlob, { filename: 'selection.wav' })
  } finally {
    disposeFile(sent)
  }
  const res = await postWithUpload(`/api/spot/${operation}`, {
    uploadId, params: JSON.stringify(params),
  }, 'Spot effect failed')
  return await res.blob()
}

