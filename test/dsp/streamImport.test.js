/**
 * The streaming decoders (docs/disk-backed-audio-stage-2.md, step 5): WAV,
 * AIFF and FLAC decoded a block at a time, the MP3 and MP4 demuxers, the
 * resampler fed in blocks, and the pipeline that turns any of them into store
 * chunks with a peak cache.
 *
 * The files in test/fixtures/import/ were made by ffmpeg (0.2 s of a tone and
 * pink noise, the right side phased). Each hash below is of the samples
 * ffmpeg itself decodes from that file: `scripts/import-check.mjs` compares
 * every format with the browser's decodeAudioData on fresh files.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

import { bytesReader, UnsupportedStreamError } from '../../src/audio/import/byteReader.js'
import { openPcm } from '../../src/audio/import/pcmStream.js'
import { openFlac } from '../../src/audio/import/flacStream.js'
import { openMp3, parseXing, MP3_DECODER_DELAY } from '../../src/audio/import/mp3Demux.js'
import { openMp4 } from '../../src/audio/import/mp4Demux.js'
import { openCoded } from '../../src/audio/import/codecStream.js'
import { openResamplePool, pooledResampler, resampleThreadsFor } from '../../src/audio/import/resamplePool.js'
import { importChunks, openStream, streamKind, PEAK_SAMPLES_PER_PX } from '../../src/audio/import/streamImport.js'
import { createResampler, resample, resampledLength } from '../../src/audio/dsp/resample.js'
import { encodeFlac } from '../../src/audio/flacEncode.js'
import { decodeWav } from '../../src/audio/wavDecode.js'
import { aiffBytes, asDecoded, collect, inlineResampleWorker, testSignal, wavBytes } from '../helpers/inlineImportWorker.js'
import { toIntSamples } from '../../src/audio/wavEncode.js'
import { int16ToFloat } from '../../src/audio/import/pcmStream.js'

const fixture = name => new Uint8Array(readFileSync(new URL(`../fixtures/import/${name}`, import.meta.url)))
const hashOf = (channels) => {
  const h = createHash('sha256')
  for (const c of channels) h.update(new Uint8Array(c.buffer, c.byteOffset, c.byteLength))
  return h.digest('hex').slice(0, 16)
}
/**
 * The hash of a decode as ffmpeg writes it: 16-bit samples over 32768 on both
 * sides of zero, where ours go over 32767 above it (pcmStream.js). The codes
 * are the same, and `toIntSamples` reads them back exactly.
 */
const ffmpegHash = (channels, bits) => hashOf(bits > 16
  ? channels
  : channels.map(d => Float32Array.from(toIntSamples(d, 16), v => v / 32768)))
const same = (a, b, what) => {
  assert.equal(a.length, b.length, `${what}: channels`)
  for (let c = 0; c < a.length; c++) assert.deepEqual(a[c], b[c], `${what}: channel ${c}`)
}

// ── The resampler in blocks ─────────────────────────────────────────────────

test('createResampler: fed in blocks of any size it is resample() of the whole, sample for sample', () => {
  let x = 3
  const rnd = () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 31 - 1 }
  for (const [from, to] of [[44100, 48000], [48000, 44100], [96000, 44100], [22050, 48000], [48000, 47999]]) {
    for (const n of [0, 1, 7, 3001]) {
      const input = Float32Array.from({ length: n }, rnd)
      const whole = resample(input, from, to)
      assert.equal(whole.length, resampledLength(n, from, to))
      const r = createResampler(from, to)
      const parts = []
      for (let i = 0; i < n;) {
        const m = 1 + Math.floor(Math.abs(rnd()) * 700)
        parts.push(r.process(input.subarray(i, i + m)))
        i += m
      }
      parts.push(r.flush())
      const joined = new Float32Array(parts.reduce((s, p) => s + p.length, 0))
      let at = 0
      for (const p of parts) { joined.set(p, at); at += p.length }
      assert.deepEqual(joined, whole, `${from} → ${to}, ${n} samples`)
    }
  }
  // The same rate is the input itself.
  const input = Float32Array.of(1, 2, 3)
  assert.equal(createResampler(48000, 48000).process(input), input)
})

test('createResampler: a tone comes through at its level, and one above the new Nyquist does not', () => {
  const tone = (f, rate, n) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * f * i / rate))
  const rms = (d) => { let s = 0; for (let i = 2000; i < d.length - 2000; i++) s += d[i] * d[i]; return Math.sqrt(s / (d.length - 4000)) }
  const through = resample(tone(1000, 44100, 44100), 44100, 48000)
  assert.ok(Math.abs(20 * Math.log10(rms(through) / (0.5 / Math.SQRT2))) < 0.01)
  const high = resample(tone(19000, 44100, 44100), 44100, 48000)
  assert.ok(Math.abs(20 * Math.log10(rms(high) / (0.5 / Math.SQRT2))) < 0.05, '19 kHz is still in the passband')
  const gone = resample(tone(30000, 96000, 96000), 96000, 44100)
  assert.ok(20 * Math.log10(rms(gone) / (0.5 / Math.SQRT2)) < -80, 'above the new Nyquist: removed, not folded back')
})

// ── WAV and AIFF ────────────────────────────────────────────────────────────

test('openPcm: every WAV and AIFF encoding, read a few bytes at a time, is the samples that were written', async () => {
  const signal = testSignal(5000, 2)
  const cases = [
    ['wav 16', wavBytes(signal, 44100, { bits: 16 }), 16],
    ['wav 24', wavBytes(signal, 48000, { bits: 24 }), 24],
    ['wav 32 int', wavBytes(signal, 44100, { bits: 32 }), 32],
    ['wav float', wavBytes(signal, 96000, { bits: 32, float: true }), 32],
    ['wav extensible, a LIST chunk of odd length first', wavBytes(signal, 44100, { bits: 24, extensible: true, junk: 33 }), 24],
    ['aiff 16', aiffBytes(signal, 44100, { bits: 16 }), 16],
    ['aiff 24', aiffBytes(signal, 48000, { bits: 24 }), 24],
    ['aifc sowt', aiffBytes(signal, 44100, { bits: 16, compression: 'sowt' }), 16],
    ['aifc fl32', aiffBytes(signal, 44100, { compression: 'fl32' }), 32],
  ]
  for (const [name, bytes, bits] of cases) {
    const pcm = await openPcm(bytesReader(bytes), { blockBytes: 1000 })
    assert.equal(pcm.channels, 2, name)
    assert.equal(pcm.frames, 5000, name)
    same(await collect(pcm), asDecoded(signal, bits), name)
  }
  // 8-bit: unsigned in WAV, on its own grid.
  const coarse = signal.map(d => d.map(v => Math.round(v * 128) / 128))
  same(await collect(await openPcm(bytesReader(wavBytes(coarse, 8000, { bits: 8 })))), asDecoded(coarse, 8), 'wav 8')
  // The rates come from the headers (AIFF's is an 80-bit float).
  assert.equal((await openPcm(bytesReader(cases[1][1]))).sampleRate, 48000)
  assert.equal((await openPcm(bytesReader(cases[6][1]))).sampleRate, 48000)
  // And what wavDecode.js makes of the same file.
  same(await collect(await openPcm(bytesReader(cases[1][1]))), decodeWav(cases[1][1].buffer).channels, 'against decodeWav')
})

test('16-bit audio opened and saved unchanged comes back bit for bit', async () => {
  // Every code, both signs: the decoder's scaling is the inverse of the
  // encoder's (wavEncode.js quantize: negative × 32768, positive × 32767).
  const codes = Int32Array.from({ length: 65536 }, (_, i) => i - 32768)
  const floats = Float32Array.from(codes, int16ToFloat)
  assert.deepEqual(toIntSamples(floats, 16), codes)
  // Through a file.
  const signal = testSignal(4000, 1)
  const decoded = await collect(await openPcm(bytesReader(wavBytes(signal, 44100, { bits: 16 }))))
  assert.deepEqual(toIntSamples(decoded[0], 16), Int32Array.from(signal[0], v => Math.round(v * 32768)))
  // And through FLAC: what the encoder stored is what comes back.
  const flac = await collect(await openFlac(bytesReader(encodeFlac(decoded, 44100, { bits: 16 }))))
  same(flac, decoded, 'flac round trip')
})

test('openPcm: a data size left open by a streaming writer reads to the end; a cut file gives what it holds', async () => {
  const signal = testSignal(3000, 1)
  const bytes = wavBytes(signal, 44100, { bits: 16 })
  const open = bytes.slice()
  new DataView(open.buffer).setUint32(40, 0xffffffff, true)
  same(await collect(await openPcm(bytesReader(open))), asDecoded(signal, 16), 'size 0xFFFFFFFF')
  const cut = bytes.slice(0, 44 + 2 * 1001 + 1)
  const got = await collect(await openPcm(bytesReader(cut)))
  assert.equal(got[0].length, 1001)
  assert.deepEqual(got[0], asDecoded(signal, 16)[0].subarray(0, 1001))
  // Not PCM: the caller decodes it the old way.
  const adpcm = bytes.slice()
  new DataView(adpcm.buffer).setUint16(20, 2, true)
  await assert.rejects(openPcm(bytesReader(adpcm)), UnsupportedStreamError)
  await assert.rejects(openPcm(bytesReader(new Uint8Array(40))), UnsupportedStreamError)
})

// ── FLAC ────────────────────────────────────────────────────────────────────

test('openFlac: ffmpeg\'s files (LPC, mid/side, 16 and 24-bit, a small block size) decode to ffmpeg\'s samples', async () => {
  for (const [name, channels, bits, hash] of [
    ['stereo16.flac', 2, 16, 'e4e44a9a15f7387a'],
    ['stereo24.flac', 2, 24, '18afc2ec60b0f64b'],
    ['mono16.flac', 1, 16, 'fb05576dd50cf923'],
  ]) {
    const flac = await openFlac(bytesReader(fixture(name)))
    assert.deepEqual([flac.sampleRate, flac.channels, flac.frames], [44100, channels, 8820], name)
    assert.equal(ffmpegHash(await collect(flac), bits), hash, name)
  }
  // The 16 and 24-bit files hold the same audio to 16 bits.
  const a = await collect(await openFlac(bytesReader(fixture('stereo16.flac'))))
  const b = await collect(await openFlac(bytesReader(fixture('stereo24.flac'))))
  for (let i = 0; i < a[0].length; i += 97) assert.ok(Math.abs(a[0][i] - b[0][i]) <= 1 / 32768)
})

test('openFlac: our own encoder\'s files, and an ID3 tag in front', async () => {
  const signal = testSignal(10000, 2)
  for (const bits of [16, 24]) {
    const bytes = encodeFlac(signal, 48000, { bits })
    const flac = await openFlac(bytesReader(bytes))
    assert.deepEqual([flac.sampleRate, flac.channels, flac.bits, flac.frames], [48000, 2, bits, 10000])
    // What the encoder stored (its own quantizing), as a decoder reads it.
    const stored = signal.map(d => Float32Array.from(toIntSamples(d, bits), v => (bits === 16 ? int16ToFloat(v) : v / 8388608)))
    same(await collect(flac), stored, `${bits}-bit`)
  }
  // Silence is constant subframes.
  const quiet = [new Float32Array(9000), testSignal(9000, 1)[0]]
  same(await collect(await openFlac(bytesReader(encodeFlac(quiet, 44100, { bits: 16 })))), quiet.map(d => Float32Array.from(toIntSamples(d, 16), int16ToFloat)), 'silence beside noise')
  const tagged = new Uint8Array(10 + 300 + fixture('mono16.flac').length)
  tagged.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 2, 44]) // "ID3", size 300 as syncsafe
  tagged.set(fixture('mono16.flac'), 310)
  assert.equal(ffmpegHash(await collect(await openFlac(bytesReader(tagged))), 16), 'fb05576dd50cf923')
  await assert.rejects(openFlac(bytesReader(new Uint8Array(100))), UnsupportedStreamError)
})

test('openFlac: a frame that straddles the end of what was read is finished from the next read', async () => {
  const bytes = fixture('stereo24.flac')
  // 700 bytes at a time: every frame (about 30 kB) is longer than that.
  assert.equal(hashOf(await collect(await openFlac(bytesReader(bytes), { windowBytes: 700 }))), '18afc2ec60b0f64b')
  // Cut mid-frame: the frames before it survive.
  const cut = await collect(await openFlac(bytesReader(bytes.slice(0, bytes.length - 2000))))
  const whole = await collect(await openFlac(bytesReader(bytes)))
  assert.ok(cut[0].length > 0 && cut[0].length < whole[0].length)
  assert.deepEqual(cut[0], whole[0].subarray(0, cut[0].length))
})

// ── MP3 and MP4: packets, and what to trim ──────────────────────────────────

async function packetsOf(demux) {
  const h = createHash('sha256')
  let count = 0
  let last = -1
  for await (const p of demux.packets()) {
    h.update(p.data)
    assert.ok(p.timestamp > last, 'timestamps rise')
    last = p.timestamp
    count++
  }
  return { count, hash: h.digest('hex').slice(0, 16) }
}

test('openMp3: frames after the tag and the Xing header; the delay and padding to trim come from the LAME fields', async () => {
  const tagged = await openMp3(bytesReader(fixture('tagged.mp3')), { windowBytes: 500 })
  assert.deepEqual([tagged.codec, tagged.sampleRate, tagged.channels, tagged.samplesPerFrame], ['mp3', 44100, 2, 1152])
  // LAME's 576 samples of delay and the decoder's 529.
  assert.equal(tagged.skip, 576 + MP3_DECODER_DELAY)
  assert.equal(tagged.frames, 8820, 'the length that was encoded')
  assert.deepEqual(await packetsOf(tagged), { count: 9, hash: '9da7da15fc76976f' })
  // No Xing header: nothing is known, so nothing is trimmed (as ffmpeg does).
  const bare = await openMp3(bytesReader(fixture('bare.mp3')))
  assert.deepEqual([bare.skip, bare.frames], [0, null])
  assert.deepEqual(await packetsOf(bare), { count: 9, hash: '9da7da15fc76976f' }, 'the same audio frames')
  assert.ok(Math.abs(bare.estimatedFrames - 9 * 1152) < 1152)
  // Junk after the last frame (an ID3v1 tag) is not a frame.
  const trailing = new Uint8Array(fixture('bare.mp3').length + 128)
  trailing.set(fixture('bare.mp3'))
  trailing.set([0x54, 0x41, 0x47], fixture('bare.mp3').length)
  assert.equal((await packetsOf(await openMp3(bytesReader(trailing)))).count, 9)
  await assert.rejects(openMp3(bytesReader(new Uint8Array(5000))), UnsupportedStreamError)
  assert.equal(parseXing(new Uint8Array(40), { version: 3, channels: 2 }), null)
})

test('openMp4: the AAC track\'s packets wherever moov sits; priming and length from the edit list', async () => {
  for (const name of ['aac.m4a', 'aac-faststart.m4a']) {
    const m4a = await openMp4(bytesReader(fixture(name)), { batchBytes: 900 })
    assert.deepEqual([m4a.codec, m4a.sampleRate, m4a.channels, m4a.timescale], ['mp4a.40.2', 44100, 2, 44100], name)
    assert.deepEqual([...m4a.description], [18, 16, 86, 229, 0], 'the AudioSpecificConfig')
    assert.deepEqual([m4a.skip, m4a.frames], [1024, 8820], name)
    assert.deepEqual(await packetsOf(m4a), { count: 10, hash: '7965295829a46467' }, name)
  }
  await assert.rejects(openMp4(bytesReader(fixture('bare.mp3'))), UnsupportedStreamError)
})

// A stand-in AudioDecoder: every packet decodes to `perPacket` frames whose
// values count up, so a trim is visible in what comes out.
function fakeCodec({ perPacket, supported = true, outRate = null, outChannels = null }) {
  class Chunk { constructor(init) { Object.assign(this, init) } }
  class Decoder {
    static async isConfigSupported() { return { supported } }
    constructor({ output }) { this.output = output; this.state = 'unconfigured'; this.decodeQueueSize = 0; this.n = 0 }
    configure(config) { this.config = config; this.state = 'configured' }
    decode() {
      const start = this.n
      this.n += perPacket
      const channels = outChannels ?? this.config.numberOfChannels
      this.decodeQueueSize++
      queueMicrotask(() => {
        this.decodeQueueSize--
        this.output({
          numberOfFrames: perPacket, numberOfChannels: channels, sampleRate: outRate ?? this.config.sampleRate,
          copyTo: (plane, { planeIndex }) => { for (let i = 0; i < perPacket; i++) plane[i] = start + i + planeIndex / 10 },
          close() {},
        })
        this.ondequeue?.()
      })
    }
    async flush() { await new Promise(r => setTimeout(r, 0)) }
    close() { this.state = 'closed' }
  }
  return { Decoder, Chunk }
}

test('openCoded: the decoder\'s output is trimmed to the audio that was encoded', async () => {
  const mp3 = await openCoded(bytesReader(fixture('tagged.mp3')), 'mp3', fakeCodec({ perPacket: 1152 }))
  assert.deepEqual([mp3.sampleRate, mp3.channels, mp3.frames], [44100, 2, 8820])
  const got = await collect(mp3)
  assert.equal(got[0].length, 8820)
  assert.equal(got[0][0], 1105, 'starts after the encoder and decoder delay')
  assert.equal(got[0][8819], 1105 + 8819)
  assert.ok(Math.abs(got[1][0] - 1105.1) < 1e-3, 'channels kept apart')

  const bare = await collect(await openCoded(bytesReader(fixture('bare.mp3')), 'mp3', fakeCodec({ perPacket: 1152 })))
  assert.equal(bare[0].length, 9 * 1152, 'untagged: everything the decoder gives')

  const m4a = await openCoded(bytesReader(fixture('aac.m4a')), 'mp4', fakeCodec({ perPacket: 1024 }))
  const aac = await collect(m4a)
  assert.equal(aac[0].length, 8820)
  assert.equal(aac[0][0], 1024, 'the priming packet is dropped')

  // HE-AAC: the decoder plays at twice the header's rate, and the trim scales.
  const he = await openCoded(bytesReader(fixture('aac.m4a')), 'mp4', fakeCodec({ perPacket: 2048, outRate: 88200 }))
  assert.deepEqual([he.sampleRate, he.frames], [88200, 17640])
  const heOut = await collect(he)
  assert.deepEqual([heOut[0].length, heOut[0][0]], [17640, 2048])
})

test('openCoded: no AudioDecoder, or one that does not take the codec, is "unsupported"', async () => {
  const reader = () => bytesReader(fixture('tagged.mp3'))
  await assert.rejects(openCoded(reader(), 'mp3', { Decoder: undefined, Chunk: undefined }), UnsupportedStreamError)
  await assert.rejects(openCoded(reader(), 'mp3', fakeCodec({ perPacket: 1152, supported: false })), UnsupportedStreamError)
})

// ── The pipeline ────────────────────────────────────────────────────────────

test('streamKind: by the first bytes, the name only when they say nothing', () => {
  const head = bytes => new Uint8Array(bytes).subarray(0, 16)
  assert.equal(streamKind('a.wav', head(wavBytes(testSignal(4, 1), 44100))), 'pcm')
  assert.equal(streamKind('a.bin', head(aiffBytes(testSignal(4, 1), 44100))), 'pcm')
  assert.equal(streamKind('a.wav', head(fixture('stereo16.flac'))), 'flac', 'a FLAC named .wav')
  assert.equal(streamKind('a.m4a', head(fixture('aac.m4a'))), 'mp4')
  assert.equal(streamKind('a.mp3', head(fixture('tagged.mp3'))), 'mp3')
  assert.equal(streamKind('a.dat', head(fixture('bare.mp3'))), 'mp3')
  assert.equal(streamKind('a.ogg', Uint8Array.from('OggS\0\0\0\0\0\0\0\0\0\0\0\0', c => c.charCodeAt(0))), null)
})

test('importChunks: store chunks of exactly chunkFrames, the last one short, and a peak cache of what was stored', async () => {
  const signal = testSignal(10000, 2)
  const chunks = []
  const progress = []
  const decoder = await openStream(bytesReader(wavBytes(signal, 44100, { bits: 16 })), 'pcm')
  const result = await importChunks(decoder, {
    targetRate: 44100, chunkFrames: 4096, onProgress: f => progress.push(f),
    onChunk: async (c) => { await new Promise(r => setTimeout(r, 0)); chunks.push(c) },
  })
  assert.deepEqual(chunks.map(c => c.index), [0, 1, 2])
  assert.deepEqual(chunks.map(c => c.channels[0].length), [4096, 4096, 10000 - 8192])
  assert.deepEqual([result.length, result.sampleRate, result.channels, result.sourceRate], [10000, 44100, 2, 44100])
  for (let c = 0; c < 2; c++) {
    const joined = new Float32Array(10000)
    chunks.forEach((ch, n) => joined.set(ch.channels[c], n * 4096))
    const stored = asDecoded(signal, 16)[c]
    assert.deepEqual(joined, stored)
    // Min and max per 256 samples, as the peak worker makes them.
    const peaks = result.peaks.channels[c]
    assert.equal(result.peaks.samplesPerPx, PEAK_SAMPLES_PER_PX)
    assert.equal(peaks.length, Math.ceil(10000 / 256) * 2)
    for (let k = 0; k < peaks.length / 2; k++) {
      const part = stored.subarray(k * 256, (k + 1) * 256)
      assert.equal(peaks[k * 2], Math.fround(Math.min(1, ...part)))
      assert.equal(peaks[k * 2 + 1], Math.fround(Math.max(-1, ...part)))
    }
  }
  assert.ok(progress.length > 0 && progress.at(-1) === 1)
})

test('importChunks: at another rate the chunks are resample() of the whole file', async () => {
  const signal = testSignal(20000, 2)
  const chunks = []
  const decoder = await openStream(bytesReader(wavBytes(signal, 44100, { bits: 24 })), 'pcm')
  const result = await importChunks(decoder, { targetRate: 48000, chunkFrames: 5000, onChunk: c => chunks.push(c) })
  assert.equal(result.length, resampledLength(20000, 44100, 48000))
  assert.equal(result.sourceRate, 44100)
  for (let c = 0; c < 2; c++) {
    const joined = new Float32Array(result.length)
    chunks.forEach((ch, n) => joined.set(ch.channels[c], n * 5000))
    assert.deepEqual(joined, resample(signal[c], 44100, 48000))
  }
})

test('importChunks: with a resampling pool the chunks are the same samples, all of them made there', async () => {
  for (const [channels, threads, batchFrames] of [[1, 3, 7000], [2, 2, 4096], [2, 5, 20000], [3, 4, 1 << 17]]) {
    const signal = testSignal(60000, channels)
    const run = async (createResampleWorker) => {
      const chunks = []
      const decoder = await openStream(bytesReader(wavBytes(signal, 44100, { bits: 24 })), 'pcm')
      const result = await importChunks(decoder, {
        targetRate: 48000, chunkFrames: 5000, onChunk: c => chunks.push(c), createResampleWorker, resampleThreads: threads, batchFrames,
      })
      return { result, chunks }
    }
    const alone = await run(null)
    const stats = {}
    const helped = await run(inlineResampleWorker(stats))
    assert.equal(alone.result.resampleThreads, 1)
    assert.equal(helped.result.resampleThreads, threads)
    assert.equal(stats.created, threads)
    assert.equal(stats.terminated, threads)
    assert.equal(stats.frames, helped.result.length * channels)
    assert.equal(helped.result.length, alone.result.length)
    assert.equal(helped.chunks.length, alone.chunks.length)
    helped.chunks.forEach((ch, n) => same(ch.channels, alone.chunks[n].channels, `chunk ${n}`))
    same(helped.result.peaks.channels, alone.result.peaks.channels, 'peaks')
    for (let c = 0; c < channels; c++) {
      const joined = new Float32Array(helped.result.length)
      helped.chunks.forEach((ch, n) => joined.set(ch.channels[c], n * 5000))
      assert.deepEqual(joined, resample(signal[c], 44100, 48000))
    }
  }
})

test('pooledResampler: any ratio, any batch sizes, any number of workers, it is resample() of the whole', async () => {
  for (const [from, to] of [[44100, 48000], [48000, 44100], [96000, 44100], [22050, 48000], [44100, 47999]]) {
    for (const threads of [1, 3]) {
      const signal = testSignal(30000, 2, from + threads)
      const pool = await openResamplePool(inlineResampleWorker(), { fromRate: from, toRate: to, threads })
      const r = pooledResampler(pool, from, to, 2)
      const outs = []
      let at = 0
      for (const n of [1, 5, 900, 12000, 3, 17091]) {
        // Not awaited in turn: the stream's state moves on at the call.
        outs.push(r.process(signal.map(d => d.subarray(at, at + n))))
        at += n
      }
      outs.push(r.flush())
      const parts = await Promise.all(outs)
      pool.close()
      for (let c = 0; c < 2; c++) {
        const want = resample(signal[c], from, to)
        const got = new Float32Array(parts.reduce((n, p) => n + p[c].length, 0))
        let o = 0
        for (const p of parts) { got.set(p[c], o); o += p[c].length }
        assert.deepEqual(got, want, `${from} → ${to}, ${threads} workers, channel ${c}`)
      }
    }
  }
})

test('resampleThreadsFor: leaves the import worker and the page a core each', () => {
  assert.equal(resampleThreadsFor(1), 1)
  assert.equal(resampleThreadsFor(2), 2)
  assert.equal(resampleThreadsFor(4), 2)
  assert.equal(resampleThreadsFor(8), 6)
  assert.equal(resampleThreadsFor(32), 8)
  assert.equal(resampleThreadsFor(undefined), 1)
})

test('importChunks: no pool is started at the file\'s own rate, or when one thread is asked for', async () => {
  const stats = {}
  const sameRate = await openStream(bytesReader(wavBytes(testSignal(9000, 2), 44100)), 'pcm')
  await importChunks(sameRate, { targetRate: 44100, chunkFrames: 5000, onChunk() {}, createResampleWorker: inlineResampleWorker(stats) })
  const one = await openStream(bytesReader(wavBytes(testSignal(9000, 2), 44100)), 'pcm')
  await importChunks(one, { targetRate: 48000, chunkFrames: 5000, onChunk() {}, createResampleWorker: inlineResampleWorker(stats), resampleThreads: 1 })
  assert.equal(stats.created ?? 0, 0)
})

test('importChunks: workers that cannot start are done without; one that fails part way fails the import, and all are closed', async () => {
  const signal = testSignal(200000, 2)
  const open = () => openStream(bytesReader(wavBytes(signal, 44100)), 'pcm')
  const expected = signal.map(d => resample(asDecoded([d], 16)[0], 44100, 48000))
  for (const fault of ['create', 'silent']) {
    const chunks = []
    assert.equal(await openResamplePool(inlineResampleWorker({}, fault), { fromRate: 44100, toRate: 48000, threads: 2, timeoutMs: 30 }), null)
    const create = inlineResampleWorker({}, 'create')
    const result = await importChunks(await open(), { targetRate: 48000, chunkFrames: 1 << 20, onChunk: c => chunks.push(c), createResampleWorker: create })
    assert.equal(result.length, expected[0].length)
    assert.equal(result.resampleThreads, 1)
    same(chunks[0].channels, expected, fault)
  }
  const stats = {}
  await assert.rejects(importChunks(await open(), {
    targetRate: 48000, chunkFrames: 5000, onChunk() {}, createResampleWorker: inlineResampleWorker(stats, 'process'), resampleThreads: 3,
  }), /resampling helper failed: boom/)
  assert.equal(stats.terminated, 3)
})

test('importChunks: cancelled part way it stops; an empty file is an error', async () => {
  const decoder = await openStream(bytesReader(wavBytes(testSignal(3000000, 1), 44100)), 'pcm')
  const signal = { aborted: false }
  let chunks = 0
  await assert.rejects(importChunks(decoder, {
    targetRate: 44100, chunkFrames: 100000, signal, onChunk: () => { if (++chunks === 2) signal.aborted = true },
  }), { name: 'AbortError' })
  assert.ok(chunks < 30)
  const empty = await openStream(bytesReader(wavBytes([new Float32Array(0)], 44100)), 'pcm')
  await assert.rejects(importChunks(empty, { targetRate: 44100, chunkFrames: 1000, onChunk() {} }), /no audio/)
})
