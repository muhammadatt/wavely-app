/**
 * Streaming applies (docs/disk-backed-audio-stage-2.md, step 6): a region
 * worked on a window at a time, its result written to disk chunk by chunk.
 * Every streamed render is compared, sample for sample, with the in-memory
 * render it stands in for.
 *
 * The store cuts sources into 1,000-frame chunks on a fake OPFS, the windows
 * are a few thousand frames, and the workers run in-process
 * (test/helpers/inlineRenderWorkers.js).
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// FIRST: the worklet host must load before any processor module.
import { inlineRenderWorker, inlineChunkWorker } from '../helpers/inlineRenderWorkers.js'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'
import { slow } from '../slow.js'

globalThis.__wavelyTestChunkFrames = 1000
const SR = 32000

const { openSpillStore } = await import('../../src/platform/spillStore.js')
const { renderRegionToBuffer, renderRegionFrames } = await import('../../src/audio/regionRender.js')
const { readRegion } = await import('../../src/audio/regionAudio.js')
const { regionWindows, regionStreams, setRegionStreamPolicy, scanRegion } = await import('../../src/audio/regionStream.js')
const {
  createRenderedSink, setRenderedSourceHost, isPendingRendered, adoptRendered, discardRendered, sweepRendered, isRenderedSource,
} = await import('../../src/audio/renderedSource.js')
const ops = await import('../../src/audio/streamedOps.js')
const { streamWorkletRegion, streamChunkedRegion, streamChunkPlan, STREAM_CHUNK_S } = await import('../../src/audio/streamedApply.js')
const { planChunks } = await import('../../src/audio/chunkedApply.js')
const { renderChunk, CHUNK_RENDERERS } = await import('../../src/audio/chunkRender.js')
const { DEREVERB_LATENCY_SAMPLES } = await import('../../src/audio/dereverbProcessor.js')
const { VOX_DEFAULTS, voxLatencySamples, toKernelParams: voxParams } = await import('../../src/audio/effects/voxPressorParams.js')
const hfLimiter = await import('../../src/audio/hfLimiterParams.js')
const plosive = await import('../../src/audio/plosiveParams.js')
const { softClipperLatencySamples } = await import('../../src/audio/softClipperProcessor.js')
const { INFLATOR_LATENCY_SAMPLES } = await import('../../src/audio/inflatorProcessor.js')
const { EQ_LATENCY_SAMPLES } = await import('../../src/audio/eqProcessor.js')
const { fadeRegionChannels, playedSampleCount } = await import('../../src/audio/dsp/fade.js')
const { toMono } = await import('../../src/audio/dsp/mono.js')
const { mixChannels } = await import('../../src/audio/dsp/channelMix.js')
const { processLA2ABuffer } = await import('../../src/audio/la2aProcessor.js')
const { processDeEsserBuffer } = await import('../../src/audio/deEsserProcessor.js')
const { processResonanceBuffer } = await import('../../src/audio/resonanceProcessor.js')
const { processVocalSatBuffer } = await import('../../src/audio/vocalSatProcessor.js')
const { shouldStreamRegion, STREAM_REGION_SHARE } = await import('../../src/platform/memoryBudget.js')
const { audioSegment } = await import('../../src/audio/operations.js')
const { DE_ESSER_DEFAULTS, toKernelParams: deEsserParams } = await import('../../src/audio/deEsserParams.js')
const DE_ESS = deEsserParams({ ...DE_ESSER_DEFAULTS, mode: 'dynamic' })

const sinkOptions = { createBuffer: createFakeBuffer }
const WINDOW = 4096

/** Speech-like: bursts with gaps, a different one per channel. */
function signal(frames, channels = 2) {
  return (c, i) => {
    const t = i / SR
    const env = Math.max(0, Math.sin(2 * Math.PI * 1.3 * t + c)) ** 2
    return 0.5 * env * (Math.sin(2 * Math.PI * (140 + 60 * c) * t) + 0.4 * Math.sin(2 * Math.PI * 2100 * t + c)) + (i % 977 === 0 ? 0.3 : 0)
  }
}

/**
 * A store on a fake disk holding source 'a' (12 s) and 'b' (3 s), and a
 * timeline cut from them: a piece of a, silence, a piece of b, more of a.
 */
async function withTimeline(fn, { channels = 2 } = {}) {
  const tab = createFakeOrigin().openTab()
  try {
    await withChunkedStore(1000, async (store) => {
      store.attachDisk(await openSpillStore({ sessionId: 'apply', nav: tab.nav, createWorker: tab.createWorker }))
      const prevHost = setRenderedSourceHost({ remove: id => store.delete(id) })
      try {
        store.put('a', fakeAudioBuffer(12 * SR, channels, SR, signal(12 * SR)))
        store.put('b', fakeAudioBuffer(3 * SR, channels, SR, (c, i) => 0.3 * Math.sin(i * 0.11 + c)))
        const segments = [
          { id: 's1', sourceBufferId: 'a', sourceStart: 1, sourceEnd: 5.25, outputStart: 0 },
          { id: 's2', sourceBufferId: null, duration: 0.5, outputStart: 4.25 },
          { id: 's3', sourceBufferId: 'b', sourceStart: 0.5, sourceEnd: 2.5, outputStart: 4.75 },
          { id: 's4', sourceBufferId: 'a', sourceStart: 5.25, sourceEnd: 11, outputStart: 6.75 },
        ]
        await fn({ store, segments, duration: 12.5, channels })
      } finally {
        setRenderedSourceHost(prevHost)
      }
    })
  } finally {
    tab.close()
  }
}

/** A rendered source's samples, read back through the store. */
async function samplesOf(store, rendered) {
  const out = []
  for (let c = 0; c < rendered.numberOfChannels; c++) out.push(await store.read(rendered.id, c, 0, rendered.length))
  return out
}

function assertSame(got, want, what) {
  assert.equal(got.length, want.length, `${what}: channels`)
  for (let c = 0; c < want.length; c++) {
    assert.equal(got[c].length, want[c].length, `${what}: length of channel ${c}`)
    for (let i = 0; i < want[c].length; i++) {
      if (Number.isNaN(want[c][i])) assert.fail(`${what}: the reference is NaN at ${i}`)
      if (got[c][i] !== want[c][i]) assert.fail(`${what}: channel ${c} sample ${i} is ${got[c][i]}, not ${want[c][i]}`)
    }
  }
}

const maxDiff = (a, b) => {
  let d = 0
  for (let c = 0; c < a.length; c++) for (let i = 0; i < a[c].length; i++) d = Math.max(d, Math.abs(a[c][i] - b[c][i]))
  return d
}

// ── Reading in windows ──────────────────────────────────────────────────────

test('a region read in windows is the whole read, at any window and any start', async () => {
  await withTimeline(async ({ segments }) => {
    for (const [start, end] of [[0, 12.5], [0.3331, 9.77], [4.2, 4.9], [6.75, 12.5]]) {
      const whole = await readRegion(segments, start, end, SR, 2)
      for (const windowFrames of [1, 127, 1000, 4096, 1 << 20]) {
        if (windowFrames === 1 && end - start > 1) continue
        const got = whole.map(d => new Float32Array(d.length))
        let next = 0
        for await (const { from, data } of regionWindows(segments, start, end, SR, 2, { windowFrames })) {
          assert.equal(from, next)
          data.forEach((d, c) => got[c].set(d, from))
          next += data[0].length
        }
        assert.equal(next, whole[0].length)
        assertSame(got, whole, `[${start}, ${end}) in windows of ${windowFrames}`)
      }
    }
    // Frames past the end of the read are silence, as a render's latency tail needs.
    const tail = renderRegionFrames(segments, 12, 12.5, SR, 1, 3990, 100)
    assert.equal(tail[0].length, 100)
    assert.ok(tail[0].subarray(10).every(v => v === 0))
  })
})

test('a window pins only its own chunks, lets them go, and says so after each read', async () => {
  await withTimeline(async ({ store, segments }) => {
    await store.evict(['a', 'b'])
    assert.equal(store.meta('a').residentChunks, 0)
    let reads = 0
    const prev = setRegionStreamPolicy({ shouldStream: async () => true, afterRead: () => { reads++ } })
    try {
      let windows = 0
      await scanRegion(segments, 0, 12.5, SR, 2, async () => {
        windows++
        // Whatever earlier windows loaded is free to leave while this one is worked on.
        await store.evict(['a', 'b'])
        assert.ok(store.meta('a').residentChunks + store.meta('b').residentChunks <= 5, 'only this window\'s chunks are held')
      }, { windowFrames: 3000 })
      assert.equal(windows, Math.ceil(12.5 * SR / 3000))
      assert.equal(reads, windows)
      await store.evict(['a', 'b'])
      assert.equal(store.meta('a').residentChunks + store.meta('b').residentChunks, 0, 'nothing is left pinned')
    } finally {
      setRegionStreamPolicy(prev)
    }
  })
})

// ── When work streams ───────────────────────────────────────────────────────

test('the policy: past a quarter of the budget, and only with one installed', async () => {
  assert.equal(STREAM_REGION_SHARE, 0.25)
  assert.equal(shouldStreamRegion({ bytes: 250, budgetBytes: 1000 }), false)
  assert.equal(shouldStreamRegion({ bytes: 251, budgetBytes: 1000 }), true)
  assert.equal(await regionStreams(1e9, 2), false, 'nothing streams with no policy')
  const asked = []
  const prev = setRegionStreamPolicy({ shouldStream: async (bytes) => { asked.push(bytes); return bytes > 100 } })
  try {
    assert.equal(await regionStreams(10, 2), false)
    assert.equal(await regionStreams(20, 2), true)
    assert.deepEqual(asked, [80, 160])
    setRegionStreamPolicy({ shouldStream: async () => { throw new Error('no disk') } })
    assert.equal(await regionStreams(1e6, 2), false, 'a policy that fails means the old way')
  } finally {
    setRegionStreamPolicy(prev)
  }
  // A phone's budget: few workers; a desktop's: as many as the cores allow.
  const stereo = (budgetBytes, cores) => streamChunkPlan(3600 * 48000, 48000, 2, { cores, budgetBytes })
  assert.equal(stereo(2 ** 30, 8).count, 3600 / STREAM_CHUNK_S)
  assert.equal(stereo(2 ** 30, 8).workers, 7)
  assert.equal(stereo(2 ** 28, 8).workers, 1)
  assert.equal(stereo(2 ** 32, 2).workers, 1)
  assert.equal(stereo(2 ** 32, 64).workers, 12)
  // With memory to spare the chunks are longer, so less of each is run-in.
  assert.equal(stereo(2 ** 32, 8).count, 3600 / 120)
  assert.equal(stereo(2 ** 32, 8).workers, 7)
  assert.equal(stereo(2 ** 31, 8).count, 3600 / 60)
  // A short region still gives every worker a chunk, none under 15 s.
  const short = seconds => streamChunkPlan(seconds * 48000, 48000, 2, { cores: 8, budgetBytes: 2 ** 32 })
  assert.deepEqual(short(300), { count: 7, workers: 7 })
  assert.deepEqual(short(40), { count: 2, workers: 2 })
  assert.deepEqual(short(10), { count: 1, workers: 1 })
})

// ── The sink ────────────────────────────────────────────────────────────────

test('the sink: blocks of any length become chunks on disk, with the peak cache, and nothing stays in memory', async () => {
  await withTimeline(async ({ store }) => {
    const frames = 7321
    const want = [new Float32Array(frames), new Float32Array(frames)]
    for (let i = 0; i < frames; i++) { want[0][i] = Math.sin(i * 0.01); want[1][i] = -0.5 * Math.cos(i * 0.013) }
    const sink = createRenderedSink({ sampleRate: SR, channels: 2, ...sinkOptions })
    for (const [a, b] of [[0, 1], [1, 999], [999, 1000], [1000, 5500], [5500, frames]]) await sink.write(want.map(d => d.slice(a, b)))
    const rendered = await sink.finish()
    assert.equal(isRenderedSource(rendered), true)
    assert.deepEqual([rendered.length, rendered.numberOfChannels, rendered.sampleRate, rendered.duration], [frames, 2, SR, frames / SR])
    assert.equal(rendered.peak, 1 > Math.max(...want[0]) ? Math.fround(Math.max(...want[0].map(Math.abs), ...want[1].map(Math.abs))) : 1)
    assert.throws(() => rendered.getChannelData(0), /no samples in memory/)
    assert.deepEqual(store.shape(rendered.id).chunks, 8)
    assert.equal(store.meta(rendered.id).residentChunks, 0)
    assertSame(await samplesOf(store, rendered), want, 'the stored render')
    // Its peak cache is what a scan of the samples gives.
    assert.equal(rendered.peaks.samplesPerPx, 256)
    const px = rendered.peaks.channels[0]
    assert.equal(px.length, Math.ceil(frames / 256) * 2)
    let min = 1, max = -1
    for (let i = 256; i < 512; i++) { min = Math.min(min, want[0][i]); max = Math.max(max, want[0][i]) }
    assert.deepEqual([px[2], px[3]], [min, max])

    // Pending until something takes it.
    assert.equal(isPendingRendered(rendered.id), true)
    adoptRendered(rendered)
    sweepRendered()
    assert.equal(store.has(rendered.id), true, 'a committed render is not swept')
    const other = createRenderedSink({ sampleRate: SR, channels: 1, ...sinkOptions })
    await other.write([Float32Array.of(0.1, 0.2)])
    const left = await other.finish()
    sweepRendered()
    assert.equal(store.has(left.id), false, 'one nobody committed is')
    discardRendered(left)

    // Aborted, or empty: nothing is left.
    const aborted = createRenderedSink({ sampleRate: SR, channels: 1, ...sinkOptions })
    await aborted.write([new Float32Array(1500)])
    aborted.abort()
    assert.equal(store.has(aborted.id), false)
    const empty = createRenderedSink({ sampleRate: SR, channels: 1, ...sinkOptions })
    await assert.rejects(empty.finish(), /no audio/)
  })
})

// ── The simple renders ──────────────────────────────────────────────────────

test('volume, peak normalize, fade, invert, mono, channel mixer and reverse stream to the samples the in-memory render gives', async () => {
  await withTimeline(async ({ store, segments }) => {
    const [start, end] = [0.7501, 11.3]
    const whole = () => renderRegionToBuffer(segments, start, end, SR, 2)
    const o = { windowFrames: WINDOW, ...sinkOptions }
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const check = async (what, rendered, want) => {
        assertSame(await samplesOf(store, rendered), want, what)
        discardRendered(rendered)
      }
      const gain = Math.pow(10, 7.5 / 20)
      await check('volume', await ops.streamVolume(segments, start, end, SR, 2, 7.5, o),
        whole().map(d => d.map(v => Math.max(-1, Math.min(1, v * gain)))))

      let peak = 0
      for (const d of whole()) for (const v of d) peak = Math.max(peak, Math.abs(v))
      assert.equal(await ops.streamedPeak(segments, start, end, SR, 2), peak)
      const g = Math.pow(10, -3 / 20) / peak
      await check('peak normalize', await ops.streamPeakNormalize(segments, start, end, SR, 2, -3, o),
        whole().map(d => d.map(v => Math.max(-1, Math.min(1, v * g)))))

      for (const type of ['in', 'out']) {
        for (const curve of ['linear', 'expo', 's-curve']) {
          await check(`fade ${type} ${curve}`, await ops.streamFade(segments, start, end, SR, 2, { type, curve }, o),
            fadeRegionChannels(whole(), type, curve, playedSampleCount(end - start, SR)))
        }
      }

      await check('invert', await ops.streamInvert(segments, start, end, SR, 2, o), whole().map(d => d.map(v => -v)))

      for (const source of ['all', 'left', 'right', { left: 120, right: -40 }]) {
        await check(`mono ${JSON.stringify(source)}`, await ops.streamMono(segments, start, end, SR, 2, source, o), [toMono(whole(), source)])
      }

      const shares = { leftFromLeft: 50, leftFromRight: 150, rightFromLeft: -100, rightFromRight: 25 }
      const mixed = whole()
      const mixPeak = mixChannels(mixed, shares)
      const mix = await ops.streamChannelMix(segments, start, end, SR, shares, o)
      assert.equal(mix.peak, mixPeak)
      await check('channel mixer', mix.buffer, mixed)

      const played = playedSampleCount(end - start, SR)
      await check('reverse', await ops.streamReverse(segments, start, end, SR, 2, o), whole().map(d => d.subarray(0, played).reverse()))

      // A silent region normalizes to itself.
      const quiet = await ops.streamPeakNormalize(segments, 4.3, 4.7, SR, 2, -1, o)
      assert.equal(quiet.peak, 0)
      discardRendered(quiet)
      sweepRendered()
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

// ── Plugins ─────────────────────────────────────────────────────────────────

/** What applyWorkletRegion feeds its render: pre-roll, the region, the latency tail. */
function renderInput(segments, start, end, { preRoll, latency }, channels) {
  const numSamples = Math.ceil((end - start) * SR)
  const total = preRoll + numSamples + latency
  const from = start - preRoll / SR
  return { numSamples, total, input: renderRegionFrames(segments, from, end + latency / SR, SR, channels, 0, total) }
}

test('a compressor streamed through its worklet processor is the continuous render, exactly', async () => {
  await withTimeline(async ({ store, segments }) => {
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const [start, end] = [4.0, 5.6]
      const preRoll = SR / 2
      const latency = 50
      const { numSamples, input } = renderInput(segments, start, end, { preRoll, latency }, 2)
      const want = processLA2ABuffer(input, SR, { peakReduction: 60 }).channelData.map(d => d.slice(preRoll + latency, preRoll + latency + numSamples))
      const rendered = await streamWorkletRegion(segments, start, end, SR, 2, {
        stages: [{ processorName: 'la2a-processor', kernelParams: { peakReduction: 60 } }],
        numSamples, preRoll, latency, windowFrames: 4096, createWorker: inlineRenderWorker,
      })
      assertSame(await samplesOf(store, rendered), want, 'la2a')
      assert.equal(store.meta(rendered.id).residentChunks, 0)
      discardRendered(rendered)
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

test('Dereverb with a worker per channel is the one-worker render, exactly, streamed and in memory', async () => {
  // Each channel has its own filter, so a channel alone on a worker is that
  // channel of the stereo render: the per-channel Apply writes the same file.
  await withTimeline(async ({ store, segments }) => {
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const [start, end] = [2.0, 5.2]
      const preRoll = SR
      const latency = DEREVERB_LATENCY_SAMPLES
      const stages = [{ processorName: 'dereverb-processor', kernelParams: { mix: 0.8 } }]
      const { numSamples, input } = renderInput(segments, start, end, { preRoll, latency }, 2)
      assert.ok(maxDiff([input[0]], [input[1]]) > 1e-3, 'the two channels differ in this test')
      const common = { stages, numSamples, preRoll, latency, windowFrames: 4096, createWorker: inlineRenderWorker }
      const one = await streamWorkletRegion(segments, start, end, SR, 2, common)
      const want = await samplesOf(store, one)
      assert.ok(maxDiff(want, input.map(d => d.subarray(preRoll, preRoll + numSamples))) > 1e-4, 'Dereverb changes the audio in this test')
      let made = 0
      const each = await streamWorkletRegion(segments, start, end, SR, 2, {
        ...common, perChannel: true, createWorker: () => { made++; return inlineRenderWorker() },
      })
      assert.equal(made, 2, 'one worker a channel')
      assertSame(await samplesOf(store, each), want, 'streamed per channel')
      // In memory: each channel through the chunk renderer, as applyChannelsRegion posts it.
      const alone = input.map(x => renderChunk([x], SR, {
        stages: [{ renderer: 'dereverb', kernelParams: { mix: 0.8 } }], latency, skip: preRoll, length: numSamples,
      })[0])
      assertSame(alone, want, 'in memory per channel')
      discardRendered(one)
      discardRendered(each)
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

test('every kind of plugin streamed through its worklet processors is the continuous render, exactly', slow, async () => {
  await withTimeline(async ({ store, segments }) => {
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const [start, end] = [2.0, 10.4]
      const cases = [
        // A compressor with a pre-roll and its oversampler's latency.
        { name: 'la2a-processor', params: { peakReduction: 60 }, preRoll: 2 * SR, latency: 50, whole: x => processLA2ABuffer(x, SR, { peakReduction: 60 }).channelData },
        // No latency, envelope state.
        { name: 'de-esser-processor', params: DE_ESS, preRoll: SR, latency: 0, whole: x => processDeEsserBuffer(x, SR, DE_ESS).channelData },
        // An STFT: a frame of latency, state on a hop grid.
        { name: 'resonance-processor', params: {}, preRoll: 0, latency: 2048, whole: x => processResonanceBuffer(x, SR, {}, {}).channelData },
        // The one whose state latches: not chunkable, exact in sequence.
        { name: 'vocal-sat-processor', params: {}, preRoll: 3 * SR, latency: 0, whole: x => processVocalSatBuffer(x, SR, {}).channelData },
      ]
      for (const c of cases) {
        const preRoll = Math.min(c.preRoll, Math.floor(start * SR))
        const { numSamples, input } = renderInput(segments, start, end, { preRoll, latency: c.latency }, 2)
        const want = c.whole(input).map(d => d.slice(preRoll + c.latency, preRoll + c.latency + numSamples))
        for (const windowFrames of [1024, 4096]) {
          const progress = []
          const rendered = await streamWorkletRegion(segments, start, end, SR, 2, {
            stages: [{ processorName: c.name, kernelParams: c.params }],
            numSamples, preRoll, latency: c.latency, windowFrames,
            createWorker: inlineRenderWorker, onProgress: f => progress.push(f),
          })
          assert.equal(rendered.length, numSamples)
          assert.equal(progress.at(-1), 1)
          assertSame(await samplesOf(store, rendered), want, `${c.name} in windows of ${windowFrames}`)
          assert.equal(store.meta(rendered.id).residentChunks, 0)
          discardRendered(rendered)
        }
      }

      // Stages in series: the De-Esser into a second processor, latencies added.
      const preRoll = SR
      const latency = 2048
      const { numSamples, input } = renderInput(segments, start, end, { preRoll, latency }, 2)
      const first = processDeEsserBuffer(input, SR, DE_ESS).channelData
      const want = processResonanceBuffer(first, SR, {}, {}).channelData.map(d => d.slice(preRoll + latency, preRoll + latency + numSamples))
      const rendered = await streamWorkletRegion(segments, start, end, SR, 2, {
        stages: [{ processorName: 'de-esser-processor', kernelParams: DE_ESS }, { processorName: 'resonance-processor', kernelParams: {} }],
        numSamples, preRoll, latency, windowFrames: 2048, createWorker: inlineRenderWorker,
      })
      assertSame(await samplesOf(store, rendered), want, 'de-esser → resonance')
      discardRendered(rendered)

      // A processor that is not there fails the apply and leaves nothing.
      const before = store.stats.count
      await assert.rejects(streamWorkletRegion(segments, start, end, SR, 2, {
        stages: [{ processorName: 'nope-processor', kernelParams: {} }], numSamples, createWorker: inlineRenderWorker,
      }), /No worklet processor named/)
      assert.equal(store.stats.count, before)
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

test('each chunk renderer of a plugin that used to render on one thread is its worklet processor, exactly', slow, async () => {
  // A parallel apply runs CHUNK_RENDERERS in a worker where the one-thread
  // apply (and the preview) run the worklet processor: the two must be the
  // same arithmetic, or chunking a plugin would change what Apply writes.
  await withTimeline(async ({ store, segments }) => {
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const [start, end] = [2.0, 8.4]
      // VoxPressor with every stage in: aligned, and its measured values set as a measurement would.
      const vox = voxParams({
        ...VOX_DEFAULTS, density: 30, alignDb: 8, cornerHz: 90, voiceF0Hz: 120, sourcePeakDb: -3,
        peaksCeilingDb: -3, bodyCeilingDb: -3, peaksMakeupDb: 2, bodyMakeupDb: 3, makeupDb: 1,
        deEssLevelOffsetDb: 4, parallelAlignDb: 6, parallelMakeupDb: 5, parallelRestoreDb: 0.5, parallelCeilingKneeDb: 2,
      })
      assert.ok(vox.peaksOn && vox.bodyOn, 'VoxPressor\'s stages are in')
      const softClip = { headroomDb: 8, outputTrimDb: 0, thresholdMode: 'fixed', fixedThresholdDb: -12, shape: 'tanh3', limiter: 60 }
      const cases = [
        ['voxPressor', 'vox-pressor-processor', vox, 2 * SR, voxLatencySamples(vox, SR)],
        ['inflator', 'inflator-processor', { inputDb: 6, effect: 100, curve: 25, outputDb: 0, clip: true, bandSplit: true }, 0, INFLATOR_LATENCY_SAMPLES],
        ['softClipper', 'soft-clipper-processor', softClip, 0, softClipperLatencySamples(softClip, SR)],
        ['manualEq', 'manual-eq-processor', {
          bands: [{ type: 'peaking', frequencyHz: 200, gainDb: -6, q: 4, enabled: true }, { type: 'highshelf', frequencyHz: 8000, gainDb: 3, q: 0.7, enabled: true }],
          inputGainDb: 0, outputGainDb: 0, soloIndex: null, soloProbe: null,
        }, 0, EQ_LATENCY_SAMPLES],
        ['airBand', 'air-band-processor', { gainDb: 4, outputGainDb: 0 }, 0, 0],
        ['hfLimiter', 'hf-limiter-processor', hfLimiter.toKernelParams({ ...hfLimiter.HF_LIMITER_DEFAULTS, freq: 3000, threshold: -30, transient: 6 }), SR, hfLimiter.hfLimiterLatencySamples(SR)],
        ['plosive', 'plosive-processor', plosive.toKernelParams({ ...plosive.PLOSIVE_DEFAULTS, popSensitivity: 100, burstSensitivity: 100, output: -1 }), SR, plosive.plosiveLatencySamples(SR)],
        ['humNotch', 'hum-notch-processor', { frequencies: [60, 120], q: 30, depthDb: 18 }, 0, 0],
      ]
      for (const [renderer, processorName, kernelParams, preRoll, latency] of cases) {
        const { numSamples, input } = renderInput(segments, start, end, { preRoll, latency }, 2)
        const whole = CHUNK_RENDERERS[renderer](input, SR, kernelParams).channelData
        const want = whole.map(d => d.slice(preRoll + latency, preRoll + latency + numSamples))
        assert.ok(maxDiff(want, input.map(d => d.subarray(preRoll, preRoll + numSamples))) > 1e-4, `${renderer} changes the audio in this test`)
        const rendered = await streamWorkletRegion(segments, start, end, SR, 2, {
          stages: [{ processorName, kernelParams }], numSamples, preRoll, latency, windowFrames: 4096, createWorker: inlineRenderWorker,
        })
        assertSame(await samplesOf(store, rendered), want, renderer)
        discardRendered(rendered)
      }
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

test('a streamed parallel apply is the in-memory plan, stitched in order, a few chunks at a time', slow, async () => {
  await withTimeline(async ({ store, segments }) => {
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const [start, end] = [1.5, 12.0]
      const preRoll = SR
      const latency = 50
      const stages = [{ renderer: 'la2a', kernelParams: { peakReduction: 55 } }]
      const { numSamples, input } = renderInput(segments, start, end, { preRoll, latency }, 2)
      const count = 7
      // What applyChunkedRegion assembles in memory for the same plan.
      const want = [new Float32Array(numSamples), new Float32Array(numSamples)]
      for (const c of planChunks(numSamples, preRoll, latency, SR, count)) {
        const part = renderChunk(input.map(d => d.slice(c.from, c.to)), SR, { stages, latency, skip: c.skip, length: c.length })
        part.forEach((d, ch) => want[ch].set(d, c.start))
      }
      for (const workers of [1, 3, 16]) {
        const stats = { live: 0, most: 0, made: 0 }
        const progress = []
        const rendered = await streamChunkedRegion(segments, start, end, SR, 2, {
          stages, numSamples, preRoll, latency, count, workers, createWorker: inlineChunkWorker(stats), onProgress: f => progress.push(f),
        })
        assert.equal(stats.made, Math.min(workers, count))
        assert.equal(progress.length, count)
        assertSame(await samplesOf(store, rendered), want, `${workers} workers`)
        discardRendered(rendered)
      }
      // And that is the continuous render to well under a 24-bit step.
      const continuous = processLA2ABuffer(input, SR, { peakReduction: 55 }).channelData.map(d => d.slice(preRoll + latency, preRoll + latency + numSamples))
      assert.ok(maxDiff(want, continuous) < 1e-7, `seams ${maxDiff(want, continuous)}`)

      // A chunk that fails fails the apply, and nothing is left.
      const before = store.stats.count
      await assert.rejects(streamChunkedRegion(segments, start, end, SR, 2, {
        stages: [{ renderer: 'nope', kernelParams: {} }], numSamples, preRoll, latency, count, workers: 2, createWorker: inlineChunkWorker(),
      }), /no chunk renderer/)
      assert.equal(store.stats.count, before)
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

test('a streamed render reads back as a timeline: the next slot of a chain, or a second pass', async () => {
  await withTimeline(async ({ store, segments }) => {
    const prevBuffer = globalThis.AudioBuffer
    globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
    try {
      const first = await ops.streamVolume(segments, 0, 12.5, SR, 2, -6, { windowFrames: WINDOW })
      const again = [audioSegment({ bufferId: first.id, duration: first.duration })]
      const second = await ops.streamGain(again, 0, first.duration, SR, 2, 2, { clamp: false, frames: first.length, windowFrames: WINDOW })
      const g = Math.pow(10, -6 / 20)
      assertSame(await samplesOf(store, second), renderRegionToBuffer(segments, 0, 12.5, SR, 2).map(d => d.map(v => Math.fround(Math.max(-1, Math.min(1, v * g))) * 2)), 'two passes')
      discardRendered(first)
      assert.equal(store.has(first.id), false)
      assert.equal(store.has(second.id), true)
      sweepRendered()
    } finally {
      globalThis.AudioBuffer = prevBuffer
    }
  })
})

// ── Whole-file measurements ─────────────────────────────────────────────────

test('whole-file measurements read a batch at a time from disk, and give the in-memory answer', async () => {
  const { regionPeakDb, regionPeakSteps, regionAlignDb, regionAlignSteps } = await import('../../src/audio/analysisWindow.js')
  const { measureBandSpectrum, bandSpectrumSteps } = await import('../../src/audio/saturationBenchAnalysis.js')
  const { readInSteps, whenRegionSteps, withRegionSteps, setAfterLongRead } = await import('../../src/audio/regionAudio.js')
  await withTimeline(async ({ store, segments, duration }) => {
    const want = {
      peak: regionPeakDb(segments, 0.2, duration, SR, 2),
      align: regionAlignDb(segments, 0, duration, SR, 2),
      spectrum: measureBandSpectrum(segments, 0, duration, SR, 2),
    }
    assert.ok(Number.isFinite(want.peak) && Number.isFinite(want.align) && want.spectrum)

    // In memory: the value at once, no promise.
    let got
    assert.equal(whenRegionSteps(segments, 0, duration, () => regionAlignSteps(segments, 0, duration, SR, 2), (v) => { got = v }), undefined)
    assert.equal(got, want.align)
    assert.equal(withRegionSteps(segments, 0.2, duration, () => regionPeakSteps(segments, 0.2, duration, SR, 2)), want.peak)

    // On disk: every chunk evicted, and evicted again after every batch.
    const all = () => store.meta('a').residentChunks + store.meta('b').residentChunks
    const total = store.shape('a').chunks + store.shape('b').chunks
    let most = 0
    let batches = 0
    const prev = setAfterLongRead(() => { batches++; most = Math.max(most, all()); store.evict(['a', 'b']) })
    try {
      await store.evict(['a', 'b'])
      assert.equal(all(), 0)
      assert.equal(await readInSteps(segments, regionPeakSteps(segments, 0.2, duration, SR, 2)), want.peak)
      assert.equal(await readInSteps(segments, regionAlignSteps(segments, 0, duration, SR, 2)), want.align)
      const spectrum = await readInSteps(segments, bandSpectrumSteps(segments, 0, duration, SR, 2))
      assert.equal(spectrum.gatedRmsDb, want.spectrum.gatedRmsDb)
      assert.deepEqual(spectrum.power, want.spectrum.power)
      assert.ok(batches > 3, `${batches} batches`)
      // Through the wrappers: a promise, and `use` once it lands.
      await store.evict(['a', 'b'])
      got = undefined
      const landed = whenRegionSteps(segments, 0, duration, () => regionAlignSteps(segments, 0, duration, SR, 2), (v) => { got = v })
      assert.equal(typeof landed?.then, 'function')
      assert.equal(got, undefined)
      await landed
      assert.equal(got, want.align)
      await store.evict(['a', 'b'])
      assert.equal(all(), 0, 'nothing is left pinned')
    } finally {
      setAfterLongRead(prev)
    }
    assert.ok(total > 100)
  })
})
