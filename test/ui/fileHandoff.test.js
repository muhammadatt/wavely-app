import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { IDBFactory } from 'fake-indexeddb'

import { HANDOFF_TTL_MS, putHandoffFile, takeHandoffFile } from '../../src/platform/fileHandoff.js'
import { SUPPORTED_FORMATS, isSupportedFormat } from '../../src/audio/loader.js'

/**
 * The task pages' hand-off (`src/platform/fileHandoff.js`): a file parked in
 * IndexedDB by `/tools/<slug>/` and TAKEN once by the editor. A fresh fake
 * IndexedDB per test, so each starts empty.
 */
beforeEach(() => { globalThis.indexedDB = new IDBFactory() })

const audio = (name = 'take.wav', body = 'RIFF') => new File([body], name, { type: 'audio/wav' })

test('a parked file comes back whole, once', async () => {
  const key = await putHandoffFile(audio('chapter 3.wav', 'RIFFdata'))
  const got = await takeHandoffFile(key)
  assert.equal(got.name, 'chapter 3.wav')
  assert.equal(got.type, 'audio/wav')
  assert.equal(await got.text(), 'RIFFdata')
  assert.equal(await takeHandoffFile(key), null, 'single use: the second take finds nothing')
})

test('an expired hand-off is refused and removed', async () => {
  const t0 = 1_000_000
  const key = await putHandoffFile(audio(), t0)
  assert.equal(await takeHandoffFile(key, t0 + HANDOFF_TTL_MS + 1), null)
  assert.equal(await takeHandoffFile(key, t0), null, 'the refused take deleted it too')
})

test('putting a file sweeps the expired ones', async () => {
  const t0 = 1_000_000
  const stale = await putHandoffFile(audio('old.wav'), t0)
  const fresh = await putHandoffFile(audio('new.wav'), t0 + HANDOFF_TTL_MS + 1)
  // Read the stale entry as if no time had passed: it is gone, not just expired.
  assert.equal(await takeHandoffFile(stale, t0), null)
  assert.equal((await takeHandoffFile(fresh, t0 + HANDOFF_TTL_MS + 1)).name, 'new.wav')
})

test('only real keys are looked up', async () => {
  assert.equal(await takeHandoffFile('../../etc'), null)
  assert.equal(await takeHandoffFile(''), null)
})

test('the tool pages turn away what the editor cannot open', () => {
  // The drop zone uses the editor's own list, so the two cannot disagree.
  for (const f of SUPPORTED_FORMATS) assert.ok(isSupportedFormat(audio(`a.${f}`)), f)
  assert.ok(!isSupportedFormat(audio('a.aiff')), 'AIFF is not decoded by the editor')
  assert.ok(!isSupportedFormat(audio('notes.txt')))
})
