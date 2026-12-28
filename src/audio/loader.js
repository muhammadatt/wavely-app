/**
 * Audio file loader — decodes audio files to AudioBuffer.
 *
 * The browser's `decodeAudioData` reads every format we accept but AIFF, which
 * only Safari decodes. An AIFF is decoded by our own PCM decoder instead
 * (audio/import/pcmStream.js, in the import worker) in every browser, so the
 * same file gives the same samples everywhere and decodes the same way twice
 * (a lost buffer is decoded again from its file). An AIFF-C in a compression
 * that decoder does not read (µ-law, ADPCM) is left to the browser.
 *
 * @param {File} file
 * @param {BaseAudioContext} audioContext
 * @param {object} [env]  tests: { createWorker, createBuffer }
 */
import { decodeWhole } from './import/importFile.js'

export async function decodeAudioFile(file, audioContext, env = {}) {
  if (await isAiffFile(file)) {
    const decoded = await decodeWhole(file, { ...env, kind: 'pcm', targetRate: audioContext.sampleRate })
    if (decoded.ok) return decoded.buffer
    if (decoded.reason !== 'unsupported') throw new Error(decoded.message)
  }
  const arrayBuffer = await file.arrayBuffer()
  const audioBuffer = await audioContext.decodeAudioData(arrayBuffer)
  return audioBuffer
}

/** Whether the file's first bytes say AIFF or AIFF-C (the name is not trusted). */
export async function isAiffFile(file) {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  if (head.length < 12) return false
  const tag = String.fromCharCode(...head.subarray(0, 4))
  const kind = String.fromCharCode(...head.subarray(8, 12))
  return tag === 'FORM' && (kind === 'AIFF' || kind === 'AIFC')
}

/**
 * Supported file extensions.
 */
export const SUPPORTED_FORMATS = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aiff', 'aif']

/** The formats as shown to the user: one name per format, not per extension. */
export const FORMAT_NAMES = ['MP3', 'WAV', 'OGG', 'M4A', 'FLAC', 'AIFF']

/**
 * Check if a file is a supported audio format.
 */
export function isSupportedFormat(file) {
  const ext = file.name.split('.').pop().toLowerCase()
  return SUPPORTED_FORMATS.includes(ext)
}
