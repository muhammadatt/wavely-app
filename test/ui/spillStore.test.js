/**
 * The buffer store's disk (src/platform/spillStore.js) against a stand-in
 * file system, with the worker's real file operations.
 * The real thing in a browser: npm run spill:check
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  openSpillStore, removeDeadSpillSessions, spillStoreSupported, SPILL_ROOT,
} from '../../src/platform/spillStore.js'
import { createFakeOrigin } from '../helpers/fakeOpfs.js'

async function* chunks(...arrays) {
  for (const a of arrays) yield Uint8Array.from(a).buffer
}

async function open(origin, sessionId) {
  const tab = origin.openTab()
  const store = await openSpillStore({ sessionId, nav: tab.nav, createWorker: tab.createWorker })
  return { tab, store }
}

test('a browser without OPFS, Web Locks or workers has no spill store', async () => {
  assert.equal(spillStoreSupported({}, true), false)
  assert.equal(spillStoreSupported({ storage: { getDirectory() {} } }, true), false)
  const { nav } = createFakeOrigin().openTab()
  assert.equal(spillStoreSupported(nav, true), true)
  assert.equal(spillStoreSupported(nav, false), false)
  assert.equal(await openSpillStore({ sessionId: 's', nav: {}, createWorker: () => ({}) }), null)
  await assert.rejects(openSpillStore({ nav }), TypeError)
})

test('storage the browser refuses to open gives no spill store rather than an error', async () => {
  const { nav, createWorker } = createFakeOrigin().openTab()
  nav.storage.getDirectory = async () => { throw new Error('SecurityError') }
  assert.equal(await openSpillStore({ sessionId: 's', nav, createWorker }), null)
})

test('a buffer is written in chunks, checked, read back by byte range and removed', async () => {
  const origin = createFakeOrigin()
  const { store } = await open(origin, 'tab-1')
  await store.write('buf', chunks([1, 2, 3, 4], [5, 6], [7, 8, 9, 10]), 10)

  assert.deepEqual([...origin.fileAt(SPILL_ROOT, 'tab-1', 'buf.f32').bytes], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(await store.size('buf'), 10)
  assert.deepEqual([...new Uint8Array(await store.read('buf', 3, 4))], [4, 5, 6, 7])
  // Past the end: what there is.
  assert.deepEqual([...new Uint8Array(await store.read('buf', 8, 6))], [9, 10])

  await store.remove('buf')
  assert.equal(await store.size('buf'), null)
  assert.equal(origin.usedBytes, 0)
  await assert.rejects(store.read('buf', 0, 1), { name: 'NotFoundError' })
  await store.remove('buf') // again: harmless
})

test('a file of the wrong size is refused and not kept', async () => {
  const origin = createFakeOrigin()
  const { store } = await open(origin, 'tab-1')
  await assert.rejects(store.write('buf', chunks([1, 2, 3]), 4), { name: 'SpillVerifyError' })
  assert.equal(await store.size('buf'), null)
})

test('a full disk rejects the write and leaves no half file', async () => {
  const origin = createFakeOrigin({ quotaBytes: 6 })
  const { store } = await open(origin, 'tab-1')
  await assert.rejects(store.write('big', chunks([1, 2, 3, 4], [5, 6, 7, 8]), 8), { name: 'QuotaExceededError' })
  assert.equal(await store.size('big'), null)
  assert.equal(origin.usedBytes, 0)
  // The store still works for what fits.
  await store.write('small', chunks([1, 2]), 2)
  assert.equal(await store.size('small'), 2)
})

test('the browser is asked once to keep the storage', async () => {
  const origin = createFakeOrigin()
  const { store } = await open(origin, 'tab-1')
  assert.equal(origin.persistAsked, 0)
  await store.write('a', chunks([1]), 1)
  await store.write('b', chunks([1]), 1)
  assert.equal(origin.persistAsked, 1)
})

test('opening clears the directories of tabs that are gone and leaves open tabs alone', async () => {
  const origin = createFakeOrigin()
  const dead = await open(origin, 'dead-tab')
  const live = await open(origin, 'live-tab')
  await dead.store.write('x', chunks([1, 2, 3]), 3)
  await live.store.write('y', chunks([4, 5]), 2)
  dead.tab.close() // its lock goes, its files stay behind

  const { store } = await open(origin, 'new-tab')
  assert.deepEqual([...origin.fileAt(SPILL_ROOT).children.keys()].sort(), ['live-tab', 'new-tab'])
  assert.equal(await live.store.size('y'), 2)
  assert.equal(origin.usedBytes, 2)
  assert.deepEqual(await store.removeDeadSessions(), [])
})

test('a tab that opens its store while dead ones are being cleared keeps its audio', async () => {
  const origin = createFakeOrigin()
  await open(origin, 'first-tab') // the spill directory exists
  const cleaner = origin.openTab()
  const query = cleaner.nav.locks.query
  let late
  // The lock query answers with a snapshot. A tab opens its store (lock, then
  // directory) and spills a buffer before the cleaner acts on that answer.
  cleaner.nav.locks.query = async () => {
    const snapshot = await query()
    late = await open(origin, 'late-tab')
    await late.store.write('z', chunks([7, 7]), 2)
    return snapshot
  }
  assert.deepEqual(await removeDeadSpillSessions({ nav: cleaner.nav }), [])
  assert.equal(await late.store.size('z'), 2)
})

test('a worker that fails fails the requests waiting on it and every later one', async () => {
  const origin = createFakeOrigin()
  const tab = origin.openTab()
  let worker
  // A worker whose script never loads: it takes messages and answers none.
  const createWorker = () => (worker = { onmessage: null, onerror: null, postMessage() {} })
  const store = await openSpillStore({ sessionId: 'tab', nav: tab.nav, createWorker })
  const writing = store.write('a', chunks([1, 2, 3]), 3)
  await new Promise(resolve => setTimeout(resolve, 0))
  worker.onerror({ message: 'failed to fetch the worker script' })
  await assert.rejects(writing, { name: 'OpfsWorkerError' })
  await assert.rejects(store.read('a', 0, 3), { name: 'OpfsWorkerError' })
  assert.equal(await store.size('a'), null)
})

test('two tabs keep the same buffer id apart', async () => {
  const origin = createFakeOrigin()
  const a = await open(origin, 'tab-a')
  const b = await open(origin, 'tab-b')
  await a.store.write('same', chunks([1, 1]), 2)
  await b.store.write('same', chunks([2, 2, 2]), 3)
  assert.equal(await a.store.size('same'), 2)
  assert.equal(await b.store.size('same'), 3)
  await a.store.remove('same')
  assert.equal(await b.store.size('same'), 3)
})
