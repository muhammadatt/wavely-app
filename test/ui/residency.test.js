/**
 * When cold audio leaves memory (src/platform/residency.js): nothing under
 * half the budget, write-behind past it, eviction past the budget, and a disk
 * that is opened only on first need. Design: docs/disk-backed-audio.md, 5.2.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createBufferStore } from '../../src/platform/bufferStore.js'
import { openSpillStore } from '../../src/platform/spillStore.js'
import { removeDeadSpillSessions } from '../../src/platform/spillStore.js'
import { createResidency } from '../../src/platform/residency.js'
import { hotBufferIds, documentBufferIds } from '../../src/audio/hotBuffers.js'
import { createFakeOrigin, createFakeBuffer, fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { sourceId } from '../helpers/sources.js'

const BYTES = 1000 * 4 // one mono buffer of 1000 samples

function setup({ budgetBytes, quotaBytes, hotOnPut = false } = {}) {
  const tab = createFakeOrigin({ quotaBytes }).openTab()
  const store = createBufferStore({ createBuffer: createFakeBuffer, hotOnPut })
  const hot = new Set()
  const opened = []
  const troubles = []
  const residency = createResidency({
    store,
    hotIds: () => hot,
    budgetBytes,
    openDisk: async () => {
      opened.push(1)
      return openSpillStore({ sessionId: 's', nav: tab.nav, createWorker: tab.createWorker })
    },
    defer: fn => queueMicrotask(fn),
    onDiskTrouble: state => troubles.push(state),
  })
  const put = id => store.put(id, fakeAudioBuffer(1000))
  return { tab, store, hot, opened, troubles, residency, put }
}

test('under half the budget nothing happens: no disk is opened, nothing is written', async () => {
  const { store, residency, put, opened, tab } = setup({ budgetBytes: 4 * BYTES })
  put('a'); put('b')
  await residency.run()
  assert.equal(opened.length, 0)
  assert.equal(store.stats.diskState, 'unavailable')
  assert.equal(store.meta('a').resident, true)
  tab.close()
})

test('past half the budget cold audio is written but stays in memory; past the budget it leaves', async () => {
  const { store, hot, residency, put, opened, tab } = setup({ budgetBytes: 4 * BYTES })
  put('a'); put('b'); put('c')
  hot.add('c')
  await residency.run()
  assert.equal(opened.length, 1)
  for (const id of ['a', 'b']) assert.deepEqual([store.meta(id).onDisk, store.meta(id).resident], [true, true])
  assert.equal(store.meta('c').onDisk, false) // hot: not written behind

  put('d'); put('e') // 5 buffers, budget 4
  hot.add('d'); hot.add('e')
  await residency.run()
  assert.equal(store.stats.residentBytes, 4 * BYTES)
  assert.equal(store.meta('a').resident, false) // least recently hot first
  assert.equal(store.meta('b').resident, true)
  assert.equal(opened.length, 1)
  tab.close()
})

test('a buffer just put is not evicted before the editor has said what is hot', async () => {
  const { store, hot, residency, put, tab } = setup({ budgetBytes: BYTES, hotOnPut: true })
  put('a')
  await residency.evictCold()
  assert.equal(store.meta('a').resident, false)
  put('b') // over budget, and `hot` does not name it yet
  assert.equal(store.isHot('b'), true)
  hot.add('b')
  await store.ensureResident(['a']).catch(() => {})
  assert.equal(store.meta('b').resident, true)
  tab.close()
})

test('refresh runs one pass soon, however often it is called', async () => {
  const { store, residency, put, tab } = setup({ budgetBytes: BYTES })
  put('a'); put('b')
  residency.syncHot() // neither is hot
  residency.refresh(); residency.refresh(); residency.refresh()
  await new Promise(r => setTimeout(r, 0))
  await residency.settled()
  assert.equal(store.stats.residentBytes, BYTES)
  tab.close()
})

test('a forced eviction asked while a pass is running still evicts everything cold', async () => {
  // Budget 4: three buffers start write-behind (past half) but nothing is
  // over the budget, so an ordinary pass evicts nothing.
  const { store, hot, residency, put, tab } = setup({ budgetBytes: 4 * BYTES })
  put('a'); put('b'); put('c')
  hot.add('c')
  const ordinary = residency.run() // the write-behind pass opening a file starts
  await residency.evictCold() // the import check, while that pass is still writing
  await ordinary
  assert.deepEqual(['a', 'b', 'c'].map(id => store.meta(id).resident), [false, false, true])
  tab.close()
})

test('a refresh behind a forced eviction does not force a second one', async () => {
  const { store, hot, residency, put, tab } = setup({ budgetBytes: 4 * BYTES })
  put('a'); put('b')
  hot.add('a'); hot.add('b')
  const forced = residency.evictCold() // nothing is cold yet
  hot.delete('a') // goes cold while the forced pass runs
  residency.run() // an ordinary pass queued behind it: under budget, so it evicts nothing
  await forced
  assert.equal(store.meta('a').resident, true)
  tab.close()
})

test('a full disk: the audio stays in memory and the editor is told once', async () => {
  const { store, residency, put, troubles, tab } = setup({ budgetBytes: BYTES, quotaBytes: BYTES + 100 })
  put('a'); put('b'); put('c')
  residency.syncHot()
  await residency.run()
  await residency.run()
  assert.deepEqual(troubles, ['full'])
  assert.equal(store.stats.diskState, 'full')
  assert.ok(store.stats.residentBytes >= 2 * BYTES)
  for (const id of ['a', 'b', 'c']) assert.ok(store.meta(id).resident || store.meta(id).onDisk)
  tab.close()
})

test('no disk here: memory only, asked once', async () => {
  const store = createBufferStore({ createBuffer: createFakeBuffer })
  let asked = 0
  const residency = createResidency({ store, hotIds: () => [], budgetBytes: BYTES, openDisk: async () => { asked++; return null } })
  store.put('a', fakeAudioBuffer(1000)); store.put('b', fakeAudioBuffer(1000))
  await residency.run(); await residency.run(); await residency.evictCold()
  assert.equal(asked, 1)
  assert.equal(store.stats.residentBytes, 2 * BYTES)
})

test('closed tabs\' audio is cleared without opening a store; an open tab\'s is left', async () => {
  const origin = createFakeOrigin()
  const dead = origin.openTab()
  const live = origin.openTab()
  const chunks = async function* () { yield new Float32Array(10).buffer }
  await (await openSpillStore({ sessionId: 'dead', nav: dead.nav, createWorker: dead.createWorker })).write('x', chunks(), 40)
  const kept = await openSpillStore({ sessionId: 'live', nav: live.nav, createWorker: live.createWorker })
  await kept.write('y', chunks(), 40)
  dead.close()
  const third = origin.openTab()
  assert.deepEqual(await removeDeadSpillSessions({ nav: third.nav }), ['dead'])
  assert.equal(await kept.size('y'), 40)
  // Nothing to clear, and no spill directory at all, are both fine.
  assert.deepEqual(await removeDeadSpillSessions({ nav: third.nav }), [])
  assert.deepEqual(await removeDeadSpillSessions({ nav: createFakeOrigin().openTab().nav }), [])
  live.close(); third.close()
})

test('hot buffers, as the editor asks today: all of the active file\'s history, every clipboard, the file being loaded', () => {
  const seg = id => ({ sourceBufferId: sourceId({}), sourceBufferId: id })
  const documents = [
    { id: 'A', segments: [seg('a1')] },
    { id: 'B', segments: [seg('b1')] },
    { id: 'C', segments: [seg('c1')] },
  ]
  const history = new Map([
    ['A', { undo: [{ segments: [seg('a-old')] }, { segments: [seg('a-new')] }], redo: [{ segments: [seg('a-redo')] }] }],
    ['B', { undo: [{ segments: [seg('b-old')] }], redo: [] }],
    ['C', { undo: [{ segments: [seg('c-old')] }], redo: [] }],
  ])
  const clips = [{ id: 'k1', segments: [seg('clip1')] }, { id: 'k2', segments: [seg('clip2')] }]
  const ids = hotBufferIds({
    documents, activeDocumentId: 'A', loadingDocumentId: 'B', history, clips, clipId: 'k1',
    historyReach: 'all', clipReach: 'all',
  })
  assert.deepEqual([...ids].sort(), ['a-new', 'a-old', 'a-redo', 'a1', 'b-old', 'b1', 'clip1', 'clip2'])
  assert.deepEqual([...documentBufferIds(documents[2], history.get('C'))].sort(), ['c-old', 'c1'])
  assert.deepEqual([...documentBufferIds(documents[2])], ['c1'])
  assert.equal(documentBufferIds(null).size, 0)
})
