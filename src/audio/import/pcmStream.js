/**
 * WAV and AIFF read a block at a time (docs/disk-backed-audio-stage-2.md, 4.6):
 * the header is parsed from a few small reads and the samples are converted
 * slice by slice, so a three-hour file is never in memory.
 *
 *   const pcm = await openPcm(reader)        // { sampleRate, channels, frames, blocks() }
 *   for await (const block of pcm.blocks())  // Float32Array per channel, at the file's rate
 *
 * WAV: RIFF and RF64, PCM 8 / 16 / 24 / 32-bit, float 32 / 64, WAVE_FORMAT_
 * EXTENSIBLE, any chunks before `data`, a `data` size left at 0 or 0xFFFFFFFF
 * by a streaming writer. AIFF and AIFF-C: big-endian PCM 8 to 32-bit, `sowt`
 * (little-endian), `fl32` / `fl64`. Anything else (ADPCM, µ-law, ALAC in a
 * CAF…) throws UnsupportedStreamError and the caller decodes the old way.
 *
 * ⚠ 8 AND 16-BIT SAMPLES ARE SCALED ASYMMETRICALLY: a negative one by 1/32768,
 * a positive one by 1/32767 (`int16ToFloat`). That is what Chrome's
 * decodeAudioData does, so both ways of opening a file give the same samples,
 * and it is the exact inverse of our own encoders (wavEncode.js `quantize`),
 * so a 16-bit file opened and saved unchanged comes back bit for bit. Scaled by
 * 1/32768 throughout, every positive sample above half scale saved one code low.
 * 24 and 32-bit samples are scaled by 2^(bits − 1), which in float32 is what
 * Chrome's own rule comes to.
 */
import { fourCC, UnsupportedStreamError } from './byteReader.js'

/** Bytes of samples read per block. */
const BLOCK_BYTES = 1 << 20

const u16 = (b, at, le) => (le ? b[at] | (b[at + 1] << 8) : (b[at] << 8) | b[at + 1])
const u32 = (b, at, le) => (le
  ? (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0
  : ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0)
const u64 = (b, at) => u32(b, at, true) + u32(b, at + 4, true) * 2 ** 32

/** An 80-bit IEEE extended, as AIFF stores its sample rate. */
function extended(b, at) {
  const exponent = ((b[at] & 0x7f) << 8) | b[at + 1]
  const hi = u32(b, at + 2, false)
  const lo = u32(b, at + 6, false)
  if (exponent === 0 && hi === 0 && lo === 0) return 0
  return (hi * 2 ** 32 + lo) * 2 ** (exponent - 16383 - 63)
}

async function parseWav(reader, head) {
  const rf64 = fourCC(head, 0) === 'RF64'
  let fmt = null
  let data = null
  let dataSize64 = null
  let at = 12
  while (at + 8 <= reader.size && !(fmt && data)) {
    const h = await reader.read(at, 8)
    if (h.length < 8) break
    const id = fourCC(h, 0)
    const size = u32(h, 4, true)
    const body = at + 8
    if (id === 'ds64') {
      const d = await reader.read(body, 28)
      if (d.length >= 16) dataSize64 = u64(d, 8)
    } else if (id === 'fmt ') {
      const f = await reader.read(body, Math.min(size, 40))
      let format = u16(f, 0, true)
      // WAVE_FORMAT_EXTENSIBLE: the real format is the SubFormat GUID's first word.
      if (format === 0xfffe && f.length >= 26) format = u16(f, 24, true)
      fmt = { format, channels: u16(f, 2, true), sampleRate: u32(f, 4, true), blockAlign: u16(f, 12, true), bits: u16(f, 14, true) }
    } else if (id === 'data') {
      let bytes = size
      if (rf64 && size === 0xffffffff && dataSize64 !== null) bytes = dataSize64
      // A streaming writer may leave the size at 0 or 0xFFFFFFFF: read to the end.
      if (bytes === 0 || bytes === 0xffffffff || body + bytes > reader.size) bytes = reader.size - body
      data = { offset: body, bytes }
      // `fmt ` nearly always comes first; when it does not, keep walking.
      at = body + bytes + (bytes & 1)
      continue
    }
    at = body + size + (size & 1)
  }
  if (!fmt || !data) throw new UnsupportedStreamError('WAV has no fmt or data chunk')
  const { format, bits } = fmt
  let kind
  if (format === 1 && [8, 16, 24, 32].includes(bits)) kind = bits === 8 ? 'u8' : `i${bits}`
  else if (format === 3 && (bits === 32 || bits === 64)) kind = `f${bits}`
  else throw new UnsupportedStreamError(`WAV encoding not streamed (format ${format}, ${bits}-bit)`)
  return { ...fmt, kind, le: true, ...data }
}

async function parseAiff(reader, head) {
  const aifc = fourCC(head, 8) === 'AIFC'
  let comm = null
  let data = null
  let at = 12
  while (at + 8 <= reader.size && !(comm && data)) {
    const h = await reader.read(at, 8)
    if (h.length < 8) break
    const id = fourCC(h, 0)
    const size = u32(h, 4, false)
    const body = at + 8
    if (id === 'COMM') {
      const c = await reader.read(body, Math.min(size, 22))
      comm = {
        channels: u16(c, 0, false), frames: u32(c, 2, false), bits: u16(c, 6, false), sampleRate: extended(c, 8),
        compression: aifc && c.length >= 22 ? fourCC(c, 18) : 'NONE',
      }
    } else if (id === 'SSND') {
      const s = await reader.read(body, 8)
      const offset = u32(s, 0, false)
      data = { offset: body + 8 + offset, bytes: Math.max(0, Math.min(size, reader.size - body) - 8 - offset) }
    }
    at = body + size + (size & 1)
  }
  if (!comm || !data) throw new UnsupportedStreamError('AIFF has no COMM or SSND chunk')
  const { compression, bits } = comm
  let kind
  let le = false
  const bytesPer = Math.ceil(bits / 8)
  if (compression === 'NONE' || compression === 'twos' || compression === 'in24' || compression === 'in32') kind = `i${bytesPer * 8}`
  else if (compression === 'sowt') { kind = `i${bytesPer * 8}`; le = true }
  else if (compression === 'fl32' || compression === 'FL32') kind = 'f32'
  else if (compression === 'fl64' || compression === 'FL64') kind = 'f64'
  else throw new UnsupportedStreamError(`AIFF compression "${compression}" not streamed`)
  if (!['i8', 'i16', 'i24', 'i32', 'f32', 'f64'].includes(kind)) throw new UnsupportedStreamError(`AIFF sample size ${bits} not streamed`)
  const sampleBytes = kind === 'f64' ? 8 : kind === 'f32' ? 4 : bytesPer
  // The frame count is the header's; a file cut short has fewer.
  const bytes = Math.min(data.bytes, comm.frames * comm.channels * sampleBytes)
  return { channels: comm.channels, sampleRate: Math.round(comm.sampleRate), bits, kind, le, blockAlign: comm.channels * sampleBytes, offset: data.offset, bytes }
}

/** A 16-bit sample as a float, the way decodeAudioData and our encoders agree on. */
export function int16ToFloat(v) {
  return v < 0 ? v / 32768 : v / 32767
}

/** One slice of interleaved samples into a Float32Array per channel. */
export function convertPcm(bytes, { kind, le, channels }, frames) {
  const out = Array.from({ length: channels }, () => new Float32Array(frames))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const total = frames * channels
  let c = 0
  let n = 0
  const step = () => { if (++c === channels) { c = 0; n++ } }
  switch (kind) {
    case 'u8':
      for (let i = 0; i < total; i++, step()) out[c][n] = bytes[i] < 128 ? (bytes[i] - 128) / 128 : (bytes[i] - 128) / 127
      break
    case 'i8':
      for (let i = 0; i < total; i++, step()) { const v = view.getInt8(i); out[c][n] = v < 0 ? v / 128 : v / 127 }
      break
    case 'i16':
      for (let i = 0; i < total; i++, step()) { const v = view.getInt16(i * 2, le); out[c][n] = v < 0 ? v / 32768 : v / 32767 }
      break
    case 'i24':
      if (le) for (let i = 0, p = 0; i < total; i++, p += 3, step()) out[c][n] = (bytes[p] | (bytes[p + 1] << 8) | ((bytes[p + 2] << 24) >> 8)) / 8388608
      else for (let i = 0, p = 0; i < total; i++, p += 3, step()) out[c][n] = (bytes[p + 2] | (bytes[p + 1] << 8) | ((bytes[p] << 24) >> 8)) / 8388608
      break
    case 'i32':
      for (let i = 0; i < total; i++, step()) out[c][n] = view.getInt32(i * 4, le) / 2147483648
      break
    case 'f32':
      for (let i = 0; i < total; i++, step()) out[c][n] = view.getFloat32(i * 4, le)
      break
    case 'f64':
      for (let i = 0; i < total; i++, step()) out[c][n] = view.getFloat64(i * 8, le)
      break
    default:
      throw new UnsupportedStreamError(`sample kind ${kind}`)
  }
  return out
}

/**
 * @param {{ size: number, read(offset: number, length: number): Promise<Uint8Array> }} reader
 * @returns {Promise<{ sampleRate: number, channels: number, frames: number, bytes: number, blocks(): AsyncGenerator<Float32Array[]> }>}
 */
export async function openPcm(reader, { blockBytes = BLOCK_BYTES } = {}) {
  const head = await reader.read(0, 12)
  if (head.length < 12) throw new UnsupportedStreamError('too short to be a WAV or AIFF file')
  const tag = fourCC(head, 0)
  let info
  if ((tag === 'RIFF' || tag === 'RF64') && fourCC(head, 8) === 'WAVE') info = await parseWav(reader, head)
  else if (tag === 'FORM' && (fourCC(head, 8) === 'AIFF' || fourCC(head, 8) === 'AIFC')) info = await parseAiff(reader, head)
  else throw new UnsupportedStreamError('not a WAV or AIFF file')
  if (!(info.channels >= 1) || !(info.sampleRate > 0)) throw new UnsupportedStreamError('no channels or no sample rate in the header')

  const sampleBytes = { u8: 1, i8: 1, i16: 2, i24: 3, i32: 4, f32: 4, f64: 8 }[info.kind]
  const stride = sampleBytes * info.channels
  const frames = Math.floor(info.bytes / stride)
  const perBlock = Math.max(1, Math.floor(blockBytes / stride))
  return {
    sampleRate: info.sampleRate,
    channels: info.channels,
    frames,
    bytes: reader.size,
    async* blocks() {
      for (let done = 0; done < frames;) {
        const want = Math.min(perBlock, frames - done)
        const bytes = await reader.read(info.offset + done * stride, want * stride)
        const got = Math.floor(bytes.length / stride)
        if (got === 0) return // the file is shorter than its header says
        yield convertPcm(bytes, info, got)
        done += got
        if (got < want) return
      }
    },
    /** Bytes of the file read once `framesDone` frames are out: for a progress figure. */
    progress: framesDone => (frames ? framesDone / frames : 1),
  }
}
