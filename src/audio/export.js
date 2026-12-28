import { readRegion } from './regionAudio.js'
import { getTimelineDuration } from './operations.js'
import { toWavFileName, downloadBlob } from './download.js'
import { encodeWav } from './wavEncode.js'
import { regionFrameCount } from './regionRender.js'
import { regionStreams, openStreamOutput } from './regionStream.js'
import { encodeRegionToFile } from './streamedSave.js'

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
 * Render a timeline and encode it as the Save dialog asked. Resolves null for
 * an empty timeline, else the file as ONE OF TWO THINGS:
 *
 *   { bytes, mime }                  the file in memory (a timeline that fits)
 *   { blob, mime, size, dispose }    the file ON DISK, when the timeline is too
 *                                    long to hold (streamedSave.js): `blob` is
 *                                    read from disk as it is written out, and
 *                                    `dispose()` removes it once delivered
 *
 * Take either through `fileBlob` / `fileSize` / `disposeFile`.
 *
 * With `output` (a function returning fileSave.js's `handleOutput`), a timeline
 * too long to hold is encoded STRAIGHT INTO THAT FILE and resolves
 * `{ written: true, mime, size }`: there is nothing left to write. A timeline
 * that fits ignores it and resolves `{ bytes, mime }` as ever.
 */
export async function renderTimelineForSave(segments, docRate, channels, settings, { onProgress, output } = {}) {
  const totalDuration = getTimelineDuration(segments)
  if (totalDuration === 0) return null

  const streamed = await encodeRegionStreamed(segments, 0, totalDuration, docRate, channels, settings, { onProgress, output })
  if (streamed) return streamed
  const channelData = await readRegion(segments, 0, totalDuration, docRate, channels)
  return encodeInWorker(channelData, docRate, settings, { onProgress })
}

const newEncodeWorker = () => new Worker(new URL('../workers/encodeWorker.js', import.meta.url), { type: 'module' })

/**
 * The region encoded straight to a file on disk, when it is too long to hold
 * and there is a disk for it; null otherwise (the caller renders it in
 * memory). Save, Export and the server uploads all come through here.
 */
export async function encodeRegionStreamed(segments, start, end, sampleRate, channels, settings, { onProgress, signal, why, mono, output } = {}) {
  if (!(await regionStreams(regionFrameCount(start, end, sampleRate), channels))) return null
  // The caller's own destination (a Save to a file handle): no copy on our disk.
  if (output) {
    return encodeRegionToFile(segments, start, end, sampleRate, channels, {
      settings, onProgress, signal, why, mono, createWorker: newEncodeWorker, openOutput: output,
    })
  }
  // Asked for per file, so a disk that failed since the last one is noticed.
  let probe = openStreamOutput()
  if (!probe) return null
  return encodeRegionToFile(segments, start, end, sampleRate, channels, {
    settings, onProgress, signal, why, mono,
    createWorker: newEncodeWorker,
    openOutput: () => { const out = probe; probe = null; return out ?? openStreamOutput() },
  })
}

/** What a streamed upload to the server is encoded as: float WAV at the file's own rate, nothing lost. */
export const UPLOAD_WAV = sampleRate => ({ format: 'wav', bitDepth: '32f', sampleRate, bitrate: 0 })

/**
 * What a streamed voice-detection upload is encoded as (with `mono`): the
 * detector's own 16 kHz, 16-bit — renderVadWavBlob's format (processing.js).
 */
export const UPLOAD_VAD_WAV = { format: 'wav', bitDepth: '16', sampleRate: 16000, bitrate: 0 }

/** The file a render resolved, as a Blob (see renderTimelineForSave). */
export function fileBlob(file) {
  return file.blob ?? new Blob([file.bytes], { type: file.mime })
}

/** Its length in bytes. */
export function fileSize(file) {
  return file.blob ? file.size : file.bytes.byteLength
}

// A download reads its Blob after `downloadBlob` returns, for as long as the
// browser takes, and a page is never told when it is done. So a downloaded
// file's disk copy is kept for DOWNLOAD_KEEP_MS and removed at the first
// download from disk after that (or when the tab closes, which clears this
// tab's disk). ⚠ Never at the NEXT download: the browser may still be
// reading the one before it.
export const DOWNLOAD_KEEP_MS = 10 * 60 * 1000
let downloading = []

/**
 * Download rendered files' Blob (one file, or a zip of several), keeping any
 * copies on disk for as long as the download may be reading them.
 */
export function downloadRendered(blob, fileName, files) {
  const kept = files.filter(f => f?.dispose)
  if (kept.length) {
    const now = Date.now()
    downloading = downloading.filter((old) => {
      if (now - old.at < DOWNLOAD_KEEP_MS) return true
      for (const file of old.files) disposeFile(file)
      return false
    })
    downloading.push({ files: kept, at: now })
  }
  downloadBlob(blob, fileName)
}

/** Remove its copy on disk, if it has one. Never rejects. */
export function disposeFile(file) {
  return Promise.resolve(file?.dispose?.()).catch(() => {})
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

  const worker = newEncodeWorker()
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
