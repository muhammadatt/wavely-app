/**
 * The audio track of an MP4 / M4A file as a run of packets for a decoder
 * (WebCodecs), read in slices: the `moov` box is parsed for where every packet
 * lies, and the packets are then read a megabyte or so at a time.
 *
 *   const m4a = await openMp4(reader)
 *   // { codec, description, sampleRate, channels, timescale, skip, frames, packets() }
 *
 * `skip` and `frames` come from the track's edit list (in media time units ×
 * the output rate): the encoder's priming samples go from the start, and the
 * audio ends where the edit does. This is what ffmpeg, and so Chrome's
 * decodeAudioData, do. With no edit list nothing is trimmed.
 *
 * Not handled (UnsupportedStreamError; the caller decodes the old way):
 * fragmented files (`moof`), codecs other than AAC and MP3, a `moov` past 256 MB.
 */
import { fourCC, UnsupportedStreamError } from './byteReader.js'

const MOOV_MAX_BYTES = 256 * 2 ** 20
const BATCH_BYTES = 1 << 20

const u16 = (b, at) => (b[at] << 8) | b[at + 1]
const u32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0
const i32 = (b, at) => (b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]
const u64 = (b, at) => u32(b, at) * 2 ** 32 + u32(b, at + 4)
const i64 = (b, at) => i32(b, at) * 2 ** 32 + u32(b, at + 4)

/** The boxes inside b[from, to): { type, start (of the body), end }. */
function* boxes(b, from, to) {
  let at = from
  while (at + 8 <= to) {
    let size = u32(b, at)
    const type = fourCC(b, at + 4)
    let body = at + 8
    if (size === 1) { size = u64(b, at + 8); body = at + 16 } else if (size === 0) size = to - at
    if (size < body - at || at + size > to) return
    yield { type, start: body, end: at + size }
    at += size
  }
}

function child(b, parent, type) {
  for (const box of boxes(b, parent.start, parent.end)) if (box.type === type) return box
  return null
}

/** A descriptor's length: 7 bits a byte, the top bit says another follows. */
function descriptorLength(b, at) {
  let length = 0
  for (let i = 0; i < 4; i++) {
    const byte = b[at++]
    length = (length << 7) | (byte & 0x7f)
    if (!(byte & 0x80)) break
  }
  return { length, at }
}

/** `esds`: the object type and the decoder's configuration bytes. */
function parseEsds(b, box) {
  let at = box.start + 4
  let objectType = null
  let config = null
  const end = box.end
  while (at + 2 <= end) {
    const tag = b[at++]
    const d = descriptorLength(b, at)
    at = d.at
    if (tag === 0x03) {
      const flags = b[at + 2]
      at += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0)
      if (flags & 0x40) at += 1 + b[at]
    } else if (tag === 0x04) {
      objectType = b[at]
      at += 13
    } else if (tag === 0x05) {
      config = b.slice(at, at + d.length)
      at += d.length
    } else {
      at += d.length
    }
  }
  return { objectType, config }
}

function parseTrack(b, trak, movieTimescale) {
  const mdia = child(b, trak, 'mdia')
  const hdlr = mdia && child(b, mdia, 'hdlr')
  if (!hdlr || fourCC(b, hdlr.start + 8) !== 'soun') return null
  const mdhd = child(b, mdia, 'mdhd')
  const v1 = b[mdhd.start] === 1
  const timescale = u32(b, mdhd.start + (v1 ? 20 : 12))
  const duration = v1 ? u64(b, mdhd.start + 24) : u32(b, mdhd.start + 16)
  const minf = child(b, mdia, 'minf')
  const stbl = minf && child(b, minf, 'stbl')
  const stsd = stbl && child(b, stbl, 'stsd')
  if (!stsd) return null

  // The first sample entry.
  const entry = boxes(b, stsd.start + 8, stsd.end).next().value
  if (!entry) return null
  const version = u16(b, entry.start + 8)
  const channels = u16(b, entry.start + 16)
  const sampleRate = u32(b, entry.start + 24) >>> 16
  const childrenAt = entry.start + 28 + (version === 1 ? 16 : version === 2 ? 36 : 0)
  let codec = null
  let description = null
  if (entry.type === 'mp4a') {
    let esds = null
    for (const box of boxes(b, childrenAt, entry.end)) {
      if (box.type === 'esds') esds = box
      // QuickTime wraps it in `wave`.
      else if (box.type === 'wave') esds = child(b, box, 'esds') ?? esds
    }
    if (!esds) throw new UnsupportedStreamError('MP4 audio has no decoder configuration')
    const { objectType, config } = parseEsds(b, esds)
    if (objectType === 0x40 || objectType === 0x66 || objectType === 0x67 || objectType === 0x68) {
      if (!config || config.length < 2) throw new UnsupportedStreamError('MP4 AAC has no AudioSpecificConfig')
      let aot = config[0] >> 3
      if (aot === 31) aot = 32 + (((config[0] & 7) << 3) | (config[1] >> 5))
      codec = `mp4a.40.${aot}`
      description = config
    } else if (objectType === 0x6b || objectType === 0x69) {
      codec = 'mp3'
    } else {
      throw new UnsupportedStreamError(`MP4 audio object type 0x${(objectType ?? 0).toString(16)} not streamed`)
    }
  } else if (entry.type === '.mp3') {
    codec = 'mp3'
  } else {
    throw new UnsupportedStreamError(`MP4 audio codec "${entry.type}" not streamed`)
  }

  // Where each packet lies.
  const stsz = child(b, stbl, 'stsz')
  const stsc = child(b, stbl, 'stsc')
  const stco = child(b, stbl, 'stco')
  const co64 = child(b, stbl, 'co64')
  if (!stsz || !stsc || !(stco || co64)) throw new UnsupportedStreamError('MP4 sample tables are missing')
  const fixedSize = u32(b, stsz.start + 4)
  const count = u32(b, stsz.start + 8)
  const sizes = new Uint32Array(count)
  for (let i = 0; i < count; i++) sizes[i] = fixedSize || u32(b, stsz.start + 12 + i * 4)
  const chunkBox = stco ?? co64
  const chunkCount = u32(b, chunkBox.start + 4)
  const runs = u32(b, stsc.start + 4)
  const offsets = new Float64Array(count)
  let sample = 0
  for (let r = 0; r < runs && sample < count; r++) {
    const firstChunk = u32(b, stsc.start + 8 + r * 12)
    const perChunk = u32(b, stsc.start + 12 + r * 12)
    const nextFirst = r + 1 < runs ? u32(b, stsc.start + 8 + (r + 1) * 12) : chunkCount + 1
    for (let c = firstChunk; c < nextFirst && sample < count; c++) {
      let at = stco ? u32(b, stco.start + 8 + (c - 1) * 4) : u64(b, co64.start + 8 + (c - 1) * 8)
      for (let k = 0; k < perChunk && sample < count; k++) {
        offsets[sample] = at
        at += sizes[sample++]
      }
    }
  }
  if (sample !== count) throw new UnsupportedStreamError('MP4 sample tables do not add up')

  // Packet durations, for timestamps and the total.
  const stts = child(b, stbl, 'stts')
  let mediaFrames = 0
  let perPacket = 1024
  if (stts) {
    const n = u32(b, stts.start + 4)
    for (let i = 0; i < n; i++) {
      const c = u32(b, stts.start + 8 + i * 8)
      const delta = u32(b, stts.start + 12 + i * 8)
      if (i === 0) perPacket = delta
      mediaFrames += c * delta
    }
  }

  // The edit list: the first edit that plays media says where the audio
  // starts (after the priming samples) and how long it runs.
  let skip = 0
  let frames = null
  const edts = child(b, trak, 'edts')
  const elst = edts && child(b, edts, 'elst')
  if (elst) {
    const ev1 = b[elst.start] === 1
    const n = u32(b, elst.start + 4)
    let at = elst.start + 8
    for (let i = 0; i < n; i++, at += ev1 ? 20 : 12) {
      const segment = ev1 ? u64(b, at) : u32(b, at)
      const mediaTime = ev1 ? i64(b, at + 8) : i32(b, at + 4)
      if (mediaTime < 0) continue // an empty edit: a gap before the audio
      skip = mediaTime
      if (segment > 0 && movieTimescale > 0) frames = Math.round(segment * timescale / movieTimescale)
      break
    }
  }
  if (frames === null && mediaFrames > 0) frames = Math.max(0, mediaFrames - skip)
  return { codec, description, channels, sampleRate: sampleRate || timescale, timescale, duration, perPacket, sizes, offsets, skip, frames }
}

/**
 * @param {{ size: number, read(offset: number, length: number): Promise<Uint8Array> }} reader
 */
export async function openMp4(reader, { batchBytes = BATCH_BYTES } = {}) {
  // Walk the top-level boxes for `moov` (after the audio in many files).
  let at = 0
  let moov = null
  let sawFtyp = false
  while (at + 8 <= reader.size) {
    const h = await reader.read(at, 16)
    if (h.length < 8) break
    let size = u32(h, 0)
    const type = fourCC(h, 4)
    let header = 8
    if (size === 1) { size = u64(h, 8); header = 16 } else if (size === 0) size = reader.size - at
    if (size < header) break
    if (type === 'ftyp') sawFtyp = true
    if (type === 'moof') throw new UnsupportedStreamError('fragmented MP4 not streamed')
    if (type === 'moov') {
      if (size > MOOV_MAX_BYTES) throw new UnsupportedStreamError('MP4 index too large')
      moov = await reader.read(at + header, size - header)
      break
    }
    at += size
  }
  if (!moov) throw new UnsupportedStreamError(sawFtyp ? 'MP4 has no moov box' : 'not an MP4 file')

  const root = { start: 0, end: moov.length }
  const mvhd = child(moov, root, 'mvhd')
  const movieTimescale = mvhd ? u32(moov, mvhd.start + (moov[mvhd.start] === 1 ? 20 : 12)) : 0
  let track = null
  for (const box of boxes(moov, 0, moov.length)) {
    if (box.type !== 'trak') continue
    track = parseTrack(moov, box, movieTimescale)
    if (track) break
  }
  if (!track) throw new UnsupportedStreamError('MP4 has no audio track')
  const { sizes, offsets, timescale, perPacket } = track
  const count = sizes.length

  return {
    codec: track.codec,
    description: track.description,
    sampleRate: track.sampleRate,
    channels: track.channels,
    timescale,
    /** In media time units: multiply by (output rate / timescale). */
    skip: track.skip,
    frames: track.frames,
    bytes: reader.size,
    estimatedFrames: track.frames ?? count * perPacket,
    packetCount: count,
    async* packets() {
      let i = 0
      while (i < count) {
        // A run of packets that lie end to end, up to about a megabyte.
        let j = i
        let end = offsets[i] + sizes[i]
        while (j + 1 < count && offsets[j + 1] === end && end + sizes[j + 1] - offsets[i] <= batchBytes) {
          j++
          end += sizes[j]
        }
        const bytes = await reader.read(offsets[i], end - offsets[i])
        for (let k = i; k <= j; k++) {
          const from = offsets[k] - offsets[i]
          if (from + sizes[k] > bytes.length) return // the file is cut short
          yield { data: bytes.subarray(from, from + sizes[k]), timestamp: Math.round(k * perPacket / timescale * 1e6), position: offsets[k] }
        }
        i = j + 1
      }
    },
  }
}
