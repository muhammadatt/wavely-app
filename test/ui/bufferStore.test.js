/**
 * The buffer store in RAM-only mode (src/platform/bufferStore.js), and the
 * editor's pool routed through it. Design: docs/disk-backed-audio.md.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createBufferStore, UnknownBufferError } from '../../src/platform/bufferStore.js'
import { useEditorState } from '../../src/composables/useEditorState.js'

/** Something shaped like an AudioBuffer; channel c holds c + i / 1000. */
function fakeBuffer(length, channels = 1, sampleRate = 48000) {
  const data = Array.from({ length: channels }, (_, c) =>
    Float32Array.from({ length }, (_, i) => c + i / 1000))
  return {
    length,
    sampleRate,
    numberOfChannels: channels,
    duration: length / sampleRate,
    getChannelData: c => data[c],
  }
}

test('put, has, meta and delete keep the counters in step', () => {
  const store = createBufferStore()
  const seen = []
  store.on('stats', s => seen.push(s.residentBytes))

  const a = fakeBuffer(100, 2)
  store.put('a', a)
  store.put('a', a) // the same buffer again changes nothing
  store.put('b', fakeBuffer(50))
  assert.deepEqual(seen, [800, 1000])
  assert.equal(store.stats.count, 2)
  assert.deepEqual(store.ids(), ['a', 'b'])
  assert.equal(store.resident('a'), a)

  assert.deepEqual(store.meta('a'), {
    id: 'a', sampleRate: 48000, channels: 2, length: 100, bytes: 800,
    resident: true, onDisk: false, pins: 0, hot: false,
  })
  assert.equal(store.meta('missing'), null)
  assert.equal(store.resident('missing'), undefined)

  store.put('a', fakeBuffer(10)) // replaced by a smaller buffer
  assert.equal(store.stats.residentBytes, 240)
  assert.equal(store.stats.count, 2)

  assert.equal(store.delete('a'), true)
  assert.equal(store.delete('a'), false)
  assert.equal(store.has('a'), false)
  assert.equal(store.stats.residentBytes, 200)
  assert.equal(store.stats.count, 1)
})

test('put refuses a missing id or buffer', () => {
  const store = createBufferStore()
  assert.throws(() => store.put('', fakeBuffer(1)), TypeError)
  assert.throws(() => store.put('a', null), TypeError)
  assert.equal(store.stats.count, 0)
})

test('read returns the asked samples of one channel', async () => {
  const store = createBufferStore()
  store.put('a', fakeBuffer(100, 2))
  const got = await store.read('a', 1, 10, 4)
  assert.deepEqual([...got], [...Float32Array.from([1.010, 1.011, 1.012, 1.013])])
  // A copy, not a view of the buffer's own samples.
  got[0] = 99
  assert.notEqual(store.resident('a').getChannelData(1)[10], 99)
})

test('read pads with zeros outside the buffer and fills a given array', async () => {
  const store = createBufferStore()
  store.put('a', fakeBuffer(4))
  const tail = await store.read('a', 0, 2, 5)
  assert.deepEqual([...tail], [...Float32Array.from([0.002, 0.003, 0, 0, 0])])
  const head = await store.read('a', 0, -2, 4)
  assert.deepEqual([...head], [...Float32Array.from([0, 0, 0, 0.001])])
  assert.deepEqual([...await store.read('a', 0, 50, 3)], [0, 0, 0])

  const into = new Float32Array(6).fill(7)
  const same = await store.read('a', 0, 3, 3, into)
  assert.equal(same, into)
  // Only the asked length is written; stale values there are cleared.
  assert.deepEqual([...into], [...Float32Array.from([0.003, 0, 0, 7, 7, 7])])
})

test('read rejects an unknown buffer, a missing channel and bad ranges', async () => {
  const store = createBufferStore()
  store.put('a', fakeBuffer(4))
  await assert.rejects(store.read('nope', 0, 0, 1), UnknownBufferError)
  await assert.rejects(store.read('a', 1, 0, 1), RangeError)
  await assert.rejects(store.read('a', 0, 0.5, 1), RangeError)
  await assert.rejects(store.read('a', 0, 0, -1), RangeError)
  await assert.rejects(store.read('a', 0, 0, 4, new Float32Array(2)), RangeError)
})

test('with no disk, residency calls resolve and nothing leaves memory', async () => {
  const store = createBufferStore()
  const a = fakeBuffer(10)
  store.put('a', a)
  const evicted = []
  store.on('evicted', id => evicted.push(id))

  await store.ensureResident(['a'])
  await store.persist('a')
  await store.evict(['a'])
  assert.equal(store.resident('a'), a)
  assert.equal(store.meta('a').resident, true)
  assert.equal(store.meta('a').onDisk, false)
  assert.deepEqual(evicted, [])
  assert.equal(store.stats.diskState, 'unavailable')
  assert.equal(store.stats.diskBytes, 0)

  await assert.rejects(store.ensureResident(['a', 'nope']), UnknownBufferError)
  await assert.rejects(store.evict('nope'), UnknownBufferError)
  const gone = new AbortController()
  gone.abort()
  await assert.rejects(store.ensureResident(['a'], { signal: gone.signal }), { name: 'AbortError' })
})

test('a pin is counted until released, once', () => {
  const store = createBufferStore()
  store.put('a', fakeBuffer(1))
  store.put('b', fakeBuffer(1))
  const first = store.pin(['a', 'b', 'not-here'], 'export')
  const second = store.pin('a')
  assert.equal(first.reason, 'export')
  assert.equal(store.meta('a').pins, 2)
  assert.equal(store.meta('b').pins, 1)
  first()
  first()
  assert.equal(store.meta('a').pins, 1)
  assert.equal(store.meta('b').pins, 0)
  // Releasing after the buffer has gone is harmless.
  store.delete('a')
  second()
})

test('the hot set holds only buffers the store has, and forgets deleted ones', () => {
  const store = createBufferStore()
  store.put('a', fakeBuffer(1))
  store.put('b', fakeBuffer(1))
  store.setHot(['a', 'ghost'])
  assert.equal(store.isHot('a'), true)
  assert.equal(store.isHot('b'), false)
  assert.equal(store.isHot('ghost'), false)
  assert.equal(store.meta('a').hot, true)
  store.delete('a')
  assert.equal(store.isHot('a'), false)
})

test('an unknown event name and a disk backend are refused for now', () => {
  const store = createBufferStore()
  assert.throws(() => store.on('nope', () => {}), /unknown event/)
  const off = store.on('stats', () => { throw new Error('unsubscribed listeners must not run') })
  off()
  store.put('a', fakeBuffer(1))
  assert.throws(() => createBufferStore({ disk: {} }), /not built yet/)
})

// ── The editor's pool ───────────────────────────────────────────────────────

test('the editor pool is the store: documents add to it and closing releases it', () => {
  const editor = useEditorState()
  const before = editor.poolBytes.value
  const buffer = fakeBuffer(4800, 2)
  const doc = editor.createDocument('store-test.wav', buffer)
  const id = doc.bufferId
  assert.ok(id)

  assert.equal(editor.bufferStore.resident(id), buffer)
  assert.equal(editor.bufferPool.get(id), buffer)
  assert.equal(editor.getBuffer(id), buffer)
  assert.equal(editor.bufferPool.has(id), true)
  assert.ok(editor.bufferPool.keys().includes(id))
  assert.equal(editor.poolBytes.value - before, 4800 * 2 * 4)
  assert.equal(editor.poolBytes.value, editor.bufferStore.stats.residentBytes)

  editor.closeDocument(doc.docId)
  assert.equal(editor.bufferStore.has(id), false)
  assert.equal(editor.poolBytes.value, before)
})
