/**
 * Streaming Save (docs/disk-backed-audio-stage-2.md, step 7): a file encoded
 * a window at a time must be, byte for byte, the file `encodeAudio` makes
 * from the same samples held in memory, for every format, depth and rate.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { encodeAudio } from '../../src/audio/encodeAudio.js'
import { createStreamEncoder } from '../../src/audio/streamEncode.js'
import { WavTooLargeError } from '../../src/audio/wavEncode.js'

const require = createRequire(import.meta.url)
const MP3_WASM = readFileSync(require.resolve('wasm-media-encoders/wasm/mp3'))
const SR = 44100

function material(frames, channels) {
  let s = 5
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1
  return Array.from({ length: channels }, (_, c) => {
    const out = new Float32Array(frames)
    for (let i = 0; i < frames; i++) {
      const t = i / SR
      out[i] = 0.6 * Math.max(0, Math.sin(2 * Math.PI * 1.9 * t + c)) * Math.sin(2 * Math.PI * (210 + 90 * c) * t) + 0.02 * rnd()
    }
    // Past full scale and not a number: the encoders clamp and zero them.
    out[7] = 1.4
    out[8] = -1.3
    return out
  })
}

/** The streamed file: every push and finish joined, the header written over its start. */
async function streamed(data, settings, windowFrames) {
  const frames = data[0].length
  const encoder = await createStreamEncoder(settings, SR, data.length, frames, { wasm: MP3_WASM })
  const parts = []
  for (let at = 0; at < frames; at += windowFrames) {
    parts.push(encoder.push(data.map(ch => ch.subarray(at, Math.min(frames, at + windowFrames)))))
  }
  const { bytes, header } = encoder.finish()
  parts.push(bytes)
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  if (header) out.set(header, 0)
  return { bytes: out, mime: encoder.mime, patched: !!header }
}

function assertSameBytes(got, want, what) {
  assert.equal(got.length, want.length, `${what}: length`)
  for (let i = 0; i < want.length; i++) {
    if (got[i] !== want[i]) assert.fail(`${what}: byte ${i} is ${got[i]}, not ${want[i]}`)
  }
}

const CASES = [
  { format: 'wav', bitDepth: '16', sampleRate: SR, bitrate: 192 },
  { format: 'wav', bitDepth: '24', sampleRate: SR, bitrate: 192 },
  { format: 'wav', bitDepth: '32f', sampleRate: SR, bitrate: 192 },
  { format: 'wav', bitDepth: '16', sampleRate: 48000, bitrate: 192 },
  { format: 'wav', bitDepth: '32f', sampleRate: 22050, bitrate: 192 },
  { format: 'flac', bitDepth: '16', sampleRate: SR, bitrate: 192 },
  { format: 'flac', bitDepth: '24', sampleRate: 48000, bitrate: 192 },
  { format: 'mp3', bitDepth: '16', sampleRate: SR, bitrate: 192 },
  { format: 'mp3', bitDepth: '16', sampleRate: 48000, bitrate: 128 },
]

for (const settings of CASES) {
  const name = `${settings.format} ${settings.format === 'mp3' ? settings.bitrate + ' kbps' : settings.bitDepth} at ${settings.sampleRate}`
  test(`${name}: encoded in windows is encodeAudio's file, byte for byte`, async () => {
    for (const channels of [1, 2]) {
      const data = material(Math.round(2.37 * SR), channels)
      const want = await encodeAudio(data, SR, settings, { wasm: MP3_WASM })
      for (const windowFrames of [1000, 4096, 18432, 50001, 1 << 18]) {
        const got = await streamed(data, settings, windowFrames)
        assertSameBytes(got.bytes, want.bytes, `${name}, ${channels} ch, windows of ${windowFrames}`)
        assert.equal(got.mime, want.mime)
        assert.equal(got.patched, settings.format !== 'wav')
      }
    }
  })
}

test('a file shorter than one FLAC block, and one that ends on a block', async () => {
  const settings = { format: 'flac', bitDepth: '16', sampleRate: SR, bitrate: 192 }
  for (const frames of [900, 4096, 8192]) {
    const data = material(frames, 2)
    const want = await encodeAudio(data, SR, settings)
    assertSameBytes((await streamed(data, settings, 700)).bytes, want.bytes, `${frames} frames`)
  }
})

test('a WAV past the 4 GB limit is refused before anything is encoded', async () => {
  const settings = { format: 'wav', bitDepth: '32f', sampleRate: SR, bitrate: 192 }
  await assert.rejects(createStreamEncoder(settings, SR, 2, 600_000_000), WavTooLargeError)
})
