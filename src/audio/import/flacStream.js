/**
 * FLAC decoded a frame at a time (docs/disk-backed-audio-stage-2.md, 4.6), in
 * plain JavaScript so it runs in a worker in every browser: the file is read
 * in slices and each frame's samples leave as soon as they are decoded.
 *
 *   const flac = await openFlac(reader)       // { sampleRate, channels, frames, blocks() }
 *   for await (const block of flac.blocks())  // Float32Array per channel
 *
 * The whole format: constant, verbatim, fixed and LPC subframes, left/side,
 * side/right and mid/side stereo, wasted bits, both Rice codings with escaped
 * partitions, fixed and variable block sizes, 4 to 32 bits a sample, up to 8
 * channels, an ID3v2 tag in front. Frames are decoded in order from the end of
 * the metadata, so no sync search is needed; the frame CRCs are not checked.
 * Decoding is exact (integers in doubles stay under 2^53). Samples of 16 bits
 * or fewer become floats by the asymmetric 16-bit rule of pcmStream.js
 * (`int16ToFloat`: what decodeAudioData gives, and the inverse of our own
 * encoder); deeper ones are scaled by 2^(bits − 1).
 */
import { fourCC, UnsupportedStreamError } from './byteReader.js'

const WINDOW_BYTES = 1 << 22

/** Thrown inside a frame when the window ends before the frame does. */
const NEED_MORE = Symbol('need more bytes')

class Bits {
  constructor() {
    this.bytes = new Uint8Array(0)
    this.at = 0 // next byte to load
    this.buf = 0 // loaded bits, right-aligned
    this.count = 0 // how many
  }

  set(bytes, at = 0) {
    this.bytes = bytes
    this.at = at
    this.buf = 0
    this.count = 0
  }

  /** Byte position of the next unread bit (valid when byte-aligned). */
  get position() {
    return this.at - (this.count >> 3)
  }

  /** n ≤ 24. */
  read(n) {
    while (this.count < n) {
      if (this.at >= this.bytes.length) throw NEED_MORE
      this.buf = ((this.buf << 8) | this.bytes[this.at++]) >>> 0
      this.count += 8
    }
    this.count -= n
    const v = (this.buf >>> this.count) & ((1 << n) - 1)
    this.buf &= (1 << this.count) - 1
    return v
  }

  /** Unsigned, n ≤ 32. */
  readWide(n) {
    if (n <= 24) return this.read(n)
    const hi = this.read(n - 16)
    return hi * 65536 + this.read(16)
  }

  /** Two's complement, n ≤ 33. */
  readSigned(n) {
    if (n === 0) return 0
    if (n <= 24) {
      const v = this.read(n)
      return v >= (1 << (n - 1)) ? v - (1 << n) : v
    }
    const hi = this.readSigned(n - 16)
    return hi * 65536 + this.read(16)
  }

  /** Zeros before the next 1, which is consumed. */
  unary() {
    let zeros = 0
    for (;;) {
      if (this.count === 0) {
        if (this.at >= this.bytes.length) throw NEED_MORE
        this.buf = this.bytes[this.at++]
        this.count = 8
      }
      if (this.buf === 0) {
        zeros += this.count
        this.count = 0
        continue
      }
      // The top set bit of the `count` loaded bits.
      const lead = Math.clz32(this.buf) - (32 - this.count)
      zeros += lead
      this.count -= lead + 1
      this.buf &= (1 << this.count) - 1
      return zeros
    }
  }

  align() {
    this.count -= this.count & 7
    this.buf &= this.count ? (1 << this.count) - 1 : 0
  }
}

function residual(bits, out, order, blockSize) {
  const method = bits.read(2)
  if (method > 1) throw new Error('FLAC: reserved residual coding')
  const paramBits = method === 0 ? 4 : 5
  const escape = method === 0 ? 15 : 31
  const partitionOrder = bits.read(4)
  const partitions = 1 << partitionOrder
  let i = order
  for (let p = 0; p < partitions; p++) {
    let count = blockSize >> partitionOrder
    if (p === 0) count -= order
    const param = bits.read(paramBits)
    if (param === escape) {
      const n = bits.read(5)
      for (let k = 0; k < count; k++) out[i++] = bits.readSigned(n)
    } else {
      for (let k = 0; k < count; k++) {
        const q = bits.unary()
        // q can pass 2^31 only in a broken file; doubles keep it exact anyway.
        const u = param ? q * (1 << param) + bits.read(param) : q
        out[i++] = u % 2 ? -(u + 1) / 2 : u / 2
      }
    }
  }
  if (i !== blockSize) throw new Error('FLAC: residual does not fill the block')
}

const FIXED = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]]

function subframe(bits, out, blockSize, bps) {
  if (bits.read(1)) throw new Error('FLAC: subframe padding bit set')
  const type = bits.read(6)
  let wasted = 0
  if (bits.read(1)) wasted = bits.unary() + 1
  bps -= wasted
  if (type === 0) {
    out.fill(bits.readSigned(bps), 0, blockSize)
  } else if (type === 1) {
    for (let i = 0; i < blockSize; i++) out[i] = bits.readSigned(bps)
  } else if (type >= 8 && type <= 12) {
    const order = type - 8
    for (let i = 0; i < order; i++) out[i] = bits.readSigned(bps)
    residual(bits, out, order, blockSize)
    const c = FIXED[order]
    for (let i = order; i < blockSize; i++) {
      let pred = 0
      for (let j = 0; j < order; j++) pred += c[j] * out[i - 1 - j]
      out[i] += pred
    }
  } else if (type >= 32) {
    const order = (type & 31) + 1
    for (let i = 0; i < order; i++) out[i] = bits.readSigned(bps)
    const precision = bits.read(4) + 1
    if (precision === 16) throw new Error('FLAC: reserved LPC precision')
    const shift = bits.readSigned(5)
    if (shift < 0) throw new Error('FLAC: negative LPC shift')
    const coef = new Float64Array(order)
    for (let j = 0; j < order; j++) coef[j] = bits.readSigned(precision)
    residual(bits, out, order, blockSize)
    const scale = 2 ** shift
    for (let i = order; i < blockSize; i++) {
      let pred = 0
      for (let j = 0; j < order; j++) pred += coef[j] * out[i - 1 - j]
      out[i] += Math.floor(pred / scale)
    }
  } else {
    throw new Error(`FLAC: reserved subframe type ${type}`)
  }
  if (wasted) {
    const scale = 2 ** wasted
    for (let i = 0; i < blockSize; i++) out[i] *= scale
  }
}

const SAMPLE_SIZES = [0, 8, 12, 0, 16, 20, 24, 32]

/** One frame from `bits`; returns its channels as Float64Array of integers, and the bit depth. */
function frame(bits, info, scratch) {
  if (bits.read(8) !== 0xff || (bits.read(8) & 0xfe) !== 0xf8) throw new Error('FLAC: lost frame sync')
  const sizeCode = bits.read(4)
  const rateCode = bits.read(4)
  const assignment = bits.read(4)
  const depthCode = bits.read(3)
  bits.read(1)
  // The frame or sample number, UTF-8 style: only its length matters here.
  const first = bits.read(8)
  let extra = 0
  for (let mask = 0x80; first & mask; mask >>= 1) extra++
  for (let i = 1; i < extra; i++) bits.read(8)
  let blockSize
  if (sizeCode === 1) blockSize = 192
  else if (sizeCode >= 2 && sizeCode <= 5) blockSize = 576 << (sizeCode - 2)
  else if (sizeCode === 6) blockSize = bits.read(8) + 1
  else if (sizeCode === 7) blockSize = bits.read(16) + 1
  else if (sizeCode >= 8) blockSize = 256 << (sizeCode - 8)
  else throw new Error('FLAC: reserved block size')
  if (rateCode === 12) bits.read(8)
  else if (rateCode === 13 || rateCode === 14) bits.read(16)
  bits.read(8) // CRC-8

  const bps = SAMPLE_SIZES[depthCode] || info.bits
  const channels = assignment < 8 ? assignment + 1 : 2
  if (assignment > 10) throw new Error('FLAC: reserved channel assignment')
  if (channels !== info.channels) throw new Error('FLAC: channel count changes mid-stream')
  const out = []
  for (let c = 0; c < channels; c++) {
    if (!scratch[c] || scratch[c].length < blockSize) scratch[c] = new Float64Array(Math.max(blockSize, info.maxBlockSize))
    out.push(scratch[c])
    // The side channel carries one more bit.
    const side = (assignment === 8 && c === 1) || (assignment === 9 && c === 0) || (assignment === 10 && c === 1)
    subframe(bits, scratch[c], blockSize, bps + (side ? 1 : 0))
  }
  bits.align()
  bits.read(16) // CRC-16

  const [a, b] = out
  if (assignment === 8) for (let i = 0; i < blockSize; i++) b[i] = a[i] - b[i]
  else if (assignment === 9) for (let i = 0; i < blockSize; i++) a[i] += b[i]
  else if (assignment === 10) {
    for (let i = 0; i < blockSize; i++) {
      const side = b[i]
      const mid = a[i] * 2 + (side % 2 ? 1 : 0)
      a[i] = (mid + side) / 2
      b[i] = (mid - side) / 2
    }
  }
  return { blockSize, bps, out }
}

/**
 * @param {{ size: number, read(offset: number, length: number): Promise<Uint8Array> }} reader
 * @param {{ windowBytes?: number }} [options]  how much of the file is read at a time (tests)
 * @returns {Promise<{ sampleRate: number, channels: number, frames: number|null, bits: number, blocks(): AsyncGenerator<Float32Array[]> }>}
 */
export async function openFlac(reader, { windowBytes = WINDOW_BYTES } = {}) {
  let at = 0
  let head = await reader.read(0, 10)
  // An ID3v2 tag in front (some taggers write one).
  if (head.length >= 10 && fourCC(head, 0).startsWith('ID3')) {
    at = 10 + ((head[6] & 0x7f) << 21 | (head[7] & 0x7f) << 14 | (head[8] & 0x7f) << 7 | (head[9] & 0x7f))
    head = await reader.read(at, 4)
  }
  if (head.length < 4 || fourCC(head, 0) !== 'fLaC') throw new UnsupportedStreamError('not a FLAC file')
  at += 4
  let info = null
  for (;;) {
    const h = await reader.read(at, 4)
    if (h.length < 4) throw new UnsupportedStreamError('FLAC metadata is cut short')
    const type = h[0] & 0x7f
    const length = (h[1] << 16) | (h[2] << 8) | h[3]
    if (type === 0) {
      const s = await reader.read(at + 4, 34)
      if (s.length < 18) throw new UnsupportedStreamError('FLAC STREAMINFO is cut short')
      info = {
        maxBlockSize: (s[2] << 8) | s[3],
        sampleRate: (s[10] << 12) | (s[11] << 4) | (s[12] >> 4),
        channels: ((s[12] >> 1) & 7) + 1,
        bits: (((s[12] & 1) << 4) | (s[13] >> 4)) + 1,
        frames: (s[13] & 0x0f) * 2 ** 32 + (((s[14] << 24) | (s[15] << 16) | (s[16] << 8) | s[17]) >>> 0),
      }
    }
    at += 4 + length
    if (h[0] & 0x80) break
  }
  if (!info || !(info.sampleRate > 0)) throw new UnsupportedStreamError('FLAC has no STREAMINFO')
  const audioStart = at

  return {
    sampleRate: info.sampleRate,
    channels: info.channels,
    bits: info.bits,
    // 0 in the header means "unknown".
    frames: info.frames || null,
    bytes: reader.size,
    async* blocks() {
      const bits = new Bits()
      const scratch = []
      let offset = audioStart // file offset of window[0]
      let window = await reader.read(offset, windowBytes)
      let pos = 0
      let made = 0
      while (pos < window.length) {
        // Trailing junk (an ID3v1 tag, padding) is not a frame.
        if (window[pos] !== 0xff && offset + window.length >= reader.size) break
        bits.set(window, pos)
        let decoded
        try {
          decoded = frame(bits, info, scratch)
        } catch (err) {
          if (err !== NEED_MORE) throw err
          const atEnd = offset + window.length >= reader.size
          if (atEnd) break // a frame cut short: keep what came before it
          // Slide the window to this frame and take more of the file.
          offset += pos
          const want = Math.max(windowBytes, (window.length - pos) * 2)
          window = await reader.read(offset, want)
          pos = 0
          continue
        }
        pos = bits.position
        const { blockSize, bps, out } = decoded
        // 16 bits or fewer: as 16-bit samples, positive ones over 32767.
        const narrow = bps <= 16
        const negScale = 1 / 2 ** (bps - 1)
        const posScale = narrow ? 2 ** (16 - bps) / 32767 : negScale
        // Never past the length the header declares.
        const take = info.frames ? Math.min(blockSize, info.frames - made) : blockSize
        if (take > 0) {
          yield out.map((src) => {
            const f = new Float32Array(take)
            for (let i = 0; i < take; i++) f[i] = src[i] < 0 ? src[i] * negScale : src[i] * posScale
            return f
          })
          made += take
        }
      }
    },
    progress: framesDone => (info.frames ? framesDone / info.frames : 0),
  }
}
