/**
 * The buffer store with a disk: persist, evict, load, cold reads and every
 * failure path, over the real spill store and worker file operations on a
 * stand-in file system. In a real browser: npm run spill:check
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  createBufferStore, CHUNK_SAMPLES,
  BufferLostError, EvictedBufferError, UnknownBufferError,
} from '../../src/platform/bufferStore.js'
import { openSpillStore, SPILL_ROOT } from '../../src/platform/spillStore.js'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'

async function setup({ quotaBytes, budgetBytes } = {}) {
  const origin = createFakeOrigin({ quotaBytes })
  const tab = origin.openTab()
  const disk = await openSpillStore({ sessionId: 'tab', nav: tab.nav, createWorker: tab.createWorker })
  const store = createBufferStore({ disk, budgetBytes, createBuffer: createFakeBuffer })
  const events = []
  for (const name of ['evicted', 'loaded', 'lost']) store.on(name, e => events.push(`${name}:${e.id}`))
  const file = id => origin.fileAt(SPILL_ROOT, 'tab', `${id}.f32`)
  return { origin, disk, store, events, file }
}

const samples = (buffer, c) => [...buffer.getChannelData(c)]

test('persist writes one channel after another and keeps the memory copy', async () => {
  const { store, file } = await setup()
  const a = fakeAudioBuffer(4, 2)
  store.put('a', a)
  assert.equal(store.stats.diskState, 'ok')
  assert.equal(await store.persist('a'), true)

  assert.equal(store.resident('a'), a)
  assert.deepEqual(store.meta('a'), {
    id: 'a', sampleRate: 48000, channels: 2, length: 4, bytes: 32,
    resident: true, onDisk: true, lost: false, pins: 0, hot: false,
  })
  assert.deepEqual({ ...store.stats }, { count: 1, residentBytes: 32, diskBytes: 32, diskState: 'ok' })
  const onDisk = new Float32Array(file('a').bytes.slice().buffer)
  assert.deepEqual([...onDisk], [...a.getChannelData(0), ...a.getChannelData(1)])
})

test('a buffer is written to disk once', async () => {
  const { store, origin } = await setup()
  store.put('a', fakeAudioBuffer(8))
  await Promise.all([store.persist('a'), store.persist('a'), store.evict('a')])
  await store.ensureResident('a')
  await store.evict('a')
  // One open to write; the rest are reads.
  assert.equal(store.stats.diskBytes, 32)
  assert.equal(origin.usedBytes, 32)
  assert.equal(store.meta('a').resident, false)
})

test('evict drops the memory copy and leaves a placeholder that refuses samples', async () => {
  const { store, events } = await setup()
  store.put('a', fakeAudioBuffer(100, 2, 44100))
  assert.deepEqual(await store.evict(['a']), ['a'])

  assert.deepEqual(events, ['evicted:a'])
  assert.deepEqual({ ...store.stats }, { count: 1, residentBytes: 0, diskBytes: 800, diskState: 'ok' })
  assert.equal(store.meta('a').resident, false)
  const stand = store.resident('a')
  assert.equal(stand.evicted, true)
  assert.equal(stand.bufferId, 'a')
  assert.equal(stand.length, 100)
  assert.equal(stand.numberOfChannels, 2)
  assert.equal(stand.sampleRate, 44100)
  assert.equal(stand.duration, 100 / 44100)
  assert.ok(Object.isFrozen(stand))
  assert.throws(() => stand.getChannelData(0), EvictedBufferError)
  assert.throws(() => store.put('b', stand), TypeError)
  // Evicting again does nothing.
  assert.deepEqual(await store.evict('a'), [])
})

test('read returns the same samples from a cold buffer as from a resident one, without loading it', async () => {
  const { store, events } = await setup()
  store.put('a', fakeAudioBuffer(1000, 2))
  const warm = [
    await store.read('a', 0, 0, 1000), await store.read('a', 1, 990, 20),
    await store.read('a', 1, -5, 10), await store.read('a', 0, 400, 3),
  ]
  await store.evict('a')
  const cold = [
    await store.read('a', 0, 0, 1000), await store.read('a', 1, 990, 20),
    await store.read('a', 1, -5, 10), await store.read('a', 0, 400, 3),
  ]
  assert.deepEqual(cold, warm)
  assert.equal(store.meta('a').resident, false)
  assert.deepEqual(events, ['evicted:a'])

  const into = new Float32Array(5).fill(9)
  assert.equal(await store.read('a', 1, 998, 4, into), into)
  assert.deepEqual([...into], [...Float32Array.from([1.998, 1.999, 0, 0, 9])])
  await assert.rejects(store.read('a', 2, 0, 1), RangeError)
})

test('ensureResident brings back the identical samples', async () => {
  const { store, events } = await setup()
  const a = fakeAudioBuffer(500, 2, 96000)
  store.put('a', a)
  await store.evict('a')
  await store.ensureResident(['a'])

  const back = store.resident('a')
  assert.notEqual(back, a)
  assert.equal(back.evicted, undefined)
  assert.equal(back.sampleRate, 96000)
  assert.deepEqual(samples(back, 0), samples(a, 0))
  assert.deepEqual(samples(back, 1), samples(a, 1))
  assert.deepEqual(events, ['evicted:a', 'loaded:a'])
  assert.deepEqual({ ...store.stats }, { count: 1, residentBytes: 4000, diskBytes: 4000, diskState: 'ok' })
  // Already resident: nothing happens, and the disk copy is kept for next time.
  await store.ensureResident('a')
  assert.deepEqual(events, ['evicted:a', 'loaded:a'])
  assert.deepEqual(await store.evict('a'), ['a'])
})

test('a buffer longer than one chunk survives the round trip across chunk edges', async () => {
  const { store } = await setup()
  const length = CHUNK_SAMPLES + 12345
  const a = fakeAudioBuffer(length, 2, 48000, (c, i) => (c ? -1 : 1) * ((i * 2654435761 >>> 0) / 2 ** 32))
  store.put('a', a)
  await store.evict('a')

  const edge = await store.read('a', 1, CHUNK_SAMPLES - 3, 6)
  assert.deepEqual([...edge], [...a.getChannelData(1).subarray(CHUNK_SAMPLES - 3, CHUNK_SAMPLES + 3)])
  const whole = await store.read('a', 0, 0, length)
  assert.equal(Buffer.compare(Buffer.from(whole.buffer), Buffer.from(a.getChannelData(0).buffer)), 0)

  await store.ensureResident('a')
  for (const c of [0, 1]) {
    assert.equal(Buffer.compare(
      Buffer.from(store.resident('a').getChannelData(c).buffer), Buffer.from(a.getChannelData(c).buffer)), 0)
  }
})

test('hot and pinned buffers are never evicted', async () => {
  const { store } = await setup()
  for (const id of ['hot', 'pinned', 'cold']) store.put(id, fakeAudioBuffer(10))
  store.setHot(['hot'])
  const release = store.pin('pinned', 'export')
  assert.deepEqual(await store.evict(['hot', 'pinned', 'cold']), ['cold'])
  assert.equal(store.meta('hot').resident, true)
  assert.equal(store.meta('pinned').resident, true)

  release()
  store.setHot([])
  assert.deepEqual((await store.evict(['hot', 'pinned'])).sort(), ['hot', 'pinned'])
})

test('a pin outlives its buffer being replaced, and its release lets the new one go', async () => {
  const { store } = await setup()
  store.put('a', fakeAudioBuffer(10))
  const release = store.pin('a', 'save')
  // Decoded again from its file after the disk copy was lost, mid-job.
  store.put('a', fakeAudioBuffer(10))
  assert.equal(store.meta('a').pins, 1)
  assert.deepEqual(await store.evict(['a']), [])
  assert.equal(store.meta('a').resident, true)

  release()
  assert.equal(store.meta('a').pins, 0)
  assert.deepEqual(await store.evict(['a']), ['a'])
})

test('a buffer pinned or made hot while it is being written stays in memory', async () => {
  const { store } = await setup()
  store.put('a', fakeAudioBuffer(10))
  store.put('b', fakeAudioBuffer(10))
  const leaving = store.evict(['a', 'b'])
  store.pin('a')
  store.setHot(['b'])
  assert.deepEqual(await leaving, [])
  assert.equal(store.meta('a').resident, true)
  assert.equal(store.meta('b').resident, true)
  // The copies were written all the same.
  assert.equal(store.meta('a').onDisk, true)
})

test('a full disk leaves the buffer in memory and stops further writes', async () => {
  const { store, origin, events } = await setup({ quotaBytes: 100 })
  store.put('small', fakeAudioBuffer(10))
  store.put('big', fakeAudioBuffer(50))
  store.put('later', fakeAudioBuffer(2))
  const states = []
  store.on('stats', s => states.push(s.diskState))

  assert.deepEqual(await store.evict('small'), ['small'])
  assert.equal(await store.persist('big'), false)
  assert.equal(store.stats.diskState, 'full')
  assert.ok(states.includes('full'))
  assert.equal(store.meta('big').resident, true)
  assert.equal(store.meta('big').onDisk, false)
  assert.equal(origin.usedBytes, 40)

  // No further writes this visit, even one that would fit.
  assert.equal(await store.persist('later'), false)
  assert.deepEqual(await store.evict(['big', 'later']), [])
  assert.equal(origin.usedBytes, 40)

  // What already left memory can still be read and loaded.
  assert.equal((await store.read('small', 0, 3, 1))[0], Math.fround(0.003))
  await store.ensureResident('small')
  assert.deepEqual(events, ['evicted:small', 'loaded:small'])
})

test('a write that fails any other way also keeps the buffer and stops writes', async () => {
  const { store, disk } = await setup()
  const write = disk.write
  disk.write = async () => { throw new Error('worker died') }
  store.put('a', fakeAudioBuffer(10))
  assert.deepEqual(await store.evict('a'), [])
  assert.equal(store.stats.diskState, 'failed')
  assert.equal(store.meta('a').resident, true)
  disk.write = write
  assert.equal(await store.persist('a'), false)
})

test('a missing disk copy is reported as lost, loudly, once', async () => {
  const { store, disk, events } = await setup()
  store.put('a', fakeAudioBuffer(10))
  await store.evict('a')
  await disk.remove('a')

  await assert.rejects(store.ensureResident('a'), (err) => {
    assert.ok(err instanceof BufferLostError)
    assert.equal(err.bufferId, 'a')
    assert.match(err.message, /missing/)
    return true
  })
  await assert.rejects(store.read('a', 0, 0, 1), BufferLostError)
  await assert.rejects(store.ensureResident('a'), BufferLostError)
  assert.deepEqual(events, ['evicted:a', 'lost:a'])
  assert.equal(store.meta('a').lost, true)
  assert.equal(store.meta('a').resident, false)
  assert.equal(store.resident('a').evicted, true)
})

test('a disk copy cut short is lost, whether found by a load or by a read', async () => {
  for (const how of ['load', 'read']) {
    const { store, file, events } = await setup()
    store.put('a', fakeAudioBuffer(10, 2))
    await store.evict('a')
    file('a').truncateTo(60)
    if (how === 'load') await assert.rejects(store.ensureResident('a'), /is 60 bytes, not 80/)
    else await assert.rejects(store.read('a', 1, 0, 10), /shorter than the audio/)
    assert.deepEqual(events, ['evicted:a', 'lost:a'])
    // Samples that are still there are not served from a file known to be damaged.
    await assert.rejects(store.read('a', 0, 0, 1), BufferLostError)
  }
})

test('an abandoned load changes nothing and can be asked again', async () => {
  const { store, disk, events } = await setup()
  store.put('a', fakeAudioBuffer(CHUNK_SAMPLES + 10, 1, 48000, null))
  await store.evict('a')

  const gone = new AbortController()
  const read = disk.read
  let reads = 0
  disk.read = (...args) => { if (++reads === 1) gone.abort(); return read(...args) }
  await assert.rejects(store.ensureResident('a', { signal: gone.signal }), { name: 'AbortError' })
  assert.equal(reads, 1)
  assert.equal(store.meta('a').resident, false)
  assert.equal(store.meta('a').lost, false)
  assert.equal(store.stats.residentBytes, 0)

  await store.ensureResident('a')
  assert.equal(store.meta('a').resident, true)
  assert.deepEqual(events, ['evicted:a', 'loaded:a'])
})

test('delete removes the disk copy, also when a write is still running', async () => {
  const { store, file, origin } = await setup()
  store.put('a', fakeAudioBuffer(10))
  store.put('b', fakeAudioBuffer(10))
  await store.evict('a')
  assert.ok(file('a'))
  store.delete('a')
  const writing = store.persist('b')
  store.delete('b')
  assert.equal(await writing, false)
  assert.deepEqual({ ...store.stats }, { count: 0, residentBytes: 0, diskBytes: 0, diskState: 'ok' })

  // The removals run after what was in flight; give them a turn.
  await new Promise(r => setTimeout(r, 5))
  assert.equal(file('a'), null)
  assert.equal(file('b'), null)
  assert.equal(origin.usedBytes, 0)
  await assert.rejects(store.ensureResident('a'), UnknownBufferError)
})

test('a buffer put again under the same id replaces the disk copy too', async () => {
  const { store, file } = await setup()
  store.put('a', fakeAudioBuffer(4, 1, 48000, () => 1))
  await store.evict('a')
  const next = fakeAudioBuffer(2, 1, 48000, () => 2)
  store.put('a', next)
  assert.equal(store.resident('a'), next)
  assert.equal(store.meta('a').onDisk, false)
  assert.deepEqual({ ...store.stats }, { count: 1, residentBytes: 8, diskBytes: 0, diskState: 'ok' })

  await store.evict('a')
  assert.deepEqual([...new Float32Array(file('a').bytes.slice().buffer)], [2, 2])
  assert.deepEqual([...await store.read('a', 0, 0, 2)], [2, 2])
})

test('trim evicts cold buffers, least recently hot first, until the budget fits', async () => {
  const { store } = await setup({ budgetBytes: 100 })
  for (const id of ['a', 'b', 'c', 'd']) store.put(id, fakeAudioBuffer(10)) // 40 bytes each
  store.setHot(['b'])   // b was hot more recently than a, c, d were put
  store.setHot(['d'])
  await store.trim()
  // 160 → 80: a (oldest) and c go; b outlived them by having been hot; d is hot.
  assert.deepEqual(['a', 'b', 'c', 'd'].map(id => store.meta(id).resident), [false, true, false, true])
  assert.equal(store.stats.residentBytes, 80)

  // An unlimited budget never evicts.
  store.setBudget(Infinity)
  store.put('e', fakeAudioBuffer(1000))
  await store.trim()
  assert.equal(store.meta('e').resident, true)
})

test('a load first makes room, and never at the cost of what it is loading or what is hot', async () => {
  const { store } = await setup({ budgetBytes: 100 })
  for (const id of ['a', 'b', 'c']) store.put(id, fakeAudioBuffer(10))
  await store.evict(['a', 'b'])
  store.setHot(['c'])
  await store.ensureResident(['a', 'b'])       // 120 > 100, but nothing else may go
  assert.deepEqual(['a', 'b', 'c'].map(id => store.meta(id).resident), [true, true, true])

  await store.evict('a')
  store.setHot(['a'])                            // c goes cold; b was loaded after c was last hot
  await store.ensureResident('a')
  assert.deepEqual(['a', 'b', 'c'].map(id => store.meta(id).resident), [true, true, false])
})

test('with a full disk, room is made only from buffers already on disk', async () => {
  const { store } = await setup({ quotaBytes: 80, budgetBytes: 40 })
  for (const id of ['a', 'b', 'c']) store.put(id, fakeAudioBuffer(10))
  await store.persist(['a', 'b'])
  assert.equal(await store.persist('c'), false) // full
  await store.trim()
  assert.deepEqual(['a', 'b', 'c'].map(id => store.meta(id).resident), [false, false, true])
})

test('a disk can be attached after the store was made, once', async () => {
  const origin = createFakeOrigin()
  const tab = origin.openTab()
  const store = createBufferStore({ createBuffer: createFakeBuffer })
  store.put('a', fakeAudioBuffer(10))
  assert.deepEqual(await store.evict('a'), [])
  assert.equal(store.stats.diskState, 'unavailable')

  store.attachDisk(null) // no disk to give: stays RAM only
  assert.equal(store.stats.diskState, 'unavailable')
  const disk = await openSpillStore({ sessionId: 'tab', nav: tab.nav, createWorker: tab.createWorker })
  store.attachDisk(disk)
  assert.equal(store.stats.diskState, 'ok')
  assert.deepEqual(await store.evict('a'), ['a'])
  assert.throws(() => store.attachDisk(disk), /already attached/)
})

test('evictions and loads asked together leave every buffer whole', async () => {
  const { store } = await setup()
  const originals = new Map()
  for (let i = 0; i < 6; i++) {
    const b = fakeAudioBuffer(300 + i, 2, 48000, (c, n) => i + c / 10 + n / 1e4)
    originals.set(`b${i}`, b)
    store.put(`b${i}`, b)
  }
  const ids = [...originals.keys()]
  await Promise.all([
    store.evict(ids), store.ensureResident(ids), store.evict(ids.slice(0, 3)),
    store.read('b4', 1, 0, 300), store.ensureResident(ids.slice(2)), store.evict(ids),
  ])
  await store.ensureResident(ids)
  for (const [id, b] of originals) {
    for (const c of [0, 1]) assert.deepEqual(samples(store.resident(id), c), samples(b, c), id)
  }
  assert.equal(store.stats.residentBytes, [...originals.values()].reduce((n, b) => n + b.length * 8, 0))
})

test('a listener that throws does not stop an eviction half way', async () => {
  const { store } = await setup()
  store.put('a', fakeAudioBuffer(10))
  store.on('evicted', () => { throw new Error('listener bug') })
  const error = console.error
  const logged = []
  console.error = (...args) => logged.push(args)
  try {
    assert.deepEqual(await store.evict('a'), ['a'])
  } finally {
    console.error = error
  }
  assert.equal(logged.length, 1)
  assert.equal(store.stats.residentBytes, 0)
})
