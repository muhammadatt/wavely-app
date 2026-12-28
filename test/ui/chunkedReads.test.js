/**
 * Every reader of timeline audio, run over sources stored in chunks of several
 * sizes: the results must be IDENTICAL to the one-chunk store's, sample for
 * sample (docs/disk-backed-audio-stage-2.md, step 2). Chunk sizes here are
 * tiny, so a few thousand frames cross many chunk edges, including a
 * one-frame chunk, where every sample is its own.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { regionAlignDb, regionPeakDb } from '../../src/audio/analysisWindow.js'
import { compactClips } from '../../src/audio/clips.js'
import { joinPatch, smoothJoins } from '../../src/audio/joins.js'
import { clipToMono } from '../../src/audio/monoClip.js'
import { audioSegment, recalcOutputStarts, silenceSegment } from '../../src/audio/operations.js'
import { planPlayback, SEAM_GUARD_SAMPLES } from '../../src/audio/playbackPlan.js'
import { renderRegionToBuffer } from '../../src/audio/regionRender.js'
import { peakColumns, waveColumns } from '../../src/audio/renderer.js'
import { measureBandSpectrum } from '../../src/audio/saturationBenchAnalysis.js'
import { copySamples, forEachRun, sourceInfo, sourcePieces, sourceSamples } from '../../src/audio/sources.js'
import { readTimeline } from '../../src/audio/spectrogramTiles.js'
import { readTimelineEnvelope } from '../../src/audio/timelineEnvelope.js'
import { zeroCrossingNear } from '../../src/audio/zeroCross.js'
import { EvictedBufferError } from '../../src/platform/bufferStore.js'
import { peaksOf, PEAK_SAMPLES } from '../../src/audio/monoClip.js'
import { createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'

const SR = 48000
const WHOLE = 1 << 30
const SIZES = [WHOLE, 1000, 333, 64, 1]

/** Deterministic, never zero for long, different per channel. */
const voice = seed => (c, i) => 0.6 * Math.sin(seed + i * (0.021 + c * 0.004)) + 0.25 * Math.sin(i * 0.33 + c) + ((i * 2654435761 + seed * 97 + c) % 1000) / 9000

/** Two sources and a timeline that cuts, repeats and pauses them. All edges on the sample grid. */
function build(store) {
  const A = fakeAudioBuffer(9600, 2, SR, voice(1))  // 0.2 s stereo
  const B = fakeAudioBuffer(4800, 1, SR, voice(2))  // 0.1 s mono
  store.put('A', A)
  store.put('B', B)
  const f = n => n / SR
  const segments = recalcOutputStarts([
    audioSegment({ id: 's1', bufferId: 'A', sourceStart: f(480), sourceEnd: f(2891) }),
    silenceSegment({ id: 's2', duration: f(500) }),
    audioSegment({ id: 's3', bufferId: 'B', sourceStart: 0, sourceEnd: f(2000) }),
    audioSegment({ id: 's4', bufferId: 'A', sourceStart: f(999), sourceEnd: f(9600) }),
    audioSegment({ id: 's5', bufferId: 'B', sourceStart: f(3001), sourceEnd: f(4800) }),
  ])
  const duration = segments.reduce((sum, s) => sum + (s.duration ?? s.sourceEnd - s.sourceStart), 0)
  const peakCaches = new Map([['A', { samplesPerPx: PEAK_SAMPLES, channels: [0, 1].map(c => peaksOf(A.getChannelData(c))) }]])
  return { A, B, segments, duration, peakCaches }
}

/** `read(ctx)` at every chunk size; every result must deep-equal the one-chunk store's. */
async function sameAtEverySize(read) {
  let want
  for (const size of SIZES) {
    const got = await withChunkedStore(size, store => read(build(store), store))
    if (size === WHOLE) want = got
    else assert.deepEqual(got, want, `chunks of ${size} frame(s)`)
  }
  return want
}

test('renderRegionToBuffer: whole file and odd regions', async () => {
  const want = await sameAtEverySize(({ segments, duration }) => [
    renderRegionToBuffer(segments, 0, duration, SR, 2),
    renderRegionToBuffer(segments, 0.0123, 0.0871, SR, 2),
    renderRegionToBuffer(segments, 0.05, duration + 0.01, SR, 1),
  ])
  // And it is the audio: the first piece is A from frame 480.
  await withChunkedStore(333, (store) => {
    const { A } = build(store)
    assert.deepEqual(want[0][1].subarray(0, 2411), A.getChannelData(1).subarray(480, 2891))
  })
})

test('readTimeline, the envelope, peak and gated level', async () => {
  await sameAtEverySize(({ segments, duration }) => {
    const frames = new Float32Array(4096)
    readTimeline(segments, SR, 1, 1500, frames, 10, 4000)
    return {
      frames,
      envelope: readTimelineEnvelope(segments, 0, duration, 137),
      zoomed: readTimelineEnvelope(segments, 0.049, 0.004, 64),
      peak: regionPeakDb(segments, 0, duration, SR, 2),
      partPeak: regionPeakDb(segments, 0.02, 0.09, SR, 2),
      align: regionAlignDb(segments, 0, duration, SR, 2),
      spectrum: measureBandSpectrum(segments, 0, duration, SR, 2),
    }
  })
})

test('the whole-file waveform, with and without a peak cache', async () => {
  await sameAtEverySize(({ segments, duration, peakCaches }) => ({
    raw: waveColumns(segments, new Map(), SR, duration, 211),
    cached: waveColumns(segments, peakCaches, SR, duration, 40),
    bars: peakColumns(segments, peakCaches, SR, duration, 97),
  }))
})

test('zero crossings near an edge', async () => {
  await sameAtEverySize(({ segments, duration }) =>
    [0.004, 0.0502, 0.071, 0.12, duration - 0.003].flatMap(t => [-1, 1].map(dir => zeroCrossingNear(segments, t, dir, { sampleRate: SR, duration }))))
})

test('joins: the crossfade patch and the smoothed timeline', async () => {
  await sameAtEverySize(({ segments }) => {
    const patches = []
    for (let i = 0; i + 1 < segments.length; i++) patches.push(joinPatch(segments[i], segments[i + 1], SR, 2))
    const times = segments.slice(1).map(s => s.outputStart)
    const smoothed = smoothJoins(segments, times, { sampleRate: SR, channels: 2, makeBuffer: (numberOfChannels, length, sampleRate) => plainBuffer(numberOfChannels, length, sampleRate) })
    return {
      patches,
      // Ids are random; what must agree is the audio and where it sits.
      layout: smoothed.segments.map(s => [s.sourceStart, s.sourceEnd, s.outputStart, s.duration]),
      added: smoothed.added.map(a => [a.buffer.length, ...a.buffer.data, a.peaks]),
    }
  })
})

test('a clip mixed to mono, and a clip compacted into a buffer of its own', async () => {
  await sameAtEverySize(({ segments }) => {
    const clip = [segments[0], segments[3]]
    const mono = clipToMono(clip, (length, sampleRate) => plainBuffer(1, length, sampleRate))
    const clips = [{ id: 'c', segments: [{ ...segments[3], sourceStart: 1200 / SR, sourceEnd: 2900 / SR }] }]
    const added = compactClips(clips, { heldIds: new Set(), makeBuffer: plainBuffer })
    return {
      mono: [...mono.buffers.values()].map(b => [...b.data]),
      monoLayout: mono.segments.map(s => [s.sourceStart, s.sourceEnd]),
      compact: added.map(a => [...a.buffer.data]),
      compactLayout: clips[0].segments.map(s => [s.sourceStart, s.sourceEnd]),
    }
  })
})

/** A buffer the code under test fills with copyToChannel; `data` holds its channels. */
function plainBuffer(numberOfChannels, length, sampleRate) {
  const data = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
  return {
    numberOfChannels, length, sampleRate, duration: length / sampleRate, data,
    getChannelData: c => data[c],
    copyToChannel: (src, c) => data[c].set(src),
  }
}

/** What a plan plays, as samples: each node's frames laid at its start frame. */
function renderPlan(plan, rate, frames, channel) {
  const out = new Float32Array(frames)
  const written = new Uint8Array(frames)
  for (const piece of plan) {
    const when = piece.when * rate
    const offset = piece.offset * rate
    const n = piece.duration * rate + SEAM_GUARD_SAMPLES
    for (const [name, v] of [['when', when], ['offset', offset], ['duration', n]]) {
      assert.ok(Math.abs(v - Math.round(v)) < 1e-6, `a piece's ${name} is a whole number of frames (${v})`)
    }
    const data = piece.buffer.getChannelData(Math.min(channel, piece.buffer.numberOfChannels - 1))
    assert.ok(Math.round(offset) + Math.round(n) <= data.length, 'a piece stays inside its buffer')
    for (let i = 0; i < Math.round(n); i++) {
      const at = Math.round(when) + i
      assert.equal(written[at], 0, `frame ${at} is played by one node only`)
      written[at] = 1
      out[at] = data[Math.round(offset) + i]
    }
    assert.ok(Math.abs(piece.endsAt * rate - (Math.round(when) + Math.round(n))) < 1e-6)
  }
  return out
}

test('the playback plan plays exactly what a render reads, one node per piece', async () => {
  const at = 1000 / SR
  for (const size of SIZES) {
    await withChunkedStore(size, (store) => {
      const { segments, duration } = build(store)
      const total = Math.round(duration * SR)
      for (const [from, to] of [[0, duration], [1234 / SR, 9000 / SR], [2411 / SR, duration], [0.0503, 0.2]]) {
        const plan = planPlayback(segments, from, to, at, SR)
        const first = Math.round(from * SR)
        const last = Math.min(total, Math.round(to * SR))
        for (const ch of [0, 1]) {
          const heard = renderPlan(plan, SR, 1000 + total + 10, ch)
          const want = renderRegionToBuffer(segments, first / SR, last / SR, SR, 2)[ch]
          // Timeline frame `first` sounds at context frame round(at·r − from·r) + first.
          const start = Math.round((at - from) * SR) + first
          assert.deepEqual(heard.subarray(start, start + (last - first)), want.subarray(0, last - first), `chunks of ${size}, ${from} to ${to}, channel ${ch}`)
          assert.ok(heard.subarray(0, start).every(v => v === 0) && heard.subarray(start + (last - first)).every(v => v === 0), 'nothing outside the pass')
        }
      }
      // One node per piece: a segment of n frames from `a` crosses floor((a+n-1)/size) - floor(a/size) chunk edges.
      const plan = planPlayback(segments, 0, duration, at, SR)
      let pieces = 0
      for (const seg of segments) {
        if (!seg.sourceBufferId) continue
        const a = Math.round(seg.sourceStart * SR)
        const b = Math.round(seg.sourceEnd * SR)
        pieces += Math.floor((b - 1) / size) - Math.floor(a / size) + 1
      }
      assert.equal(plan.length, pieces, `chunks of ${size}`)
    })
  }
})

test('a pass that starts between two frames still plays whole samples, and a loop repeat lands on the next frame', async () => {
  await withChunkedStore(333, (store) => {
    const { segments } = build(store)
    const from = 1234.4 / SR
    const to = 9000 / SR
    const at = 128 * 7 / SR
    const plan = planPlayback(segments, from, to, at, SR)
    for (const piece of plan) {
      assert.ok(Math.abs(piece.when * SR - Math.round(piece.when * SR)) < 1e-6)
      assert.ok(Math.abs(piece.offset * SR - Math.round(piece.offset * SR)) < 1e-6)
    }
    // Never before `at`: a node asked to start in the past starts late, on top of the next one.
    assert.ok(plan.every(p => p.when >= at - 1e-9))

    // The repeat [loopFrom, to) is scheduled at this pass's end, as playback.js does.
    const loopFrom = 2000 / SR
    const lastFrame = Math.max(...plan.map(p => Math.round(p.endsAt * SR)))
    const repeat = planPlayback(segments, loopFrom, to, at + (to - from), SR)
    assert.equal(Math.min(...repeat.map(p => Math.round(p.when * SR))), lastFrame, 'no gap and no overlap at the seam')
  })
})

test('a source at another rate than the context is one node per segment, over the whole source', async () => {
  await withChunkedStore(1000, (store) => {
    store.put('C', fakeAudioBuffer(4410, 1, 44100, voice(4)))
    const segments = [audioSegment({ id: 'c', bufferId: 'C', sourceStart: 0.01, sourceEnd: 0.09, outputStart: 0 })]
    const plan = planPlayback(segments, 0.02, 0.08, 5, SR)
    assert.equal(plan.length, 1)
    assert.deepEqual({ ...plan[0], duration: undefined }, { sourceId: 'C', whole: true, when: 5, offset: 0.03, duration: undefined, endsAt: 5 + 0.06 })
    assert.ok(Math.abs(plan[0].duration - (0.06 - SEAM_GUARD_SAMPLES / 44100)) < 1e-12)
  })
})

test('the accessors: runs, pieces and views', async () => {
  await withChunkedStore(10, (store) => {
    const a = fakeAudioBuffer(35, 2, SR, (c, i) => c * 100 + i)
    store.put('a', a)
    const runs = []
    forEachRun('a', 1, 8, 31, (data, from, to, at) => runs.push([data.length, from, to, at, data[from]]))
    assert.deepEqual(runs, [[10, 8, 10, 8, 108], [10, 0, 10, 10, 110], [10, 0, 10, 20, 120], [5, 0, 1, 30, 130]])
    // A channel the source lacks reads its last one.
    assert.deepEqual([...sourceSamples('a', 5, 9, 12)], [109, 110, 111])
    // Inside one chunk: a view of the stored audio, no copy.
    const view = sourceSamples('a', 0, 12, 18)
    assert.equal(view.buffer, store.chunk('a', 1).getChannelData(0).buffer)
    assert.deepEqual([...view], [12, 13, 14, 15, 16, 17])
    // Clamped to the source at both ends.
    assert.deepEqual([...sourceSamples('a', 0, -4, 3)], [0, 1, 2])
    assert.deepEqual([...sourceSamples('a', 0, 33, 99)], [33, 34])
    assert.equal(sourceSamples('a', 0, 40, 50).length, 0)
    assert.deepEqual(sourcePieces('a', 8, 23).map(p => [p.buffer === store.chunk('a', Math.floor(p.at / 10)), p.from, p.to, p.at]),
      [[true, 8, 10, 8], [true, 0, 10, 10], [true, 0, 3, 20]])
    const out = new Float32Array(6).fill(-1)
    assert.equal(copySamples('a', 0, 33, 4, out, 1), 2)
    assert.deepEqual([...out], [-1, 33, 34, -1, -1, -1])
    assert.deepEqual(sourceInfo('a'), { sampleRate: SR, channels: 2, length: 35, duration: 35 / SR, resident: true })
  })
})

test('a read that meets a chunk out of memory throws; it never reads silence', async () => {
  const disk = new Map()
  await withChunkedStore(1000, async (store) => {
    const { segments, duration } = build(store)
    store.setHot([])
    await store.evict('A')
    assert.throws(() => renderRegionToBuffer(segments, 0, duration, SR, 2), EvictedBufferError)
    assert.throws(() => planPlayback(segments, 0, duration, 0, SR), EvictedBufferError)
    // A region that only touches B still reads.
    const b = segments[2]
    assert.ok(renderRegionToBuffer(segments, b.outputStart, b.outputStart + 0.01, SR, 1)[0].some(v => v !== 0))
  }, {
    createBuffer: createFakeBuffer,
    disk: {
      async write(id, chunks) { const parts = []; for await (const c of chunks) parts.push(Buffer.from(c)); disk.set(id, Buffer.concat(parts)) },
      async read(id, at, n) { const b = disk.get(id).subarray(at, at + n); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) },
      async size(id) { return disk.get(id)?.length ?? null },
      async remove(id) { disk.delete(id) },
    },
  })
})

test('by chunk, without touching audio: where a range lies, a chunk or null, and a hold that loads', async () => {
  const { chunkBuffer, chunkCount, chunkRuns, holdChunks, holdScratchSource } = await import('../../src/audio/sources.js')
  const disk = new Map()
  await withChunkedStore(10, async (store) => {
    store.put('a', fakeAudioBuffer(35, 1, SR, (c, i) => i))
    assert.deepEqual(chunkRuns('a', 8, 23), [
      { chunk: 0, from: 8, to: 10, at: 8 }, { chunk: 1, from: 0, to: 10, at: 10 }, { chunk: 2, from: 0, to: 3, at: 20 },
    ])
    assert.deepEqual(chunkRuns('a', 30, 99), [{ chunk: 3, from: 0, to: 5, at: 30 }])
    assert.equal(chunkCount('a'), 4)
    assert.equal(chunkBuffer('a', 1), store.chunk('a', 1))

    store.setHot([])
    await store.evict('a')
    // The plan needs no audio in memory; the buffer is simply not there.
    assert.equal(chunkRuns('a', 8, 23).length, 3)
    assert.equal(chunkBuffer('a', 1), null)
    const held = holdChunks('a', 1, 2, 'a test')
    await held.ready
    assert.deepEqual([0, 1, 2, 3].map(n => chunkBuffer('a', n) !== null), [false, true, true, false])
    await store.evict('a')
    assert.ok(chunkBuffer('a', 1), 'held: it cannot leave')
    held.release()
    await store.evict('a')
    assert.equal(chunkBuffer('a', 1), null)

    // A scratch source is one chunk, always there.
    const scratch = fakeAudioBuffer(12, 1, SR)
    const drop = holdScratchSource('scratch-1', scratch)
    assert.deepEqual(chunkRuns('scratch-1', 3, 40), [{ chunk: 0, from: 3, to: 12, at: 3 }])
    assert.equal(chunkBuffer('scratch-1', 0), scratch)
    await holdChunks('scratch-1', 0).ready
    drop()
    assert.throws(() => chunkRuns('nope', 0, 1))
  }, {
    disk: {
      async write(id, chunks) { const parts = []; for await (const c of chunks) parts.push(Buffer.from(c)); disk.set(id, Buffer.concat(parts)) },
      async read(id, at, n) { const b = disk.get(id).subarray(at, at + n); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) },
      async size(id) { return disk.get(id)?.length ?? null },
      async remove(id) { disk.delete(id) },
    },
  })
})
