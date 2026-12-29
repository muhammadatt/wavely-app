/**
 * Measurements and Loudness Normalize on a region too long to hold in memory
 * (docs/disk-backed-audio-stage-2.md, step 6): the region read a window at a
 * time from a store on a fake disk and sent through a stream op
 * (src/audio/streamOps.js), compared with the in-memory function it stands
 * in for on the same region.
 *
 * The store cuts sources into 1,000-frame chunks, the windows are a few
 * thousand frames, and the worker runs in-process.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// FIRST: the worklet host must load before any processor module.
import { inlineStreamOpWorker } from '../helpers/inlineRenderWorkers.js'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'
import { slow } from '../slow.js'

globalThis.__wavelyTestChunkFrames = 1000
const SR = 32000
const WINDOW = 4096

const { openSpillStore } = await import('../../src/platform/spillStore.js')
const { readRegion } = await import('../../src/audio/regionAudio.js')
const { setRenderedSourceHost, discardRendered, isRenderedSource } = await import('../../src/audio/renderedSource.js')
const { runStreamOp } = await import('../../src/audio/streamSession.js')
const { streamLoudnessNormalize, streamTransients } = await import('../../src/audio/streamedLoudness.js')
const { streamVoxPressorExact, chunkedVoxPressorExact, voxExactChunkPeakDb, voxExactChunks } = await import('../../src/audio/voxPressorExactStream.js')
const { measureLoudness } = await import('../../src/audio/dsp/loudness.js')
const { measureStatistics } = await import('../../src/audio/dsp/statistics.js')
const { averageSpectrum } = await import('../../src/audio/dsp/averageSpectrum.js')
const { renderLoudnessNormalize } = await import('../../src/audio/dsp/loudnessNormalize.js')
const { findPhrases, suggestLevels } = await import('../../src/audio/dsp/phraseDetect.js')
const { findTransients, sliceSpans } = await import('../../src/audio/dsp/transientDetect.js')
const { measureVoxPressorExact, measureVoxPressor } = await import('../../src/audio/voxPressorSolve.js')
const { toKernelParams: voxParams, VOX_DEFAULTS, VOX_MEASURED_KEYS } = await import('../../src/audio/effects/voxPressorParams.js')
const { inputAlignDbFor } = await import('../../src/audio/dsp/inputAlign.js')
const { measureTapeMakeup } = await import('../../src/audio/phatassTapeMakeup.js')
const { PHATASS_DEFAULTS } = await import('../../src/audio/phatassParams.js')

/** Speech-like: syllables in phrases with pauses, a click now and then, a different level per channel. */
function signal() {
  let s = 99
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1
  return (c, i) => {
    const t = i / SR
    const syllable = Math.max(0, Math.sin(2 * Math.PI * 1.7 * t)) ** 2
    const phrase = (t % 4) < 2.9 ? 1 : 0
    const hit = i % 23000 < 180 ? 0.45 * Math.exp(-(i % 23000) / 30) * ((i & 1) ? 1 : -1) : 0
    return (c ? 0.8 : 1) * (phrase * syllable * (0.35 * Math.sin(2 * Math.PI * 170 * t) + 0.12 * Math.sin(2 * Math.PI * 2300 * t)) + hit) + 0.0015 * rnd()
  }
}

/** A store on a fake disk and a timeline cut from two sources, with silence between. */
async function withTimeline(fn, { channels = 2 } = {}) {
  const tab = createFakeOrigin().openTab()
  const prevBuffer = globalThis.AudioBuffer
  globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
  try {
    await withChunkedStore(1000, async (store) => {
      store.attachDisk(await openSpillStore({ sessionId: 'measure', nav: tab.nav, createWorker: tab.createWorker }))
      const prevHost = setRenderedSourceHost({ remove: id => store.delete(id) })
      try {
        store.put('a', fakeAudioBuffer(12 * SR, channels, SR, signal()))
        store.put('b', fakeAudioBuffer(3 * SR, channels, SR, (c, i) => 0.3 * Math.sin(i * 0.11 + c)))
        const segments = [
          { id: 's1', sourceBufferId: 'a', sourceStart: 1, sourceEnd: 5.25, outputStart: 0 },
          { id: 's2', sourceBufferId: null, duration: 0.5, outputStart: 4.25 },
          { id: 's3', sourceBufferId: 'b', sourceStart: 0.5, sourceEnd: 2.5, outputStart: 4.75 },
          { id: 's4', sourceBufferId: 'a', sourceStart: 5.25, sourceEnd: 11, outputStart: 6.75 },
        ]
        await fn({ store, segments, channels })
      } finally {
        setRenderedSourceHost(prevHost)
      }
    })
  } finally {
    globalThis.AudioBuffer = prevBuffer
    tab.close()
  }
}

const REGIONS = [[0, 12.5], [0.3331, 9.77]]
const createWorker = inlineStreamOpWorker()
const run = (segments, [start, end], channels, op, params, more = {}) =>
  runStreamOp(segments, start, end, SR, channels, { op, params, createWorker, windowFrames: WINDOW, ...more })

function assertClose(got, want, what, tol = 1e-9) {
  if (want === null || typeof want !== 'object') {
    if (typeof want === 'number' && typeof got === 'number' && got !== want) {
      assert.ok(Math.abs(got - want) <= tol, `${what}: ${got} vs ${want}`)
    } else {
      assert.equal(got, want, what)
    }
    return
  }
  if (ArrayBuffer.isView(want)) return assert.deepEqual(got, want, what)
  assert.equal(Object.keys(got).length, Object.keys(want).length, `${what}: keys`)
  for (const key of Object.keys(want)) assertClose(got[key], want[key], `${what}.${key}`, tol)
}

async function samplesOf(store, rendered) {
  const out = []
  for (let c = 0; c < rendered.numberOfChannels; c++) out.push(await store.read(rendered.id, c, 0, rendered.length))
  return out
}

test('loudness, statistics and the average spectrum of a streamed region are the in-memory figures', async () => {
  await withTimeline(async ({ segments, channels }) => {
    for (const region of REGIONS) {
      const whole = await readRegion(segments, region[0], region[1], SR, channels)
      assertClose((await run(segments, region, channels, 'loudness', {})).result, measureLoudness(whole, SR), 'loudness')
      assertClose((await run(segments, region, channels, 'statistics', {})).result, measureStatistics(whole, SR), 'statistics')
      assertClose((await run(segments, region, channels, 'spectrum', { fftSize: 2048 })).result, averageSpectrum(whole, SR, 2048), 'spectrum')
    }
  })
})

test('Remove Silences: the phrases of a streamed region, with and without Find Levels', async () => {
  await withTimeline(async ({ segments, channels }) => {
    for (const region of REGIONS) {
      const whole = await readRegion(segments, region[0], region[1], SR, channels)
      const settings = { silenceDb: -42, silenceMs: 140, validDb: -30, validMs: 25 }
      const plain = (await run(segments, region, channels, 'phrases', settings)).result
      assert.deepEqual(plain.phrases, findPhrases(whole, SR, settings))
      assert.equal(plain.levels, null)
      assert.ok(plain.phrases.length > 1, 'the fixture has phrases')

      const levels = suggestLevels(measureStatistics(whole, SR))
      const found = (await run(segments, region, channels, 'phrases', { ...settings, withLevels: true })).result
      assert.deepEqual(found.levels, levels)
      assert.deepEqual(found.phrases, findPhrases(whole, SR, { ...settings, ...levels }))
    }
  })
})

test('Beat Slicer: the hits and slices of a streamed region, in two passes', async () => {
  await withTimeline(async ({ segments, channels }) => {
    for (const region of REGIONS) {
      const whole = await readRegion(segments, region[0], region[1], SR, channels)
      const settings = { sensitivity: 55, minSliceMs: 60 }
      const want = findTransients(whole, SR, settings)
      assert.ok(want.length > 3, 'the fixture has hits')
      const stats = { made: 0 }
      const got = await streamTransients(segments, region[0], region[1], SR, channels, settings, {
        createWorker: inlineStreamOpWorker(stats), windowFrames: WINDOW,
      })
      assert.deepEqual(got.transients, want)
      assert.deepEqual(got.slices, sliceSpans(want, whole[0].length / SR, settings))
      assert.equal(stats.made, 2)
    }
    // Nothing to find: one pass, and the whole region as one slice.
    const quiet = [{ id: 'q', sourceBufferId: null, duration: 2, outputStart: 0 }]
    const none = await streamTransients(quiet, 0, 2, SR, channels, {}, { createWorker, windowFrames: WINDOW })
    assert.deepEqual(none, { transients: [], slices: sliceSpans([], 2, {}) })
  })
})

test('Loudness Normalize streamed is the in-memory render and report, on every path of the solve', async () => {
  await withTimeline(async ({ store, segments, channels }) => {
    const region = REGIONS[1]
    const whole = await readRegion(segments, region[0], region[1], SR, channels)
    const cases = [
      [{ targetDb: -16, unit: 'LUFS', ceilingDb: -1 }, 'limit'],
      [{ targetDb: -14, unit: 'LUFS', ceilingDb: -1 }, 'safe'],
      [{ targetDb: -30, unit: 'LUFS', ceilingDb: -1 }, 'limit'],
      [{ targetDb: -20, unit: 'RMS', ceilingDb: -3 }, 'limit'],
      [{ targetDb: -12, unit: 'RMS', ceilingDb: -3 }, 'limit'],
    ]
    const passes = new Set()
    for (const [target, mode] of cases) {
      const want = renderLoudnessNormalize(whole, SR, target, mode)
      const stats = { made: 0 }
      const got = await streamLoudnessNormalize(segments, region[0], region[1], SR, channels, target, mode, {
        createWorker: inlineStreamOpWorker(stats), windowFrames: WINDOW,
      })
      assert.ok(isRenderedSource(got.buffer))
      assertClose(got.report, want.report, `report (${target.unit} ${target.targetDb} ${mode})`)
      const samples = await samplesOf(store, got.buffer)
      assert.equal(samples[0].length, want.channelData[0].length)
      for (let c = 0; c < channels; c++) assert.deepEqual(samples[c], want.channelData[c], `channel ${c} (${target.unit} ${target.targetDb} ${mode})`)
      assert.equal(store.meta(got.buffer.id).residentChunks, 0, 'the result is on disk')
      // One read to measure, one per pass, and one more to write when the limiter's solve ran.
      const limited = want.report.limitedDb !== 0 || want.report.passes > 1 || (mode === 'limit' && want.report.ceilingHit)
      assert.equal(stats.made, 1 + want.report.passes + (limited ? 1 : 0))
      passes.add(limited ? 'limited' : 'gain')
      discardRendered(got.buffer)
    }
    assert.deepEqual([...passes].sort(), ['gain', 'limited'], 'both paths ran')
  })
})

test('Loudness Normalize on a silent streamed region leaves it as it is', async () => {
  await withTimeline(async ({ store, channels }) => {
    const quiet = [{ id: 'q', sourceBufferId: null, duration: 1.5, outputStart: 0 }]
    const got = await streamLoudnessNormalize(quiet, 0, 1.5, SR, channels, { targetDb: -16, unit: 'LUFS', ceilingDb: -1 }, 'limit', {
      createWorker, windowFrames: WINDOW,
    })
    assert.equal(got.report.silent, true)
    assert.equal(got.report.passes, 0)
    const samples = await samplesOf(store, got.buffer)
    assert.equal(samples[0].length, 1.5 * SR)
    assert.ok(samples.every(ch => ch.every(v => v === 0)))
    discardRendered(got.buffer)
  })
})

test('a cancelled streamed measurement rejects as superseded and ends its worker', async () => {
  await withTimeline(async ({ segments, channels }) => {
    const job = { cancelled: false, stop: null }
    let windows = 0
    const pending = run(segments, REGIONS[0], channels, 'statistics', {}, {
      job, onProgress: () => { if (++windows === 3) job.stop() },
    })
    await assert.rejects(pending, err => err.cancelled === true)
    assert.ok(windows >= 3 && windows < 20, `stopped after ${windows} windows`)
    assert.equal(job.stop, null)
  })
})

test('a stream op that fails rejects, and an unknown op is refused', async () => {
  await withTimeline(async ({ segments, channels }) => {
    await assert.rejects(run(segments, REGIONS[0], channels, 'nope', {}), /Unknown stream op/)
    await assert.rejects(run(segments, REGIONS[0], channels, 'spectrum', { fftSize: 1000 }))
  })
})

test('PHATaSS: the TAPE makeup of a streamed region is the exact in-memory reading', async () => {
  await withTimeline(async ({ segments, channels }) => {
    const region = REGIONS[1]
    const whole = await readRegion(segments, region[0], region[1], SR, channels)
    for (const params of [
      { tape: 6 },
      { tape: 9, tapeCurve: 'hysteresis', hf: '15' },
      { tape: 4, tapeHeadBump: 'off', input: 3 },
      { tape: 0 },
    ]) {
      const p = { ...PHATASS_DEFAULTS, ...params, warmthCeilingDb: -6 }
      const want = measureTapeMakeup(whole.map(d => d.slice()), SR, p, { exact: true })
      const got = (await run(segments, region, channels, 'tapeMakeup', p)).result
      assertClose(got, want, `tape makeup ${JSON.stringify(params)}`, 1e-6)
    }
  })
})

test('VoxPressor: the exact restores of a streamed region are the in-memory ones', slow, async () => {
  await withTimeline(async ({ segments }) => {
    const region = REGIONS[1]
    const whole = await readRegion(segments, region[0], region[1], SR, 1)
    const peakDb = 20 * Math.log10(whole[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0))
    // What the app does: the panel's params, the measurement, then the params again with what it measured.
    const state = { ...VOX_DEFAULTS, alignDb: inputAlignDbFor(whole, SR), cornerHz: 70 }
    const r = measureVoxPressor(whole, SR, voxParams(state))
    const measured = {}
    for (const k of VOX_MEASURED_KEYS) if (k in r) measured[k] = r[k]
    const solved = { ...voxParams({ ...state, ...measured }), ...r }
    assert.ok(solved.peaksOn && solved.bodyOn, 'both stages are in')
    for (const variant of [{}, { bodyOn: false }, { peaksOn: false }]) {
      const params = { ...solved, ...variant }
      const want = measureVoxPressorExact(whole.map(d => d.slice()), SR, params, peakDb)
      const got = await streamVoxPressorExact(segments, region[0], region[1], SR, 1, params, peakDb, { createWorker, windowFrames: WINDOW })
      for (const key of ['peaksMakeupDb', 'peaksCeilingDb', 'peaksRestoreDb', 'bodyCeilingDb', 'makeupDb', 'sourcePeakDb']) {
        assertClose(got[key], want[key], `${key} ${JSON.stringify(variant)}`, 1e-6)
      }
    }
  }, { channels: 1 })
})

/** A process worker that answers `voxExactChunk` as the real one does, inline. */
function inlineExactWorker(stats) {
  return () => {
    const worker = {
      onmessage: null,
      onerror: null,
      terminate() { stats.closed++ },
      postMessage(msg) {
        stats.chunks++
        queueMicrotask(() => {
          try {
            worker.onmessage({ data: { type: 'done', peakDb: voxExactChunkPeakDb(msg.channelData, msg.sampleRate, msg.params) } })
          } catch (err) {
            worker.onmessage({ data: { type: 'error', message: err.message } })
          }
        })
      },
    }
    stats.opened++
    return worker
  }
}

test('VoxPressor: the exact restores measured in parallel chunks are the one-pass ones', slow, async () => {
  await withTimeline(async ({ store }) => {
    const base = signal()
    // The level wanders, so the region's peak is one place and not every chunk's.
    store.put('long', fakeAudioBuffer(40 * SR, 1, SR, (c, i) => (0.55 + 0.4 * Math.sin(i / SR / 5.3)) * base(c, i)))
    const segments = [{ id: 'l1', sourceBufferId: 'long', sourceStart: 1, sourceEnd: 39, outputStart: 0 }]
    const region = [0.25, 37.5]
    const whole = await readRegion(segments, region[0], region[1], SR, 1)
    const peakDb = 20 * Math.log10(whole[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0))
    const state = { ...VOX_DEFAULTS, alignDb: inputAlignDbFor(whole, SR), cornerHz: 70 }
    const r = measureVoxPressor(whole.map(d => d.slice()), SR, voxParams(state))
    const measured = {}
    for (const k of VOX_MEASURED_KEYS) if (k in r) measured[k] = r[k]
    const solved = { ...voxParams({ ...state, ...measured }), ...r }
    const n = Math.ceil((region[1] - region[0]) * SR)
    const plan = voxExactChunks(n, SR, 3)
    assert.equal(plan.length, 3)
    assert.equal(plan.at(-1).to, n, 'the last chunk ends where the region does')
    assert.ok(plan[1].skip >= 6 * SR - 128, 'a later chunk has its run-in')
    for (const variant of [{}, { bodyOn: false }, { peaksOn: false }]) {
      const params = { ...solved, ...variant }
      const want = measureVoxPressorExact(whole.map(d => d.slice()), SR, params, peakDb)
      const stats = { opened: 0, closed: 0, chunks: 0 }
      const got = await chunkedVoxPressorExact(segments, region[0], region[1], SR, 1, params, peakDb, {
        count: 3, workers: 2, createWorker: inlineExactWorker(stats), search: false,
      })
      assert.equal(stats.opened, 2)
      assert.equal(stats.closed, 2, 'the workers are closed')
      assert.equal(stats.chunks, 3 * ((params.peaksOn ? 1 : 0) + (params.bodyOn ? 1 : 0)))
      for (const key of ['peaksMakeupDb', 'peaksCeilingDb', 'peaksRestoreDb', 'bodyCeilingDb', 'makeupDb', 'sourcePeakDb']) {
        assertClose(got[key], want[key], `${key} ${JSON.stringify(variant)}`, 1e-3)
      }
    }
  }, { channels: 1 })
})

test('VoxPressor: the loudest-first search gives the every-chunk restores and renders fewer chunks', slow, async () => {
  const { setSourcePeakLookup, regionPeakBoundDb, regionPeakDb } = await import('../../src/audio/analysisWindow.js')
  const { peaksOf, PEAK_SAMPLES } = await import('../../src/audio/monoClip.js')
  await withTimeline(async ({ store }) => {
    const base = signal()
    const SECONDS = 60
    // Mostly quiet, with two loud stretches: the peak is in few of the chunks.
    const level = t => 0.12 + ((t > 21 && t < 24) || (t > 47 && t < 49) ? 0.8 : 0)
    const data = new Float32Array(SECONDS * SR)
    for (let i = 0; i < data.length; i++) data[i] = level(i / SR) * base(0, i)
    store.put('long', fakeAudioBuffer(SECONDS * SR, 1, SR, (c, i) => data[i]))
    const segments = [{ id: 'l1', sourceBufferId: 'long', sourceStart: 1, sourceEnd: 59, outputStart: 0 }]
    const region = [0.25, 57.5]
    const cache = { samplesPerPx: PEAK_SAMPLES, channels: [peaksOf(data)] }
    const prev = setSourcePeakLookup(id => (id === 'long' ? cache : null))
    try {
      const whole = await readRegion(segments, region[0], region[1], SR, 1)
      const peakDb = 20 * Math.log10(whole[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0))
      // The bound is never under the true peak of any stretch, and close to it.
      for (const [a, b] of [[0.25, 57.5], [3.001, 9.3], [20.9, 21.2], [30, 30.01]]) {
        const truth = regionPeakDb(segments, a, b, SR, 1)
        const bound = regionPeakBoundDb(segments, a, b, SR, 1)
        assert.ok(bound >= truth - 1e-9, `bound ${bound} under the peak ${truth} of ${a}–${b}`)
        assert.ok(bound <= peakDb + 1e-9)
      }
      const state = { ...VOX_DEFAULTS, alignDb: inputAlignDbFor(whole, SR), cornerHz: 70 }
      const r = measureVoxPressor(whole.map(d => d.slice()), SR, voxParams(state))
      const measured = {}
      for (const k of VOX_MEASURED_KEYS) if (k in r) measured[k] = r[k]
      const solved = { ...voxParams({ ...state, ...measured }), ...r }
      const count = 12
      for (const variant of [
        {},
        // No makeup: nothing reaches a limiter, so only the bounds can end the search.
        { peaksMakeupDb: 0, peaksRestoreDb: 0, bodyMakeupDb: 0 },
        { peaksMakeupDb: 0, peaksRestoreDb: 0, bodyMakeupDb: 0, bodyOn: false },
        { bodyMakeupDb: 0, peaksOn: false },
      ]) {
        const params = { ...solved, ...variant }
        const all = { opened: 0, closed: 0, chunks: 0 }
        const want = await chunkedVoxPressorExact(segments, region[0], region[1], SR, 1, params, peakDb, {
          count, workers: 2, createWorker: inlineExactWorker(all), search: false,
        })
        const some = { opened: 0, closed: 0, chunks: 0 }
        const got = await chunkedVoxPressorExact(segments, region[0], region[1], SR, 1, params, peakDb, {
          count, workers: 2, createWorker: inlineExactWorker(some),
        })
        for (const key of ['peaksMakeupDb', 'peaksCeilingDb', 'peaksRestoreDb', 'bodyCeilingDb', 'makeupDb', 'sourcePeakDb']) {
          assertClose(got[key], want[key], `${key} ${JSON.stringify(variant)}`, 1e-3)
        }
        assert.ok(some.chunks <= all.chunks / 2, `${JSON.stringify(variant)}: the search rendered ${some.chunks} of ${all.chunks} chunks`)
      }
    } finally {
      setSourcePeakLookup(prev)
    }
  }, { channels: 1 })
})

test('VoxPressor: a parallel exact pass that fails closes its workers and rejects', async () => {
  await withTimeline(async ({ segments }) => {
    let closed = 0
    const createWorker = () => {
      const w = { terminate() { closed++ }, postMessage() { queueMicrotask(() => w.onmessage({ data: { type: 'error', message: 'boom' } })) } }
      return w
    }
    const solved = { ...voxParams({ ...VOX_DEFAULTS, alignDb: 0, cornerHz: 70 }), peaksOn: true, bodyOn: true, peaksMakeupDb: 0, peaksRestoreDb: 0, bodyMakeupDb: 0 }
    await assert.rejects(chunkedVoxPressorExact(segments, 0, 12.5, SR, 1, solved, -3, { count: 2, workers: 2, createWorker }), /boom/)
    assert.equal(closed, 2)
  }, { channels: 1 })
})
