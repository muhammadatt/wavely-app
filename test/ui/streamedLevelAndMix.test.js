/**
 * The Auto Leveler and Mix Paste on a region too long to hold
 * (docs/disk-backed-audio-stage-2.md, step 6): each streamed path against
 * the in-memory one it stands in for, sample for sample.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'

globalThis.__wavelyTestChunkFrames = 1000
const SR = 32000

const { openSpillStore } = await import('../../src/platform/spillStore.js')
const { readRegion } = await import('../../src/audio/regionAudio.js')
const { setRenderedSourceHost } = await import('../../src/audio/renderedSource.js')
const { streamAutoLevelPrepare, streamAutoLevelApply } = await import('../../src/audio/streamedAutoLevel.js')
const { streamMixPaste } = await import('../../src/audio/streamedMixPaste.js')
const { mixPasteChannels } = await import('../../src/audio/dsp/mixPaste.js')
const {
  prepareAutoLevel, planAutoLevel, createAutoLevelAnalysis, solveAutoLevel, applyGainSegments,
  monoMixdown, AUTOLEVEL_DEFAULTS, PowerCells, kwLatticePoints, GapPowerSums, buildPowerSum,
} = await import('../../src/audio/dsp/autoLevel.js')

const FRAME_S = 0.025

/** Phrases at different levels with room noise between them, and the mask that says where they are. */
function speech(sampleRate, seconds, seed = 7) {
  let s = seed >>> 0
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)
  const n = Math.round(seconds * sampleRate)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = (rand() - 0.5) * 0.002
  const frames = Math.floor(seconds / FRAME_S)
  const frameVoiced = new Uint8Array(frames)
  for (let t = 0.4; t < seconds - 1.5;) {
    const len = 0.9 + rand() * 1.6
    const gain = 0.05 + rand() * 0.5
    const f = 110 + rand() * 80
    const from = Math.round(t * sampleRate)
    const count = Math.min(n - from, Math.round(len * sampleRate))
    for (let i = 0; i < count; i++) {
      const env = Math.sin(Math.PI * i / count) ** 0.5 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * i / sampleRate) ** 2)
      x[from + i] += gain * env * (Math.sin(2 * Math.PI * f * i / sampleRate) + 0.3 * Math.sin(2 * Math.PI * 3.1 * f * i / sampleRate))
    }
    for (let k = Math.floor(t / FRAME_S); k < Math.min(frames, Math.ceil((t + len) / FRAME_S)); k++) frameVoiced[k] = 1
    t += len + 0.15 + rand() * 0.9
  }
  return { audio: x, frameVoiced }
}

/** Everything of a prepared analysis that the solve reads, but the raw index. */
const facts = p => ({ ...p, audioPowerSum: null })

async function withStore(fn) {
  const tab = createFakeOrigin().openTab()
  try {
    await withChunkedStore(1000, async (store) => {
      store.attachDisk(await openSpillStore({ sessionId: 'level', nav: tab.nav, createWorker: tab.createWorker }))
      const prevHost = setRenderedSourceHost({ remove: id => store.delete(id) })
      const prevBuffer = globalThis.AudioBuffer
      globalThis.AudioBuffer = class { constructor(options) { return createFakeBuffer(options) } }
      try {
        await fn(store)
      } finally {
        globalThis.AudioBuffer = prevBuffer
        setRenderedSourceHost(prevHost)
      }
    })
  } finally {
    tab.close()
  }
}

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
      if (got[c][i] !== want[c][i]) assert.fail(`${what}: channel ${c} sample ${i} is ${got[c][i]}, not ${want[c][i]}`)
    }
  }
}

// ── The analysis, fed in pieces ─────────────────────────────────────────────

test('PowerCells: the cells do not depend on how the signal is handed over, and only lattice points are answered', () => {
  const n = 50_000
  const x = Float32Array.from({ length: n }, (_, i) => Math.sin(i * 0.37) * (1 + (i % 13)) / 13)
  const points = kwLatticePoints(n, 3200, 12800)
  const whole = new PowerCells(points)
  whole.push(x)
  assert.ok(whole.complete)
  for (const piece of [1, 7, 3199, 4097, 49_999]) {
    const cells = new PowerCells(points)
    for (let at = 0; at < n; at += piece) cells.push(x.subarray(at, Math.min(n, at + piece)))
    assert.ok(cells.complete)
    assert.deepEqual(cells.cells, whole.cells, `pieces of ${piece}`)
  }
  // A range is its samples' energy.
  let direct = 0
  for (let i = 3200; i < 9600; i++) direct += x[i] * x[i]
  assert.ok(Math.abs(whole.sum(3200, 9600) - direct) < 1e-9 * direct)
  assert.equal(whole.sum(-5, 0), 0)
  assert.equal(whole.sum(6400, n + 99), whole.sum(6400, n))
  assert.throws(() => whole.sum(3201, 9600), /not a point/)
})

test('kwLatticePoints: every range the short-term curve and the clips ask about, at rates where the window is not a whole number of hops', () => {
  for (const rate of [8000, 11025, 22050, 32000, 44100, 48000, 96000]) {
    const hop = Math.round(0.1 * rate)
    const win = Math.round(0.4 * rate)
    const n = Math.round(12.34 * rate)
    const points = new Set(kwLatticePoints(n, hop, win))
    const half = Math.floor(win / 2)
    for (let h = 0; h < Math.floor(n / hop); h++) {
      const centre = h * hop + Math.floor(hop / 2)
      assert.ok(points.has(Math.max(0, centre - half)), `${rate}: window start of hop ${h}`)
      assert.ok(points.has(Math.min(n, centre + half)), `${rate}: window end of hop ${h}`)
      assert.ok(points.has(h * hop))
    }
    assert.ok(points.has(n))
  }
})

test('GapPowerSums: each listed window is BlockPowerSum\'s sum to the bit, also where a window holds whole blocks', () => {
  const n = 120_000
  const x = Float32Array.from({ length: n }, (_, i) => Math.sin(i * 0.011) * 0.4 + ((i * 7919) % 101) / 5000)
  const whole = buildPowerSum(x)
  // 1,000 is under a block; 9,000 holds one or two whole blocks.
  for (const win of [1000, 9000]) {
    const gaps = [{ lo: 3000, hi: 30_500 }, { lo: 30_500 + 4096, hi: 31_000 + 4096 }, { lo: 70_000, hi: 119_999 }]
    for (const piece of [1, 613, 4096, 50_000, n]) {
      if (piece === 1 && win === 9000) continue
      const sums = new GapPowerSums(n, gaps, win)
      for (let at = 0; at < n; at += piece) sums.push(x.subarray(at, Math.min(n, at + piece)))
      assert.ok(sums.complete)
      const stride = Math.floor(win / 4)
      let asked = 0
      for (const { lo, hi } of gaps) {
        if (hi - lo <= win) continue
        for (let s = lo; s + win <= hi; s += stride, asked++) {
          assert.equal(sums.meanSquare(s, s + win), whole.meanSquare(s, s + win), `win ${win}, pieces of ${piece}, window at ${s}`)
        }
      }
      assert.ok(asked > 20)
      assert.throws(() => sums.sum(3001, 3001 + win), /not a listed window/)
    }
  }
})

test('the analysis fed in pieces is the analysis of the whole signal, and solves to the same curve', () => {
  for (const rate of [11025, 32000, 48000]) {
    const { audio, frameVoiced } = speech(rate, 45)
    const input = { sampleRate: rate, frameVoiced, frameDurationS: FRAME_S, noiseFloorDbfs: -62 }
    const whole = prepareAutoLevel({ ...input, audio })
    assert.equal(whole.applicable, true)
    assert.ok(whole.clips.length >= 8)
    const want = solveAutoLevel(whole, AUTOLEVEL_DEFAULTS)
    assert.equal(want.applied, true)
    assert.ok(want.segments.length > 8)
    for (const piece of [977, 65_536, 100_003]) {
      const plan = planAutoLevel({ ...input, totalSamples: audio.length })
      const analysis = createAutoLevelAnalysis(plan)
      for (let at = 0; at < audio.length; at += piece) analysis.push(audio.subarray(at, Math.min(audio.length, at + piece)))
      const got = analysis.finish(-62)
      assert.deepEqual(facts(got), facts(whole), `${rate} Hz, pieces of ${piece}`)
      for (const config of [AUTOLEVEL_DEFAULTS, { ...AUTOLEVEL_DEFAULTS, target_mode: 'rolling', deadband_db: 0.5, max_up_db: 9 }]) {
        assert.deepEqual(solveAutoLevel(got, config), solveAutoLevel(whole, config), `${rate} Hz, pieces of ${piece}`)
      }
    }
  }
})

test('an analysis that was not given the whole region says so', () => {
  const { audio, frameVoiced } = speech(SR, 20)
  const plan = planAutoLevel({ totalSamples: audio.length, sampleRate: SR, frameVoiced, frameDurationS: FRAME_S })
  const analysis = createAutoLevelAnalysis(plan)
  analysis.push(audio.subarray(0, audio.length - 5000))
  assert.throws(() => analysis.finish(-60), /whole region/)
})

// ── The Auto Leveler over a timeline on disk ────────────────────────────────

test('Auto Leveler: a streamed region is analysed and levelled as the in-memory one', async () => {
  await withStore(async (store) => {
    const seconds = 40
    const { audio, frameVoiced: sourceMask } = speech(SR, seconds)
    store.put('v', fakeAudioBuffer(audio.length, 2, SR, (c, i) => audio[i] * (c ? 0.8 : 1)))
    // A cut out of the middle, so the timeline is not the source.
    const segments = [
      { id: 's1', sourceBufferId: 'v', sourceStart: 0, sourceEnd: 15, outputStart: 0 },
      { id: 's2', sourceBufferId: 'v', sourceStart: 17.5, sourceEnd: seconds, outputStart: 15 },
    ]
    const [start, end] = [0.5, 37]
    // The mask of the region: the source's, with the cut taken out and the region's start taken off.
    const cutFrom = 15 / FRAME_S, cutTo = 17.5 / FRAME_S, lead = start / FRAME_S
    const frameVoiced = Uint8Array.from([...sourceMask.subarray(0, cutFrom), ...sourceMask.subarray(cutTo)]).subarray(lead, lead + Math.floor((end - start) / FRAME_S))
    const input = { frameVoiced, frameDurationS: FRAME_S, noiseFloorDbfs: -58 }

    const data = await readRegion(segments, start, end, SR, 2)
    const whole = prepareAutoLevel({ ...input, sampleRate: SR, audio: monoMixdown(data) })
    const want = solveAutoLevel(whole, AUTOLEVEL_DEFAULTS)
    assert.equal(want.applied, true)

    await store.evict(['v'])
    let last = 0
    const prepared = await streamAutoLevelPrepare(segments, start, end, SR, 2, { ...input, windowFrames: 4096, onProgress: (p) => { last = p } })
    assert.equal(last, 1)
    assert.deepEqual(facts(prepared), facts(whole))
    const solved = solveAutoLevel(prepared, AUTOLEVEL_DEFAULTS)
    assert.deepEqual(solved, want)

    const rendered = await streamAutoLevelApply(segments, start, end, solved.segments, start, SR, 2, { windowFrames: 4096 })
    const levelled = applyGainSegments(data, want.segments, data[0].length, 0)
    assertSame(await samplesOf(store, rendered), levelled, 'the levelled region')
    assert.ok(levelled[0].some((v, i) => v !== data[0][i]), 'the curve changed something')

    // Part of the analysed span: the curve stays on the audio it was solved from.
    const part = await streamAutoLevelApply(segments, 12.25, 20, solved.segments, start, SR, 2, { windowFrames: 5000 })
    const partData = await readRegion(segments, 12.25, 20, SR, 2)
    assertSame(await samplesOf(store, part), applyGainSegments(partData, want.segments, partData[0].length, Math.round((12.25 - start) * SR)), 'part of the region')

    // Too little speech: declined before any audio is read.
    const declined = await streamAutoLevelPrepare(segments, start, end, SR, 2, { ...input, frameVoiced: new Uint8Array(frameVoiced.length) })
    assert.equal(declined.applicable, false)
    assert.equal(declined.reason, 'insufficient_voiced_audio')
  })
})

// ── Mix Paste ───────────────────────────────────────────────────────────────

test('Mix Paste: a streamed mix is the in-memory mix, at the clip\'s own rate and channel count, past the end of the file too', async () => {
  await withStore(async (store) => {
    const tone = (f, a) => (c, i) => a * Math.sin(i * f + c) + (i % 501 === 0 ? 0.2 : 0)
    store.put('file2', fakeAudioBuffer(9 * SR, 2, SR, tone(0.013, 0.4)))
    store.put('file1', fakeAudioBuffer(9 * SR, 1, SR, tone(0.017, 0.4)))
    store.put('same2', fakeAudioBuffer(5 * SR, 2, SR, tone(0.21, 0.3)))
    store.put('same1', fakeAudioBuffer(5 * SR, 1, SR, tone(0.19, 0.3)))
    store.put('fast2', fakeAudioBuffer(5 * 48000, 2, 48000, tone(0.09, 0.3)))
    store.put('slow1', fakeAudioBuffer(5 * 22050, 1, 22050, tone(0.12, 0.3)))
    const timeline = id => [
      { id: 't1', sourceBufferId: id, sourceStart: 0, sourceEnd: 4, outputStart: 0 },
      { id: 't2', sourceBufferId: null, duration: 0.5, outputStart: 4 },
      { id: 't3', sourceBufferId: id, sourceStart: 5, sourceEnd: 9, outputStart: 4.5 },
    ]
    const clipOf = (id, channels, sampleRate) => ({
      segments: [
        { id: 'c1', sourceBufferId: id, sourceStart: 0.25, sourceEnd: 2, outputStart: 0 },
        { id: 'c2', sourceBufferId: id, sourceStart: 3, sourceEnd: 4.6, outputStart: 1.75 },
      ],
      duration: 3.35, channels, sampleRate,
    })
    const cases = [
      ['stereo into stereo', 'file2', 2, clipOf('same2', 2, SR), 1.3, -6],
      ['mono into stereo', 'file2', 2, clipOf('same1', 1, SR), 0.777, 3],
      ['stereo into mono', 'file1', 1, clipOf('same2', 2, SR), 2, 0],
      ['48 kHz stereo into 32 kHz', 'file2', 2, clipOf('fast2', 2, 48000), 1.3, -3],
      ['22.05 kHz mono into 32 kHz mono', 'file1', 1, clipOf('slow1', 1, 22050), 4.2, 0],
      ['48 kHz stereo into mono, past the end', 'file1', 1, clipOf('fast2', 2, 48000), 7, 6],
      ['at the very end', 'file2', 2, clipOf('same2', 2, SR), 8.5, 0],
    ]
    for (const [what, id, channels, clip, start, levelDb] of cases) {
      const segments = timeline(id)
      const base = await readRegion(segments, start, start + clip.duration, SR, channels)
      const add = await readRegion(clip.segments, 0, clip.duration, clip.sampleRate, clip.channels)
      const peak = mixPasteChannels(base, add, clip.sampleRate, SR, levelDb)
      for (const windowFrames of [3000, 1 << 18]) {
        const rendered = await streamMixPaste(segments, start, clip, levelDb, SR, channels, { windowFrames })
        assertSame(await samplesOf(store, rendered), base, `${what}, windows of ${windowFrames}`)
        assert.equal(rendered.peak, peak, `${what}: peak`)
        store.delete(rendered.id)
      }
    }
  })
})
