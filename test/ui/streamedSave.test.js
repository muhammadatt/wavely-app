/**
 * Streaming Save, Export and server upload (docs/disk-backed-audio-stage-2.md,
 * step 7): a timeline too long to hold in memory is read a window at a time
 * from a store on a fake disk, encoded by the encode worker's streaming
 * encoder (run in-process) and written to an output file on that disk. The
 * file must be the one today's whole-file encode makes from the same region,
 * byte for byte.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'

globalThis.__wavelyTestChunkFrames = 1000
const SR = 32000
const WINDOW = 4096
const require = createRequire(import.meta.url)
const MP3_WASM = readFileSync(require.resolve('wasm-media-encoders/wasm/mp3'))

const { openSpillStore, SPILL_ROOT } = await import('../../src/platform/spillStore.js')
const { readRegion } = await import('../../src/audio/regionAudio.js')
const { setRenderedSourceHost, isRenderedSource } = await import('../../src/audio/renderedSource.js')
const { encodeRegionToFile } = await import('../../src/audio/streamedSave.js')
const { serveStreamEncoder } = await import('../../src/audio/streamEncode.js')
const { encodeAudio } = await import('../../src/audio/encodeAudio.js')
const { createZip, blobCrc32 } = await import('../../src/audio/zip.js')
const { blendDenoisedStream } = await import('../../src/audio/streamedDenoise.js')
const { decodeWav } = await import('../../src/audio/wavDecode.js')
const { blendDryWet } = await import('../../src/audio/noiseReductionParams.js')
const { encodeWav } = await import('../../src/audio/wavEncode.js')

/** workers/encodeWorker.js's streaming side, in-process, a turn of the event loop apart as a worker's messages are. */
function inlineEncodeWorker(stats = { made: 0, alive: 0 }) {
  return () => {
    stats.made++
    stats.alive++
    let alive = true
    const later = fn => setTimeout(() => { if (alive) fn() }, 0)
    const worker = {
      onmessage: null,
      onerror: null,
      postMessage: msg => later(() => inside.onmessage?.({ data: msg })),
      terminate: () => { if (alive) stats.alive--; alive = false },
    }
    const inside = { onmessage: null, postMessage: msg => later(() => worker.onmessage?.({ data: msg })) }
    serveStreamEncoder(inside, { wasm: MP3_WASM })
    return worker
  }
}

async function withTimeline(fn, { channels = 2 } = {}) {
  const origin = createFakeOrigin()
  const tab = origin.openTab()
  const prevBuffer = globalThis.AudioBuffer
  globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
  try {
    await withChunkedStore(1000, async (store) => {
      const disk = await openSpillStore({ sessionId: 'save', nav: tab.nav, createWorker: tab.createWorker })
      store.attachDisk(disk)
      const prevHost = setRenderedSourceHost({ remove: id => store.delete(id) })
      try {
        store.put('a', fakeAudioBuffer(9 * SR, channels, SR, (c, i) => 0.5 * Math.sin(i * 0.031 + c) * Math.sin(i * 0.0004) + (i === 77 ? 0.9 : 0)))
        store.put('b', fakeAudioBuffer(3 * SR, channels, SR, (c, i) => 0.3 * Math.sin(i * 0.11 + c)))
        const segments = [
          { id: 's1', sourceBufferId: 'a', sourceStart: 1, sourceEnd: 4.25, outputStart: 0 },
          { id: 's2', sourceBufferId: null, duration: 0.5, outputStart: 3.25 },
          { id: 's3', sourceBufferId: 'b', sourceStart: 0.5, sourceEnd: 2.5, outputStart: 3.75 },
          { id: 's4', sourceBufferId: 'a', sourceStart: 4.25, sourceEnd: 8, outputStart: 5.75 },
        ]
        await fn({ store, disk, origin, segments, channels, duration: 9.5 })
      } finally {
        setRenderedSourceHost(prevHost)
      }
    })
  } finally {
    globalThis.AudioBuffer = prevBuffer
    tab.close()
  }
}

/** The output files this tab's disk holds. */
function outputs(origin) {
  const dir = origin.fileAt(SPILL_ROOT, 'save')
  return [...dir.children.keys()].filter(name => name.startsWith('out-'))
}

function assertSameBytes(got, want, what) {
  assert.equal(got.length, want.length, `${what}: length`)
  for (let i = 0; i < want.length; i++) {
    if (got[i] !== want[i]) assert.fail(`${what}: byte ${i} is ${got[i]}, not ${want[i]}`)
  }
}

const SETTINGS = [
  { format: 'wav', bitDepth: '16', sampleRate: SR, bitrate: 192 },
  { format: 'wav', bitDepth: '32f', sampleRate: 44100, bitrate: 192 },
  { format: 'flac', bitDepth: '24', sampleRate: SR, bitrate: 192 },
  { format: 'mp3', bitDepth: '16', sampleRate: 44100, bitrate: 192 },
]

for (const settings of SETTINGS) {
  test(`a streamed Save as ${settings.format} ${settings.bitDepth} at ${settings.sampleRate} is today's file, byte for byte`, async () => {
    for (const channels of [1, 2]) {
      await withTimeline(async ({ disk, origin, segments, duration }) => {
        let n = 0
        const stats = { made: 0, alive: 0 }
        const progress = []
        const file = await encodeRegionToFile(segments, 0, duration, SR, channels, {
          settings,
          createWorker: inlineEncodeWorker(stats),
          openOutput: () => disk.output(`t${n++}`),
          windowFrames: WINDOW,
          onProgress: (stage, fraction) => progress.push(fraction),
        })
        const want = await encodeAudio(await readRegion(segments, 0, duration, SR, channels), SR, settings, { wasm: MP3_WASM })
        assertSameBytes(new Uint8Array(await file.blob.arrayBuffer()), want.bytes, `${channels} ch`)
        assert.equal(file.mime, want.mime)
        assert.equal(file.blob.type, want.mime, 'the Blob carries the type a download or an upload reads')
        assert.equal(file.size, want.bytes.length)
        assert.equal(progress.at(-1), 1)
        assert.ok(progress.every((f, i) => i === 0 || f >= progress[i - 1]), 'progress only moves forward')
        assert.equal(stats.alive, 0, 'the worker is let go')
        assert.deepEqual(outputs(origin), ['out-t0'])
        await file.dispose()
        assert.deepEqual(outputs(origin), [], 'dispose removes the copy on disk')
      }, { channels })
    }
  })
}

test('a failed or cancelled streamed Save leaves no file and no worker', async () => {
  await withTimeline(async ({ disk, origin, segments, duration, channels }) => {
    const stats = { made: 0, alive: 0 }
    const base = { createWorker: inlineEncodeWorker(stats), openOutput: () => disk.output('x'), windowFrames: WINDOW }

    // Cancelled part way.
    const abort = new AbortController()
    await assert.rejects(encodeRegionToFile(segments, 0, duration, SR, channels, {
      ...base, settings: SETTINGS[0], signal: abort.signal,
      onProgress: (stage, fraction) => { if (fraction > 0.3) abort.abort() },
    }), { name: 'AbortError' })
    assert.deepEqual(outputs(origin), [])

    // The encoder refuses the settings: nothing was opened.
    let opened = 0
    await assert.rejects(encodeRegionToFile(segments, 0, duration, SR, channels, {
      ...base, settings: { format: 'mp3', bitDepth: '16', sampleRate: SR, bitrate: 191 },
      openOutput: () => { opened++; return disk.output('y') },
    }), /bitrate/)
    assert.equal(opened, 0)

    // The disk fills while it writes.
    origin.quotaBytes = origin.usedBytes + 20_000
    await assert.rejects(encodeRegionToFile(segments, 0, duration, SR, channels, { ...base, settings: SETTINGS[0] }), { name: 'QuotaExceededError' })
    assert.deepEqual(outputs(origin), [])
    assert.equal(stats.alive, 0)
  })
})

test('a zip takes a file on disk by its Blob and CRC, and is the same archive', async () => {
  const data = new Uint8Array(300_000).map((_, i) => (i * 31 + (i >> 8)) & 0xff)
  const small = new Uint8Array([1, 2, 3, 4, 5])
  const blob = new Blob([data])
  const read = async z => new Uint8Array(await z.arrayBuffer())
  const whole = await read(createZip([{ name: 'a.wav', data }, { name: 'b.wav', data: small }]))
  const mixed = await read(createZip([{ name: 'a.wav', blob, crc: await blobCrc32(blob) }, { name: 'b.wav', data: small }]))
  assert.equal(mixed.length, whole.length)
  // Everything but the DOS time and date (two zips made a moment apart may differ there).
  const view = b => new DataView(b.buffer)
  assert.equal(view(mixed).getUint32(14, true), view(whole).getUint32(14, true), 'CRC-32')
  assert.equal(view(mixed).getUint32(18, true), data.length)
  assertSameBytes(mixed.subarray(30, 30 + 5 + data.length), whole.subarray(30, 30 + 5 + data.length), 'name and data')
})

test('Noise Reduction blended a window at a time is the in-memory blend', async () => {
  await withTimeline(async ({ store, segments, channels }) => {
    const [start, end] = [0.4, 8.9]
    const dry = await readRegion(segments, start, end, SR, channels)
    const frames = dry[0].length
    const cases = [
      { label: 'same length', wetFrames: frames, wetChannels: 2, mix: 1 },
      { label: 'shorter, mono', wetFrames: frames - 5000, wetChannels: 1, mix: 0.4 },
      { label: 'longer', wetFrames: frames + 3000, wetChannels: 2, mix: 0.75 },
      { label: 'shorter at full mix', wetFrames: frames - 777, wetChannels: 2, mix: 1 },
    ]
    for (const { label, wetFrames, wetChannels, mix } of cases) {
      const wet = Array.from({ length: wetChannels }, (_, c) => Float32Array.from({ length: wetFrames }, (_, i) => 0.2 * Math.sin(i * 0.05 + c)))
      // As the server writes it: float WAV at the upload's rate.
      const blob = new Blob([encodeWav(wet, SR, wetChannels, { bits: 32, float: true })])
      const await_bytes = await blob.arrayBuffer()
      // What api/noiseReduction.js does with it in memory (`denoisedFromBlob`): decode, fit to what was sent.
      const fitted = dry.map((d, ch) => {
        const w = decodeWav(await_bytes).channels[ch] ?? decodeWav(await_bytes).channels[0]
        const out = new Float32Array(d.length)
        out.set(w.length > d.length ? w.subarray(0, d.length) : w)
        return out
      })
      const want = blendDryWet(dry, fitted, mix)
      const rendered = await blendDenoisedStream(segments, start, end, SR, channels, blob, mix, { windowFrames: WINDOW })
      assert.ok(isRenderedSource(rendered))
      assert.equal(rendered.length, frames, label)
      for (let c = 0; c < channels; c++) {
        assert.deepEqual(await store.read(rendered.id, c, 0, frames), want[c], `${label}, channel ${c}`)
      }
      store.delete(rendered.id)
    }
    const wrongRate = new Blob([encodeWav([new Float32Array(10)], 8000, 1, { bits: 32, float: true })])
    await assert.rejects(blendDenoisedStream(segments, start, end, SR, channels, wrongRate, 1), /8000 Hz/)
  })
})

test('the voice-detection upload streamed as mono 16 kHz is the mean of the channels, encoded the same way', async () => {
  const { meanOfChannels } = await import('../../src/audio/streamedSave.js')
  const settings = { format: 'wav', bitDepth: '16', sampleRate: 16000, bitrate: 0 }
  for (const channels of [1, 2]) {
    await withTimeline(async ({ disk, segments, duration }) => {
      const file = await encodeRegionToFile(segments, 0, duration, SR, channels, {
        settings, mono: true,
        createWorker: inlineEncodeWorker(),
        openOutput: () => disk.output('vad'),
        windowFrames: WINDOW,
      })
      const mean = meanOfChannels(await readRegion(segments, 0, duration, SR, channels))
      const want = await encodeAudio([mean], SR, settings, {})
      assertSameBytes(new Uint8Array(await file.blob.arrayBuffer()), want.bytes, `${channels} ch`)
      const decoded = decodeWav(await file.blob.arrayBuffer())
      assert.equal(decoded.channels.length, 1)
      assert.equal(decoded.sampleRate, 16000)
      await file.dispose()
    }, { channels })
  }
})

test('a source already in the store stands as a rendered source until it is committed or discarded', async () => {
  const { renderedFromStored, isPendingRendered, adoptRendered, discardRendered } = await import('../../src/audio/renderedSource.js')
  await withTimeline(async ({ store }) => {
    const a = renderedFromStored({ id: 'a', length: 9 * SR, sampleRate: SR, channels: 2, peaks: { samplesPerPx: 256, channels: [] } })
    assert.ok(isRenderedSource(a))
    assert.equal(a.numberOfChannels, 2)
    assert.equal(a.duration, 9)
    assert.throws(() => a.getChannelData(0), /no samples in memory/)
    assert.ok(isPendingRendered('a'))
    adoptRendered(a)
    assert.ok(!isPendingRendered('a'))
    discardRendered(a)
    assert.ok(store.has('a'), 'a committed source is not deleted by a late discard')

    const b = renderedFromStored({ id: 'b', length: 3 * SR, sampleRate: SR, channels: 2 })
    discardRendered(b)
    assert.ok(!store.has('b'), 'one never committed is deleted')
  })
})

/**
 * A file handle as the File System Access API behaves: a writable works on a
 * swap copy, which replaces the file only at close; abort throws it away.
 */
function fakeFileHandle(initial = new Uint8Array(0)) {
  const handle = {
    bytes: initial,
    opened: 0,
    async createWritable() {
      handle.opened++
      let swap = new Uint8Array(0)
      let open = true
      return {
        async write({ type, position, data }) {
          assert.ok(open, 'written after close')
          assert.equal(type, 'write')
          if (handle.failAt != null && position >= handle.failAt) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' })
          if (position + data.length > swap.length) {
            const grown = new Uint8Array(position + data.length)
            grown.set(swap)
            swap = grown
          }
          swap.set(data, position)
        },
        async close() { open = false; handle.bytes = swap },
        async abort() { open = false; handle.aborted = true },
      }
    },
  }
  return handle
}

test('a streamed Save to a file handle writes the file once, straight into it', async () => {
  const { handleOutput } = await import('../../src/audio/fileSave.js')
  for (const settings of SETTINGS) {
    await withTimeline(async ({ origin, segments, duration, channels }) => {
      const handle = fakeFileHandle(new Uint8Array([1, 2, 3]))
      const file = await encodeRegionToFile(segments, 0, duration, SR, channels, {
        settings, createWorker: inlineEncodeWorker(), openOutput: () => handleOutput(handle), windowFrames: WINDOW,
      })
      const want = await encodeAudio(await readRegion(segments, 0, duration, SR, channels), SR, settings, { wasm: MP3_WASM })
      assertSameBytes(handle.bytes, want.bytes, settings.format)
      assert.equal(file.written, true)
      assert.equal(file.blob, undefined, 'nothing is left to deliver')
      assert.equal(file.size, want.bytes.length)
      assert.equal(file.mime, want.mime)
      assert.equal(handle.opened, 1)
      assert.deepEqual(outputs(origin), [], 'no copy on our disk')
      await file.dispose()
      assertSameBytes(handle.bytes, want.bytes, 'dispose leaves the user’s file alone')
    })
  }
})

test('a streamed Save to a file handle that fails or is cancelled leaves the file as it was', async () => {
  const { handleOutput } = await import('../../src/audio/fileSave.js')
  await withTimeline(async ({ segments, duration, channels }) => {
    const before = new Uint8Array([9, 8, 7, 6])
    const base = { settings: SETTINGS[0], createWorker: inlineEncodeWorker(), windowFrames: WINDOW }

    const full = fakeFileHandle(before)
    full.failAt = 20_000
    await assert.rejects(encodeRegionToFile(segments, 0, duration, SR, channels, { ...base, openOutput: () => handleOutput(full) }), { name: 'QuotaExceededError' })
    assert.equal(full.bytes, before)
    assert.equal(full.aborted, true)

    const cancelled = fakeFileHandle(before)
    const abort = new AbortController()
    await assert.rejects(encodeRegionToFile(segments, 0, duration, SR, channels, {
      ...base, openOutput: () => handleOutput(cancelled), signal: abort.signal,
      onProgress: (stage, fraction) => { if (fraction > 0.3) abort.abort() },
    }), { name: 'AbortError' })
    assert.equal(cancelled.bytes, before)
    assert.equal(cancelled.aborted, true)
  })
})
