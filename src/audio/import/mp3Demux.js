/**
 * An MP3 file as a run of frames for a decoder (WebCodecs), read in slices.
 *
 *   const mp3 = await openMp3(reader)
 *   // { codec, sampleRate, channels, samplesPerFrame, skip, frames, packets() }
 *
 * `skip` and `frames` are what a player trims so the audio starts and ends
 * where the encoder's input did: with a Xing / Info header that carries the
 * LAME fields, the encoder's delay plus the decoder's own 529 samples go from
 * the start and the padding from the end (what ffmpeg, and so Chrome's
 * decodeAudioData, do). Without one nothing is trimmed, as there.
 *
 * The header frame itself is not handed on: it decodes to a frame of silence.
 */
import { mp3Header } from '../sourceFormat.js'
import { fourCC, UnsupportedStreamError } from './byteReader.js'

const WINDOW_BYTES = 1 << 20
/** What a decoder adds to the encoder's delay (ffmpeg: 528 + 1). */
export const MP3_DECODER_DELAY = 529

const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** The Xing / Info header of a first frame, or null. */
export function parseXing(frame, header) {
  const side = header.version === 3 ? (header.channels === 1 ? 17 : 32) : (header.channels === 1 ? 9 : 17)
  const at = 4 + side
  if (at + 8 > frame.length) return null
  const tag = fourCC(frame, at)
  if (tag !== 'Xing' && tag !== 'Info') return null
  const flags = frame[at + 7]
  let p = at + 8
  let frames = null
  if (flags & 1) { frames = ((frame[p] << 24) | (frame[p + 1] << 16) | (frame[p + 2] << 8) | frame[p + 3]) >>> 0; p += 4 }
  if (flags & 2) p += 4
  if (flags & 4) p += 100
  if (flags & 8) p += 4
  // The LAME extension: a 9-byte encoder name, then 12 bytes, then 12 bits of
  // delay and 12 of padding.
  let delay = null
  let padding = null
  if (p + 24 <= frame.length) {
    delay = (frame[p + 21] << 4) | (frame[p + 22] >> 4)
    padding = ((frame[p + 22] & 0x0f) << 8) | frame[p + 23]
    // All zeros: the encoder wrote no figures.
    if (delay === 0 && padding === 0) { delay = null; padding = null }
  }
  return { frames, delay, padding }
}

/**
 * @param {{ size: number, read(offset: number, length: number): Promise<Uint8Array> }} reader
 */
export async function openMp3(reader, { windowBytes = WINDOW_BYTES } = {}) {
  // A leading ID3v2 tag (cover art makes it large), then the first frame.
  const head = await reader.read(0, 10)
  let start = 0
  if (head.length >= 10 && fourCC(head, 0).startsWith('ID3')) {
    start = 10 + (((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f)) + (head[5] & 0x10 ? 10 : 0)
  }
  let first = null
  let window = await reader.read(start, WINDOW_BYTES)
  let v = view(window)
  for (let i = 0; i + 4 <= window.length; i++) {
    const h = mp3Header(v, i)
    if (!h) continue
    const next = i + h.length
    // A real frame is followed by another where its length says.
    if (next + 4 <= window.length && !mp3Header(v, next)) continue
    first = { at: start + i, header: h, bytes: window.subarray(i, Math.min(window.length, next)) }
    break
  }
  if (!first) throw new UnsupportedStreamError('no MPEG audio frames found')
  const { header } = first
  const samplesPerFrame = header.version === 3 ? 1152 : 576
  const xing = parseXing(first.bytes, header)
  const audioStart = xing ? first.at + header.length : first.at

  let skip = 0
  let frames = null
  if (xing && xing.delay !== null) {
    skip = xing.delay + MP3_DECODER_DELAY
    if (xing.frames) frames = Math.max(0, xing.frames * samplesPerFrame - xing.delay - xing.padding)
  }

  return {
    codec: 'mp3',
    sampleRate: header.sampleRate,
    channels: header.channels,
    samplesPerFrame,
    skip,
    frames,
    // For a progress figure and an estimate of the decoded size.
    bytes: reader.size,
    estimatedFrames: frames ?? (xing?.frames ? xing.frames * samplesPerFrame : Math.round((reader.size - audioStart) * 8 / (header.kbps * 1000) * header.sampleRate)),
    async* packets() {
      let offset = audioStart
      let n = 0
      for (;;) {
        window = await reader.read(offset, windowBytes)
        if (window.length < 4) return
        v = view(window)
        const last = offset + window.length >= reader.size
        let i = 0
        while (i + 4 <= window.length) {
          const h = mp3Header(v, i)
          if (!h) { i++; continue } // junk between frames, or a tag at the end
          if (i + h.length > window.length) {
            if (last) return // a frame cut short
            break
          }
          // After junk, a header must be confirmed by the one that follows it.
          yield { data: window.subarray(i, i + h.length), timestamp: Math.round(n * samplesPerFrame / h.sampleRate * 1e6), position: offset + i }
          n++
          i += h.length
        }
        if (last) return
        // Never stand still: a window with no whole frame in it moves on.
        offset += i > 0 ? i : window.length - 3
      }
    },
  }
}
