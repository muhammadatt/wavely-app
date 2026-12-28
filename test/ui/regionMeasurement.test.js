/** The measurement behind Statistics and Loudness Normalize: when its figures are stale. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { effectScope, nextTick } = await import('vue')
const { useEditorState } = await import('../../src/composables/useEditorState.js')
const { useRegionMeasurement } = await import('../../src/composables/useRegionMeasurement.js')

const wait = ms => new Promise(r => setTimeout(r, ms))
let n = 0

function setup() {
  const { appState, state } = useEditorState()
  const id = `m${++n}`
  const segments = [{ id: 's', sourceBufferId: null, duration: 10, outputStart: 0 }]
  appState.documents.push({
    id, name: id, segments, selection: { start: 1, end: 3 }, revision: 0,
    currentFile: { sampleRate: 100, channels: 1 },
  })
  appState.activeDocumentId = id
  const passes = []
  const scope = effectScope()
  const m = scope.run(() => useRegionMeasurement(
    (segs, start, end) => new Promise(resolve => passes.push({ start, end, resolve })), 'Test'))
  return { state, passes, scope, m }
}

test('figures are marked stale at once, and keep saying what they were measured on', async () => {
  const { state, passes, scope, m } = setup()
  passes[0].resolve('selection')
  await wait(0)
  assert.equal(m.measuring.value, false)
  assert.equal(m.measuredRegion.value.whole, false)

  state.selection = null
  await nextTick()
  assert.equal(m.measuring.value, true, 'stale from the change, not from the debounce ending')
  assert.equal(m.measuredRegion.value.whole, false, 'the old figures are still the selection’s')

  await wait(260)
  passes[1].resolve('file')
  await wait(0)
  assert.equal(m.measurement.value, 'file')
  assert.equal(m.measuredRegion.value.whole, true)
  assert.equal(m.measuring.value, false)
  scope.stop()
})

test('a pass landing during the next debounce does not clear the stale mark', async () => {
  const { state, passes, scope, m } = setup()
  state.selection = null
  await nextTick()
  passes[0].resolve('selection')
  await wait(0)
  assert.equal(m.measuring.value, true)
  await wait(260)
  passes[1].resolve('file')
  await wait(0)
  assert.equal(m.measuring.value, false)
  scope.stop()
})

test('a file emptied while it is measured stops measuring', async () => {
  const { state, scope, m, passes } = setup()
  state.selection = null
  state.segments = []
  await nextTick()
  await wait(260)
  passes[0].resolve('old')
  await wait(0)
  assert.equal(m.measurement.value, null)
  assert.equal(m.measuring.value, false)
  scope.stop()
})
