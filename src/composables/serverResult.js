/**
 * Decoding audio a server job sent back (a mastering result, a denoised
 * selection with no file left to blend into).
 *
 * A short result is decoded in memory, as it always was. One too long to hold
 * (the policy every streamed apply uses, audio/regionStream.js) is decoded
 * straight into the source store a chunk at a time by the streaming import
 * (audio/import/), and stands as a RENDERED SOURCE (audio/renderedSource.js):
 * `replaceRegion` and `createDocument` take it by id, and it has no samples
 * to index.
 *
 * ⚠ A rendered source is PENDING until it is committed: commit it in the same
 * turn it resolves, or `discardRendered` it.
 */
import { useEditorState } from './useEditorState.js'
import { regionStreams } from '../audio/regionStream.js'

const EXTENSIONS = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/flac': '.flac', 'audio/mp4': '.m4a' }

/** The Blob as a named File: the streaming decoders fall back on the name for a headerless MP3. */
function asFile(blob, name) {
  const base = String(name || 'result').replace(/\.[^.]+$/, '')
  return new File([blob], base + (EXTENSIONS[blob.type] ?? '.wav'), { type: blob.type })
}

/**
 * The result decoded to disk, when it is too long to hold and can be
 * streamed; null otherwise (decode it in memory).
 *
 * @param {Blob} blob
 * @param {object} o
 * @param {string} [o.name]     the file it belongs to
 * @param {number} o.seconds    about how long the result is (what was sent)
 * @param {number} o.channels   about how many channels it has
 * @returns {Promise<object|null>} a rendered source
 */
export async function streamServerResult(blob, { name, seconds, channels }) {
  const editor = useEditorState()
  const rate = editor.getAudioContext().sampleRate
  if (!(await regionStreams(Math.round(seconds * rate), channels))) return null
  const result = await editor.importRenderedSource(asFile(blob, name))
  if (result.ok) return result.rendered
  // Not a format the streaming decoders read, or no disk to write to: the old way.
  if (result.reason === 'unsupported' || result.reason === 'disk') return null
  throw new Error(result.message || 'The result could not be decoded')
}

/** The result as an AudioBuffer, or as a rendered source when it is too long to hold. */
export async function decodeServerResult(blob, about) {
  return (await streamServerResult(blob, about))
    ?? useEditorState().getAudioContext().decodeAudioData(await blob.arrayBuffer())
}
