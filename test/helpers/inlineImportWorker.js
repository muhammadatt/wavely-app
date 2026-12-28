/**
 * The streamed import's worker, run in-process for tests: the same protocol
 * (src/audio/import/importServer.js) over two message ends, delivered a turn
 * of the event loop later as a real worker's would be.
 *
 *   importStreamed(file, { store, id, targetRate, createWorker: inlineImportWorker() })
 */
import { serveImport } from '../../src/audio/import/importServer.js'
import { serveResample } from '../../src/audio/import/resamplePool.js'

/** @param {object} [env]  stand-ins for the WebCodecs decoder: { Decoder, Chunk } */
export function inlineImportWorker(env = undefined) {
  return () => {
    let alive = true
    const later = fn => setTimeout(() => { if (alive) fn() }, 0)
    const worker = {
      onmessage: null,
      onerror: null,
      postMessage: msg => later(() => inside.onmessage?.({ data: msg })),
      terminate: () => { alive = false },
    }
    const inside = {
      onmessage: null,
      postMessage: msg => later(() => worker.onmessage?.({ data: msg })),
    }
    serveImport(inside, env)
    return worker
  }
}

/**
 * A resampling pool worker (src/audio/import/resamplePool.js) in-process.
 * `stats` counts what the workers were given; `fault` makes them misbehave:
 * 'create' (cannot be made), 'silent' (never answers), 'process' (fails on its first stretch).
 */
export function inlineResampleWorker(stats = {}, fault = null) {
  return () => {
    if (fault === 'create') throw new Error('no nested workers')
    stats.created = (stats.created ?? 0) + 1
    let alive = true
    const later = fn => setTimeout(() => { if (alive) fn() }, 0)
    const worker = {
      onmessage: null,
      onerror: null,
      postMessage: (msg) => {
        if (fault === 'silent') return
        if (msg.type === 'span') {
          stats.spans = (stats.spans ?? 0) + 1
          stats.frames = (stats.frames ?? 0) + (msg.j1 - msg.j0)
          if (fault === 'process') return later(() => worker.onmessage?.({ data: { type: 'error', message: 'boom' } }))
        }
        later(() => inside.onmessage?.({ data: msg }))
      },
      terminate: () => { alive = false; stats.terminated = (stats.terminated ?? 0) + 1 },
    }
    const inside = {
      onmessage: null,
      postMessage: msg => later(() => worker.onmessage?.({ data: msg })),
    }
    serveResample(inside)
    return worker
  }
}

/** A WAV file's bytes: interleaved samples in [-1, 1) as 16 / 24-bit PCM or 32-bit float. */
export function wavBytes(channels, sampleRate, { bits = 16, float = false, extensible = false, junk = 0 } = {}) {
  const frames = channels[0].length
  const bytesPer = bits / 8
  const dataBytes = frames * channels.length * bytesPer
  const fmtBytes = extensible ? 40 : 16
  const junkBytes = junk ? 8 + junk + (junk & 1) : 0
  const out = new Uint8Array(12 + junkBytes + 8 + fmtBytes + 8 + dataBytes)
  const v = new DataView(out.buffer)
  const tag = (at, t) => { for (let i = 0; i < 4; i++) out[at + i] = t.charCodeAt(i) }
  tag(0, 'RIFF'); v.setUint32(4, out.length - 8, true); tag(8, 'WAVE')
  let at = 12
  if (junk) { tag(at, 'LIST'); v.setUint32(at + 4, junk, true); at += junkBytes }
  tag(at, 'fmt '); v.setUint32(at + 4, fmtBytes, true)
  v.setUint16(at + 8, extensible ? 0xfffe : float ? 3 : 1, true)
  v.setUint16(at + 10, channels.length, true)
  v.setUint32(at + 12, sampleRate, true)
  v.setUint32(at + 16, sampleRate * channels.length * bytesPer, true)
  v.setUint16(at + 20, channels.length * bytesPer, true)
  v.setUint16(at + 22, bits, true)
  if (extensible) { v.setUint16(at + 24, 22, true); v.setUint16(at + 26, bits, true); v.setUint16(at + 32, float ? 3 : 1, true) }
  at += 8 + fmtBytes
  tag(at, 'data'); v.setUint32(at + 4, dataBytes, true)
  at += 8
  for (let i = 0; i < frames; i++) {
    for (const ch of channels) {
      const x = ch[i]
      if (float) v.setFloat32(at, x, true)
      else if (bits === 16) v.setInt16(at, Math.round(x * 32768), true)
      else if (bits === 24) { const n = Math.round(x * 8388608); out[at] = n & 255; out[at + 1] = (n >> 8) & 255; out[at + 2] = (n >> 16) & 255 }
      else if (bits === 32) v.setInt32(at, Math.round(x * 2147483648), true)
      else if (bits === 8) out[at] = Math.round(x * 128) + 128
      at += bytesPer
    }
  }
  return out
}

/** An AIFF (or AIFF-C `sowt` / `fl32`) file's bytes. */
export function aiffBytes(channels, sampleRate, { bits = 16, compression = null } = {}) {
  const frames = channels[0].length
  const bytesPer = compression === 'fl32' ? 4 : bits / 8
  const dataBytes = frames * channels.length * bytesPer
  const commBytes = compression ? 24 : 18
  const out = new Uint8Array(12 + 8 + commBytes + 8 + 8 + dataBytes)
  const v = new DataView(out.buffer)
  const tag = (at, t) => { for (let i = 0; i < 4; i++) out[at + i] = t.charCodeAt(i) }
  tag(0, 'FORM'); v.setUint32(4, out.length - 8); tag(8, compression ? 'AIFC' : 'AIFF')
  let at = 12
  tag(at, 'COMM'); v.setUint32(at + 4, commBytes)
  v.setUint16(at + 8, channels.length); v.setUint32(at + 10, frames); v.setUint16(at + 14, compression === 'fl32' ? 32 : bits)
  // The rate as an 80-bit extended: a whole number under 2^32.
  const exp = Math.floor(Math.log2(sampleRate))
  v.setUint16(at + 16, 16383 + exp); v.setUint32(at + 18, Math.round(sampleRate * 2 ** (31 - exp))); v.setUint32(at + 22, 0)
  if (compression) { tag(at + 26, compression); out[at + 30] = 0; out[at + 31] = 0 }
  at += 8 + commBytes
  tag(at, 'SSND'); v.setUint32(at + 4, 8 + dataBytes)
  at += 16
  const le = compression === 'sowt'
  for (let i = 0; i < frames; i++) {
    for (const ch of channels) {
      const x = ch[i]
      if (compression === 'fl32') v.setFloat32(at, x, false)
      else if (bits === 16) v.setInt16(at, Math.round(x * 32768), le)
      else if (bits === 24) { const n = Math.round(x * 8388608); out[at] = (n >> 16) & 255; out[at + 1] = (n >> 8) & 255; out[at + 2] = n & 255 }
      else if (bits === 8) v.setInt8(at, Math.round(x * 128))
      at += bytesPer
    }
  }
  return out
}

/**
 * What a decoder makes of `channels` stored as integer PCM at `bits`: 8 and
 * 16-bit samples are scaled asymmetrically (pcmStream.js), deeper ones by
 * 2^(bits − 1).
 */
export function asDecoded(channels, bits) {
  if (bits > 16) return channels
  const full = 2 ** (bits - 1)
  return channels.map(d => d.map((v) => {
    const n = Math.round(v * full)
    return n < 0 ? n / full : (n || 0) / (full - 1)
  }))
}

/** Samples on a 16-bit grid, so every PCM depth stores them exactly. */
export function testSignal(frames, channels = 2, seed = 7) {
  let x = seed
  return Array.from({ length: channels }, () => Float32Array.from({ length: frames }, () => {
    x = (x * 1664525 + 1013904223) >>> 0
    return (((x >>> 16) & 0xffff) - 32768) / 32768 * 0.9
  }).map(v => Math.round(v * 32768) / 32768))
}

/** A decoder's every block, joined per channel. */
export async function collect(decoder) {
  const parts = []
  for await (const block of decoder.blocks()) parts.push(block)
  const frames = parts.reduce((sum, p) => sum + p[0].length, 0)
  const out = Array.from({ length: decoder.channels }, () => new Float32Array(frames))
  let at = 0
  for (const p of parts) {
    p.forEach((d, c) => out[c].set(d, at))
    at += p[0].length
  }
  return out
}
