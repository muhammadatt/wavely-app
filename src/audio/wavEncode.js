/**
 * WAV encoding — Float32 channel data to RIFF bytes.
 *
 * Pure and dependency-free so `node --test` can reach it: `export.js` imports
 * the offline render chain, which reaches every AudioWorklet in the app and
 * cannot load under node.
 *
 * Three sample formats, the ones the Save dialog offers:
 *
 *   { bits: 16 }               — PCM, the delivery format (ACX, most podcasts)
 *   { bits: 24 }               — PCM, what most narrators record at
 *   { bits: 32, float: true }  — IEEE float, bit-exact with the editor's buffers
 *
 * ⚠ FLOAT IS NOT CLIPPED, AND THAT IS THE POINT OF OFFERING IT. Every buffer in
 * the editor is float and may legitimately sit above 0 dBFS between stages; a
 * 32-bit float file keeps those samples, so re-opening it loses nothing. The
 * integer formats clip at full scale because they have to.
 */

/** The largest value a RIFF size field can hold. */
export const WAV_MAX_RIFF_BYTES = 0xffffffff

/** Thrown for a render too long for WAV's 32-bit size fields. */
export class WavTooLargeError extends Error {
  constructor(bytes) {
    super(`This file would be ${(bytes / 1e9).toFixed(2)} GB — over the 4 GB a WAV can hold. Save as FLAC, or at a lower depth or rate.`)
    this.name = 'WavTooLargeError'
  }
}

/** Bytes in front of the sample data for a given format. */
export function wavHeaderBytes({ float = false } = {}) {
  // Float carries an 18-byte fmt chunk (cbSize = 0) and the `fact` chunk the
  // spec requires for every non-PCM format: 12 + 26 + 12 + 8.
  return float ? 58 : 44
}

/**
 * @param {Float32Array[]} channelData one array per channel, equal lengths
 * @param {number} sampleRate
 * @param {number} numChannels
 * @param {{ bits?: 16|24|32, float?: boolean }} [format]
 * @returns {ArrayBuffer}
 */
export function encodeWav(channelData, sampleRate, numChannels, { bits = 16, float = false } = {}) {
  if (float && bits !== 32) throw new Error('float WAV is 32-bit only')
  if (!float && bits !== 16 && bits !== 24) throw new Error(`unsupported PCM depth: ${bits}`)

  const numSamples = channelData[0].length
  const bytesPerSample = bits / 8
  const blockAlign = numChannels * bytesPerSample
  const dataSize = numSamples * blockAlign
  const headerSize = wavHeaderBytes({ float })
  // RIFF and data sizes are 32-bit fields. Past them the file is written
  // happily and read back as garbage, so refuse here — every Save path comes
  // through this, including the silent re-saves that skip the dialog's check.
  if (headerSize - 8 + dataSize > WAV_MAX_RIFF_BYTES) {
    throw new WavTooLargeError(headerSize + dataSize)
  }
  const buffer = new ArrayBuffer(headerSize + dataSize)
  const view = new DataView(buffer)

  writeString(view, 0, 'RIFF')
  view.setUint32(4, headerSize - 8 + dataSize, true)
  writeString(view, 8, 'WAVE')

  writeString(view, 12, 'fmt ')
  view.setUint32(16, float ? 18 : 16, true)
  view.setUint16(20, float ? 3 : 1, true) // 3 = IEEE float, 1 = PCM
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bits, true)

  let offset = 36
  if (float) {
    view.setUint16(36, 0, true) // cbSize
    writeString(view, 38, 'fact')
    view.setUint32(42, 4, true)
    view.setUint32(46, numSamples, true) // frames per channel
    offset = 50
  }

  writeString(view, offset, 'data')
  view.setUint32(offset + 4, dataSize, true)
  offset += 8

  if (float) {
    for (let i = 0; i < numSamples; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        view.setFloat32(offset, channelData[ch][i], true)
        offset += 4
      }
    }
  } else if (bits === 16) {
    for (let i = 0; i < numSamples; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        view.setInt16(offset, quantize(channelData[ch][i], 0x8000, 0x7fff), true)
        offset += 2
      }
    }
  } else {
    for (let i = 0; i < numSamples; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const v = quantize(channelData[ch][i], 0x800000, 0x7fffff)
        // Little-endian 24-bit two's complement; `& 0xff` of a negative int
        // gives its low byte, so the sign rides along in the top byte.
        view.setUint8(offset, v & 0xff)
        view.setUint8(offset + 1, (v >> 8) & 0xff)
        view.setUint8(offset + 2, (v >> 16) & 0xff)
        offset += 3
      }
    }
  }

  return buffer
}

/**
 * One channel as integer samples at `bits` (16 or 24), quantized exactly as
 * the WAV encoder does — so a FLAC and a WAV saved at the same depth decode to
 * the same samples.
 */
export function toIntSamples(channel, bits) {
  const neg = bits === 24 ? 0x800000 : 0x8000
  const pos = neg - 1
  const out = new Int32Array(channel.length)
  for (let i = 0; i < channel.length; i++) out[i] = quantize(channel[i], neg, pos)
  return out
}

/**
 * Clip to [-1, 1] and scale asymmetrically — negative full scale reaches the
 * format's minimum, positive stops one code short — then round to the nearest
 * code. NaN (a render fault) comes out as silence rather than an arbitrary code.
 */
function quantize(sample, negScale, posScale) {
  if (!(sample === sample)) return 0
  const s = sample > 1 ? 1 : sample < -1 ? -1 : sample
  return Math.round(s < 0 ? s * negScale : s * posScale)
}

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i))
  }
}

/**
 * `encodeWav` for audio that arrives a window at a time (a file too long to
 * hold in memory; docs/disk-backed-audio-stage-2.md, step 7). The header
 * states the length, so `totalFrames` is given up front: `header()` is the
 * file's first bytes, `push` each window's samples after them. Joined, the
 * same file exactly.
 */
export function createWavEncoder(sampleRate, numChannels, totalFrames, { bits = 16, float = false } = {}) {
  if (float && bits !== 32) throw new Error('float WAV is 32-bit only')
  if (!float && bits !== 16 && bits !== 24) throw new Error(`unsupported PCM depth: ${bits}`)
  const bytesPerSample = bits / 8
  const blockAlign = numChannels * bytesPerSample
  const dataSize = totalFrames * blockAlign
  const headerSize = wavHeaderBytes({ float })
  if (headerSize - 8 + dataSize > WAV_MAX_RIFF_BYTES) throw new WavTooLargeError(headerSize + dataSize)

  return {
    header() {
      // The header of a file with no samples is the header, but for its two sizes.
      const view = new DataView(encodeWav(Array.from({ length: numChannels }, () => new Float32Array(0)), sampleRate, numChannels, { bits, float }))
      view.setUint32(4, headerSize - 8 + dataSize, true)
      if (float) view.setUint32(46, totalFrames, true)
      view.setUint32(headerSize - 4, dataSize, true)
      return new Uint8Array(view.buffer)
    },
    push(channelData) {
      const n = channelData[0].length
      const view = new DataView(new ArrayBuffer(n * blockAlign))
      let offset = 0
      if (float) {
        for (let i = 0; i < n; i++) {
          for (let ch = 0; ch < numChannels; ch++) { view.setFloat32(offset, channelData[ch][i], true); offset += 4 }
        }
      } else if (bits === 16) {
        for (let i = 0; i < n; i++) {
          for (let ch = 0; ch < numChannels; ch++) { view.setInt16(offset, quantize(channelData[ch][i], 0x8000, 0x7fff), true); offset += 2 }
        }
      } else {
        for (let i = 0; i < n; i++) {
          for (let ch = 0; ch < numChannels; ch++) {
            const v = quantize(channelData[ch][i], 0x800000, 0x7fffff)
            view.setUint8(offset, v & 0xff)
            view.setUint8(offset + 1, (v >> 8) & 0xff)
            view.setUint8(offset + 2, (v >> 16) & 0xff)
            offset += 3
          }
        }
      }
      return new Uint8Array(view.buffer)
    },
  }
}
