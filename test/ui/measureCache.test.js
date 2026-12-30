/**
 * Whole-region measurements that do not re-read the audio: the peak taken
 * from a source's peak cache (analysisWindow.js) and answers remembered per
 * stretch of timeline (measureCache.js).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'

const SR = 32000
const { regionPeakDb, regionPeakSteps, setSourcePeakLookup } = await import('../../src/audio/analysisWindow.js')
const { peakBuilder } = await import('../../src/audio/peakBuilder.js')
const { measured, regionKey, clearMeasured } = await import('../../src/audio/measureCache.js')
const { withRegionSteps } = await import('../../src/audio/regionAudio.js')
const { copySamples } = await import('../../src/audio/sources.js')

/** Noise with one tall sample per channel, at a place of the caller's choosing. */
function source(frames, spikes) {
  let s = 7
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1
  const noise = Array.from({ length: 2 }, () => Float32Array.from({ length: frames }, () => 0.2 * rnd()))
  spikes.forEach(([c, i, v]) => { noise[c][i] = v })
  return fakeAudioBuffer(frames, 2, SR, (c, i) => noise[c][i])
}

function cacheOf(store, id, frames) {
  const b = peakBuilder(2, 256, frames)
  const data = [new Float32Array(frames), new Float32Array(frames)]
  copySamples(id, 0, 0, frames, data[0])
  copySamples(id, 1, 0, frames, data[1])
  b.add(0, data[0])
  b.add(1, data[1])
  return { samplesPerPx: 256, channels: b.finish() }
}

/** Run the steps, counting the samples they asked to read. */
function scan(segments, start, end) {
  const steps = regionPeakSteps(segments, start, end, SR, 2)
  let read = 0
  let step = steps.next()
  while (!step.done) {
    for (const [a, b] of step.value ?? []) read += Math.round((b - a) * SR)
    step = steps.next()
  }
  return { peakDb: step.value, read }
}

test('the region peak comes from the peak cache, and is the scanned peak exactly', async () => {
  await withChunkedStore(1000, async (store) => {
    const frames = 6 * SR
    // Spikes inside the cached cells, in a part cell at a segment's start, and outside the region.
    const spikes = [[0, 3 * SR + 77, 0.71], [1, 100, -0.93], [0, 5 * SR + 1000, 0.99], [1, SR + 10, -0.64]]
    store.put('a', source(frames, spikes))
    const cache = cacheOf(store, 'a', frames)
    const timelines = [
      [[{ id: 's', sourceBufferId: 'a', sourceStart: 0, sourceEnd: 6, outputStart: 0 }], 0, 6],
      [[{ id: 's', sourceBufferId: 'a', sourceStart: 0, sourceEnd: 6, outputStart: 0 }], 0.5, 4.9],
      // Off the cell grid at both ends, the spike at SR + 10 in the first part cell.
      [[{ id: 's', sourceBufferId: 'a', sourceStart: (SR + 3) / SR, sourceEnd: 4.4, outputStart: 0 }], 0, 3.2],
      [[
        { id: 's1', sourceBufferId: 'a', sourceStart: 2, sourceEnd: 4, outputStart: 0 },
        { id: 's2', sourceBufferId: null, duration: 1, outputStart: 2 },
        { id: 's3', sourceBufferId: 'a', sourceStart: 0, sourceEnd: 0.004, outputStart: 3 },
      ], 0, 3.004],
    ]
    for (const [segments, start, end] of timelines) {
      const want = regionPeakDb(segments, start, end, SR, 2)
      const plain = scan(segments, start, end)
      assert.equal(plain.peakDb, want)
      const prev = setSourcePeakLookup(id => (id === 'a' ? cache : null))
      try {
        const fast = scan(segments, start, end)
        assert.equal(fast.peakDb, want, `peak of ${start}–${end}`)
        assert.equal(withRegionSteps(segments, start, end, () => regionPeakSteps(segments, start, end, SR, 2)), want)
        if (end - start > 1) assert.ok(fast.read <= 2 * 256 * segments.length, `read ${fast.read} samples of ${plain.read}`)
      } finally {
        setSourcePeakLookup(prev)
      }
    }
    // A cache shorter than the source is not trusted.
    const short = { ...cache, channels: cache.channels.map(d => d.subarray(0, 64)) }
    const prev = setSourcePeakLookup(() => short)
    try {
      const [segments, start, end] = timelines[0]
      assert.equal(scan(segments, start, end).peakDb, regionPeakDb(segments, start, end, SR, 2))
    } finally {
      setSourcePeakLookup(prev)
    }
  })
})

test('a measurement is remembered per stretch of timeline, shared while in flight, forgotten on failure', async () => {
  clearMeasured()
  const segs = [
    { id: 'x', sourceBufferId: 'a', sourceStart: 0, sourceEnd: 4, outputStart: 0 },
    { id: 'y', sourceBufferId: 'b', sourceStart: 1, sourceEnd: 3, outputStart: 4 },
  ]
  let runs = 0
  const compute = () => ++runs
  assert.equal(measured('k', segs, 0, 6, [SR, 2], compute), 1)
  assert.equal(measured('k', segs, 0, 6, [SR, 2], compute), 1)
  // Segment ids do not matter; the audio does.
  assert.equal(measured('k', segs.map(s => ({ ...s, id: s.id + '2' })), 0, 6, [SR, 2], compute), 1)
  assert.equal(measured('k', segs, 0, 6, [SR, 1], compute), 2, 'another channel count')
  assert.equal(measured('other', segs, 0, 6, [SR, 2], compute), 3, 'another kind')
  assert.equal(measured('k', segs, 0, 5, [SR, 2], compute), 4, 'another span')
  // An edit outside the span keeps the answer; one inside does not.
  assert.equal(regionKey(segs, 0, 4), regionKey([segs[0], { ...segs[1], sourceBufferId: 'c' }], 0, 4))
  assert.notEqual(regionKey(segs, 0, 6), regionKey([segs[0], { ...segs[1], sourceBufferId: 'c' }], 0, 6))
  assert.notEqual(regionKey(segs, 0, 6), regionKey([{ ...segs[0], sourceStart: 0.5, sourceEnd: 4.5 }, segs[1]], 0, 6))

  let release
  let asked = 0
  const slow = () => { asked++; return new Promise((res) => { release = res }) }
  const first = measured('p', segs, 0, 6, [], slow)
  const second = measured('p', segs, 0, 6, [], slow)
  assert.equal(first, second)
  assert.equal(asked, 1)
  release(42)
  assert.equal(await first, 42)
  assert.equal(measured('p', segs, 0, 6, [], slow), 42, 'the plain value once settled')

  const failing = measured('f', segs, 0, 6, [], () => Promise.reject(new Error('no')))
  await assert.rejects(failing)
  assert.equal(measured('f', segs, 0, 6, [], () => 9), 9)
  clearMeasured()
})
