/**
 * The source store: sources cut into chunks over the chunk (buffer) store
 * (src/platform/sourceStore.js; docs/disk-backed-audio-stage-2.md, step 2).
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BufferLostError, EvictedBufferError, UnknownBufferError } from '../../src/platform/bufferStore.js'
import { chunkCountOf, chunkIdOf, createSourceStore, SOURCE_CHUNK_FRAMES } from '../../src/platform/sourceStore.js'
import { openSpillStore, SPILL_ROOT } from '../../src/platform/spillStore.js'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'

const noise = seed => (c, i) => Math.sin(seed + c * 7.1 + i * 0.37) * 0.8

async function diskStore(options = {}) {
  const origin = createFakeOrigin()
  const tab = origin.openTab()
  const disk = await openSpillStore({ sessionId: 's1', nav: tab.nav, createWorker: tab.createWorker })
  const store = createSourceStore({ createBuffer: createFakeBuffer, disk, ...options })
  const files = () => [...(origin.fileAt(SPILL_ROOT, 's1')?.children?.keys() ?? [])].sort()
  return { store, disk, files, tab }
}

test('a source is cut into chunks of chunkFrames; the last holds what is left', () => {
  const store = createSourceStore({ chunkFrames: 1000, createBuffer: createFakeBuffer })
  const a = fakeAudioBuffer(2500, 2, 48000, noise(1))
  store.put('a', a)

  assert.deepEqual(store.shape('a'), { sampleRate: 48000, channels: 2, length: 2500, chunkFrames: 1000, chunks: 3 })
  assert.equal(Object.isFrozen(store.shape('a')), true)
  assert.deepEqual([0, 1, 2].map(n => store.chunk('a', n).length), [1000, 1000, 500])
  assert.throws(() => store.chunk('a', 3), RangeError)
  assert.equal(store.meta('a').bytes, 2500 * 2 * 4)
  assert.equal(store.meta('a').resident, true)
  assert.equal(store.isResident('a'), true)
  assert.deepEqual({ count: store.stats.count, chunkCount: store.stats.chunkCount, residentBytes: store.stats.residentBytes },
    { count: 1, chunkCount: 3, residentBytes: 2500 * 2 * 4 })

  // Every sample is where it was.
  for (let c = 0; c < 2; c++) {
    const back = new Float32Array(2500)
    assert.equal(store.copySamples('a', c, 0, 2500, back), 2500)
    assert.deepEqual(back, a.getChannelData(c))
  }
  // No whole buffer exists for it.
  assert.throws(() => store.buffer('a'), /stored in 3 chunks/)
  assert.equal(store.buffer('nope'), undefined)
  assert.equal(store.shape('nope'), null)
  assert.equal(store.isResident('nope'), null)
})

test('a source shorter than a chunk is one chunk: the very buffer it was put with', () => {
  const store = createSourceStore({ chunkFrames: 1000, createBuffer: () => { throw new Error('no copy is made') } })
  const a = fakeAudioBuffer(1000, 1)
  const empty = fakeAudioBuffer(0, 1)
  store.put('a', a)
  store.put('empty', empty)
  assert.equal(store.buffer('a'), a)
  assert.equal(store.chunk('a', 0), a)
  assert.equal(store.shape('a').chunks, 1)
  assert.equal(store.shape('empty').chunks, 1)
  assert.equal(store.buffer('empty'), empty)
  // Putting the same buffer again changes nothing.
  store.put('a', a)
  assert.equal(store.stats.chunkCount, 2)
})

test('the default chunk is 2^19 frames', () => {
  assert.equal(SOURCE_CHUNK_FRAMES, 524288)
  assert.equal(chunkCountOf(0), 1)
  assert.equal(chunkCountOf(SOURCE_CHUNK_FRAMES), 1)
  assert.equal(chunkCountOf(SOURCE_CHUNK_FRAMES + 1), 2)
  // An hour of audio at 48 kHz.
  assert.equal(chunkCountOf(3600 * 48000), 330)
})

test('copySamples crosses chunk edges, clamps to the source and leaves the rest of `out` alone', () => {
  const store = createSourceStore({ chunkFrames: 7, createBuffer: createFakeBuffer })
  const a = fakeAudioBuffer(30, 1, 48000, (c, i) => i + 1)
  store.put('a', a)
  for (const [start, length] of [[0, 30], [5, 4], [6, 2], [7, 7], [13, 9], [-3, 8], [25, 10], [40, 5], [-5, 3]]) {
    const out = new Float32Array(length + 4).fill(-1)
    const copied = store.copySamples('a', 0, start, length, out, 2)
    const want = new Float32Array(length + 4).fill(-1)
    let n = 0
    for (let i = 0; i < length; i++) {
      const at = start + i
      if (at >= 0 && at < 30) { want[2 + i] = at + 1; n++ }
    }
    assert.deepEqual(out, want, `start ${start}, length ${length}`)
    assert.equal(copied, n)
  }
  assert.throws(() => store.copySamples('nope', 0, 0, 1, new Float32Array(1)), UnknownBufferError)
})

test('replacing a source with shorter audio drops the chunks it no longer has', () => {
  const store = createSourceStore({ chunkFrames: 10, createBuffer: createFakeBuffer })
  store.put('a', fakeAudioBuffer(35, 1))
  assert.equal(store.stats.chunkCount, 4)
  const short = fakeAudioBuffer(12, 1, 48000, (c, i) => -i)
  store.put('a', short)
  assert.equal(store.stats.chunkCount, 2)
  assert.equal(store.stats.count, 1)
  assert.equal(store.stats.residentBytes, 12 * 4)
  const back = new Float32Array(12)
  store.copySamples('a', 0, 0, 12, back)
  assert.deepEqual(back, short.getChannelData(0))
  assert.equal(store.delete('a'), true)
  assert.equal(store.delete('a'), false)
  assert.deepEqual({ ...store.stats }, { count: 0, chunkCount: 0, residentBytes: 0, diskBytes: 0, diskState: 'unavailable' })
})

test('on disk a source is one file per chunk; evicted, its samples are refused, read cold, and load back identical', async () => {
  const { store, files, tab } = await diskStore({ chunkFrames: 1000 })
  const a = fakeAudioBuffer(2500, 2, 48000, noise(3))
  store.put('a', a)
  const events = []
  for (const name of ['evicted', 'loaded', 'lost']) store.on(name, e => events.push(`${name}:${e.id}:${e.chunk}`))

  assert.equal(await store.persist('a'), true)
  assert.deepEqual(files(), ['a.c0.f32', 'a.c1.f32', 'a.c2.f32'])
  assert.equal(store.meta('a').onDisk, true)
  assert.equal(store.meta('a').resident, true)
  assert.equal(store.stats.diskBytes, 2500 * 2 * 4)

  assert.deepEqual(await store.evict('a'), ['a'])
  assert.deepEqual(events, ['evicted:a:0', 'evicted:a:1', 'evicted:a:2'])
  assert.equal(store.meta('a').resident, false)
  assert.equal(store.isResident('a'), false)
  assert.equal(store.stats.residentBytes, 0)
  // The error names the SOURCE: nothing above the store knows chunk ids.
  assert.throws(() => store.copySamples('a', 0, 900, 200, new Float32Array(200)), err => err instanceof EvictedBufferError && err.bufferId === 'a')
  assert.throws(() => store.chunk('a', 1), EvictedBufferError)

  // A cold read crosses chunk files and loads nothing.
  const cold = await store.read('a', 1, 990, 1020)
  assert.deepEqual(cold, a.getChannelData(1).slice(990, 2010))
  const padded = await store.read('a', 0, 2490, 20)
  assert.deepEqual(padded, Float32Array.from({ length: 20 }, (_, i) => (i < 10 ? a.getChannelData(0)[2490 + i] : 0)))
  assert.equal(store.stats.residentBytes, 0)

  await store.ensureResident('a')
  assert.equal(store.isResident('a'), true)
  for (let c = 0; c < 2; c++) {
    const back = new Float32Array(2500)
    store.copySamples('a', c, 0, 2500, back)
    assert.deepEqual(back, a.getChannelData(c))
  }

  store.delete('a')
  await new Promise(r => setTimeout(r, 0))
  await store.persist([]) // let the removals run
  await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(files(), [])
  tab.close()
})

test('chunks leave memory one at a time under a budget; a source can be partly in memory', async () => {
  const { store, tab } = await diskStore({ chunkFrames: 1000, budgetBytes: 2 * 1000 * 4 })
  const a = fakeAudioBuffer(3000, 1, 48000, noise(5))
  store.put('a', a)
  await store.trim()
  const meta = store.meta('a')
  assert.equal(meta.resident, false)
  assert.equal(meta.residentChunks, 2)
  assert.equal(meta.onDisk, false, 'only the chunk that left was written')
  assert.equal(store.stats.residentBytes, 2 * 1000 * 4)
  // What is still in memory reads; what is not is refused.
  assert.throws(() => store.copySamples('a', 0, 0, 3000, new Float32Array(3000)), EvictedBufferError)
  // The whole of it still reads asynchronously, wherever each chunk is.
  assert.deepEqual(await store.read('a', 0, 0, 3000), a.getChannelData(0))
  tab.close()
})

test('a hot or pinned source keeps every chunk; evict reports only sources that left memory', async () => {
  const { store, tab } = await diskStore({ chunkFrames: 1000 })
  store.put('hot', fakeAudioBuffer(2500, 1))
  store.put('pinned', fakeAudioBuffer(2500, 1))
  store.put('cold', fakeAudioBuffer(2500, 1))
  store.setHot(['hot', 'unknown'])
  assert.equal(store.isHot('hot'), true)
  assert.equal(store.meta('hot').hot, true)
  const release = store.pin(['pinned', 'unknown'], 'a job')
  assert.equal(store.meta('pinned').pins, 1)

  assert.deepEqual(await store.evict(['hot', 'pinned', 'cold']), ['cold'])
  assert.equal(store.isResident('hot'), true)
  assert.equal(store.isResident('pinned'), true)
  release()
  assert.equal(store.meta('pinned').pins, 0)
  assert.deepEqual(await store.evict(['pinned']), ['pinned'])
  await assert.rejects(store.evict(['nope']), UnknownBufferError)
  tab.close()
})

test('hotOnPut keeps a new source in memory until the policy next speaks', async () => {
  const { store, tab } = await diskStore({ chunkFrames: 1000, hotOnPut: true })
  store.put('a', fakeAudioBuffer(2500, 1))
  assert.equal(store.isHot('a'), true)
  assert.deepEqual(await store.evict('a'), [])
  store.setHot([])
  assert.deepEqual(await store.evict('a'), ['a'])
  tab.close()
})

test('a chunk file lost behind the store is reported against its source', async () => {
  const { store, disk, tab } = await diskStore({ chunkFrames: 1000 })
  store.put('a', fakeAudioBuffer(2500, 1, 48000, noise(9)))
  await store.evict('a')
  await disk.remove(chunkIdOf('a', 1))
  const lost = []
  store.on('lost', e => lost.push(e))
  await assert.rejects(store.ensureResident('a'), err => err instanceof BufferLostError && err.bufferId === 'a' && err.chunkId === 'a.c1')
  assert.deepEqual(lost, [{ id: 'a', chunk: 1 }])
  assert.equal(store.meta('a').lost, true)
  await assert.rejects(store.read('a', 0, 900, 200), err => err instanceof BufferLostError && err.bufferId === 'a')

  // Decoded again and put back, it is whole and in memory.
  const again = fakeAudioBuffer(2500, 1, 48000, noise(9))
  store.put('a', again)
  assert.equal(store.meta('a').lost, false)
  assert.equal(store.isResident('a'), true)
  tab.close()
})

test('a pin survives the source being put again', async () => {
  const { store, tab } = await diskStore({ chunkFrames: 1000 })
  store.put('a', fakeAudioBuffer(2500, 1))
  const release = store.pin('a')
  store.put('a', fakeAudioBuffer(2500, 1, 48000, noise(2)))
  store.setHot([])
  assert.deepEqual(await store.evict('a'), [])
  release()
  assert.deepEqual(await store.evict('a'), ['a'])
  tab.close()
})

test('a stand-in with no samples is a source of no frames', () => {
  const store = createSourceStore({ createBuffer: createFakeBuffer })
  const fake = { duration: 4, sampleRate: 48000, numberOfChannels: 1 }
  store.put('a', fake)
  assert.equal(store.shape('a').length, 0)
  assert.equal(store.buffer('a'), fake)
})

test('by chunk: which are in memory, pinning a few, and loading a few (rolling playback)', async () => {
  const { store, tab } = await diskStore({ chunkFrames: 1000 })
  const a = fakeAudioBuffer(4500, 1, 48000, noise(4))
  store.put('a', a)
  assert.deepEqual([0, 4, 5, -1].map(n => store.chunkResident('a', n)), [true, true, false, false])
  assert.equal(store.chunkResident('nope', 0), false)

  // Chunks 1 and 2 are held; the rest leave.
  const release = store.pinChunks('a', 1, 2, 'playback')
  await store.evict('a')
  assert.deepEqual([0, 1, 2, 3, 4].map(n => store.chunkResident('a', n)), [false, true, true, false, false])
  assert.equal(store.meta('a').pins, 1)

  // Loading two of them loads only those.
  await store.ensureChunks('a', 3, 4)
  assert.deepEqual([0, 1, 2, 3, 4].map(n => store.chunkResident('a', n)), [false, true, true, true, true])
  const back = new Float32Array(3500)
  store.copySamples('a', 0, 1000, 3500, back)
  assert.deepEqual(back, a.getChannelData(0).subarray(1000))

  release()
  await store.evict('a')
  assert.equal(store.meta('a').residentChunks, 0)
  // Past the end, or an unknown source: nothing to pin; loading names the source.
  store.pinChunks('a', 4, 9)()
  store.pinChunks('nope', 0, 1)()
  await assert.rejects(store.ensureChunks('nope', 0), UnknownBufferError)
  tab.close()
})
