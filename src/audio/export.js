import { readRegion } from './regionAudio.js'
import { getTimelineDuration } from './operations.js'
import { toWavFileName, downloadBlob } from './download.js'
import { encodeWav } from './wavEncode.js'

/**
 * Render a timeline to a WAV ArrayBuffer.
 *
 * Kept separate from downloading so the same render feeds a single-file
 * download, a zip entry, or anything else that needs bytes.
 *
 * @returns {Promise<ArrayBuffer|null>} null when the timeline is empty
 */
export async function renderTimelineToWav(segments, sampleRate, channels) {
  const totalDuration = getTimelineDuration(segments)
  if (totalDuration === 0) return null

  const channelData = await readRegion(segments, 0, totalDuration, sampleRate, channels)
  return encodeWav(channelData, sampleRate, channels)
}

/**
 * Render the entire timeline and download it as WAV.
 */
export async function exportAsWav(segments, sampleRate, channels, fileName) {
  const wavBuffer = await renderTimelineToWav(segments, sampleRate, channels)
  if (!wavBuffer) return
  downloadBlob(new Blob([wavBuffer], { type: 'audio/wav' }), toWavFileName(fileName))
}

/**
 * Render a timeline for Save, in the chosen format, depth and rate.
 *
 * The timeline renders here at the document's rate (the AudioContext's); the
 * resample and the encode run in a worker (`encodeWorker.js`) — MP3 and FLAC
 * encodes of a long chapter take long enough to freeze the page otherwise.
 * `resample` is a windowed sinc, not the browser's linear interpolation, and
 * equal rates skip it, so a WAV at the document's rate is the same samples
 * Export writes.
 *
 * @param {{ format: string, bitDepth: string, sampleRate: number, bitrate: number }} settings
 * @param {{ onProgress?: (stage: 'resample'|'encode', fraction: number) => void }} [options]
 * @returns {Promise<{ bytes: Uint8Array, mime: string }|null>} null when the timeline is empty
 */
export async function renderTimelineForSave(segments, docRate, channels, settings, { onProgress } = {}) {
  const totalDuration = getTimelineDuration(segments)
  if (totalDuration === 0) return null

  const channelData = await readRegion(segments, 0, totalDuration, docRate, channels)
  return encodeInWorker(channelData, docRate, settings, { onProgress })
}

/**
 * Encode rendered samples in `encodeWorker.js` (resample, then the format).
 * The arrays are TRANSFERRED where they own their whole buffer, so the caller
 * must not use them afterwards; views onto a larger buffer are copied.
 *
 * @returns {Promise<{ bytes: Uint8Array, mime: string }>}
 */
export async function encodeInWorker(channelData, fromRate, settings, { onProgress } = {}) {
  const owned = channelData.map(ch => (ch.byteOffset === 0 && ch.byteLength === ch.buffer.byteLength ? ch : ch.slice()))

  const worker = new Worker(new URL('../workers/encodeWorker.js', import.meta.url), { type: 'module' })
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') onProgress?.(data.stage, data.fraction)
        else if (data.type === 'done') resolve({ bytes: data.bytes, mime: data.mime })
        else reject(Object.assign(new Error(data.message ?? 'encode failed'), { name: data.name ?? 'Error' }))
      }
      worker.onerror = e => reject(new Error(e.message || 'encode worker failed'))
      worker.postMessage({ channelData: owned, fromRate, settings }, owned.map(ch => ch.buffer))
    })
  } finally {
    worker.terminate()
  }
}
