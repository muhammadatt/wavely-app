/**
 * API client for server-side analysis passes.
 *
 * The counterpart to spotEffects.js: uploads a rendered region and gets
 * measurements back rather than audio. Used by realtime effects whose
 * parameters cannot be derived in the browser — sibilance detection needs
 * Silero-grade voicing labels and an F0 contour, neither of which has a browser
 * implementation here.
 *
 * Analysis is one-shot by design. The expensive half runs once and freezes; the
 * knobs the user actually turns are recomputed locally from what comes back.
 */

import {
  floatChannelsToWavBlob,
  renderVadWavBlob,
} from '../audio/processing.js'
import { readRegion } from '../audio/regionAudio.js'
import { encodeRegionStreamed, disposeFile, UPLOAD_WAV, UPLOAD_VAD_WAV } from '../audio/export.js'
import { uploadAudio, postWithUpload } from './uploadAudio.js'

/**
 * Rescale event sample offsets from the analysis rate to the project's.
 *
 * The pipeline decodes everything to 44.1 kHz, so a 48 kHz project gets offsets
 * that are about 9% short — and silently worse the further into the selection
 * you go, which is exactly the kind of bug that reads as "the de-esser is a bit
 * late" rather than as a unit mismatch. Doing it here rather than in each caller
 * means there is one place to get it right.
 */
function rescaleEvents(events, fromRate, toRate) {
  if (!Number.isFinite(fromRate) || fromRate <= 0 || fromRate === toRate) return events
  const k = toRate / fromRate
  return events.map(ev => ({
    ...ev,
    startSample: Math.round(ev.startSample * k),
    endSample: Math.round(ev.endSample * k),
  }))
}

/**
 * Upload a region: from a file on disk when it is too long to hold
 * (`streamed` resolves one, else null), from memory otherwise. The disk file
 * is removed once it has gone up, or failed to.
 */
async function uploadRegion(streamed, inMemory) {
  const sent = await streamed()
  try {
    return await uploadAudio(sent ? sent.blob : await inMemory(), { filename: 'selection.wav' })
  } finally {
    disposeFile(sent)
  }
}

/**
 * Run sibilance detection over a region of the timeline.
 *
 * @param {object} options
 * @param {Array}  options.segments    - Timeline segments
 * @param {number} options.start       - Region start (seconds)
 * @param {number} options.end         - Region end (seconds)
 * @param {number} options.sampleRate  - Project sample rate
 * @param {number} options.channels    - Channel count
 * @param {object} [options.params]    - Detection + initial decision parameters
 * @returns {Promise<object>} the server result, with `measuredEvents` already
 *   rescaled to the project's sample rate and offsets relative to `start`.
 */
export async function analyzeSibilance({
  segments, start, end, sampleRate, channels, params = {},
}) {
  const uploadId = await uploadRegion(
    () => encodeRegionStreamed(segments, start, end, sampleRate, channels, UPLOAD_WAV(sampleRate), { why: 'analysis' }),
    async () => floatChannelsToWavBlob(await readRegion(segments, start, end, sampleRate, channels), sampleRate, channels),
  )
  const res = await postWithUpload('/api/analyze/sibilance', {
    uploadId, params: JSON.stringify(params),
  }, 'Analysis failed')

  const result = await res.json()
  return {
    ...result,
    analysisSampleRate: result.sampleRate,
    sampleRate,
    measuredEvents: rescaleEvents(result.measuredEvents ?? [], result.sampleRate, sampleRate),
  }
}

/**
 * Run voice-activity detection over a region of the timeline.
 *
 * The auto-leveler's one server dependency. Everything else it does — clip
 * segmentation, per-clip loudness, the gain solve, the crossfades — runs in the
 * browser against the mask this returns, so this is called once per analysis
 * and never again while the controls move.
 *
 * NO SAMPLE-RATE RESCALING, unlike analyzeSibilance above. The route answers in
 * frame indices and tells us the frame duration, so a 48 kHz project multiplies
 * by its own rate and lands on its own grid. That removes the whole class of
 * bug the rescaleEvents helper exists to patch rather than patching it again.
 *
 * @param {object} options
 * @param {Array}  options.segments   - Timeline segments
 * @param {number} options.start      - Region start (seconds)
 * @param {number} options.end        - Region end (seconds)
 * @param {number} options.sampleRate - Project sample rate
 * @param {number} options.channels   - Channel count
 * @returns {Promise<{ voicedRuns: Array<[number,number]>, numFrames: number,
 *                     frameDurationS: number, noiseFloorDbfs: number|null }>}
 */
export async function analyzeVoiceActivity({ segments, start, end, sampleRate, channels }) {
  // Mono 16 kHz 16-bit, not the full-rate float the sibilance route uploads:
  // this plugin's selections are chapters, and the detector reads nothing else.
  // See renderVadWavBlob for what that costs and what it does not. A chapter
  // too long to hold is mixed, resampled and written to disk a window at a
  // time in the same format (our resampler in place of the browser's).
  const uploadId = await uploadRegion(
    () => encodeRegionStreamed(segments, start, end, sampleRate, channels, UPLOAD_VAD_WAV, { why: 'voice detection', mono: true }),
    async () => renderVadWavBlob(await readRegion(segments, start, end, sampleRate, channels), sampleRate),
  )
  const res = await postWithUpload('/api/analyze/vad', {
    uploadId, params: JSON.stringify({}),
  }, 'Analysis failed')
  return res.json()
}
