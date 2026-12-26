import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

import {
  SILENCE_TRIM_DEFAULTS, centerCuts, detectorSettingsFor, normalizeSilenceTrim,
} from '../../src/audio/silenceTrim.js'

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`)

test('a 7 s silence at a 3 s maximum loses its middle 4 s', () => {
  // The owner's example: 1.5 s of the silence stays on each side of the cut.
  const [cut] = centerCuts([{ start: 10, end: 17 }], 3)
  near(cut.start, 11.5)
  near(cut.end, 15.5)
})

test('a silence no longer than the maximum is left alone', () => {
  assert.deepEqual(centerCuts([{ start: 0, end: 3 }, { start: 5, end: 7.5 }], 3), [])
})

test('a maximum of 0 takes the whole silence', () => {
  assert.deepEqual(centerCuts([{ start: 2, end: 4 }], 0), [{ start: 2, end: 4 }])
})

test('the detector gets one threshold, and the maximum as its shortest silence', () => {
  assert.deepEqual(detectorSettingsFor({ thresholdDb: -40, maxSilenceS: 1.5 }),
    { silenceDb: -40, validDb: -40, silenceMs: 1500, validMs: 0 })
  // Outside what the detector accepts: clamped, and centerCuts does the rest.
  assert.equal(detectorSettingsFor({ thresholdDb: -40, maxSilenceS: 0 }).silenceMs, 50)
  assert.equal(detectorSettingsFor({ thresholdDb: -40, maxSilenceS: 20 }).silenceMs, 5000)
  assert.deepEqual(centerCuts([{ start: 0, end: 8 }], 20), [], 'so a 20 s maximum cuts nothing from 8 s')
})

test('settings are clamped and fall back to the defaults', () => {
  assert.deepEqual(normalizeSilenceTrim({}), SILENCE_TRIM_DEFAULTS)
  assert.deepEqual(normalizeSilenceTrim({ thresholdDb: 12, maxSilenceS: -1 }), { thresholdDb: 0, maxSilenceS: 0 })
})

test('the panel asks for a threshold and a maximum, and holds the CUTS', () => {
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8')
  const panel = read('../../src/components/panels/RemoveSilencesPanel.vue')
  assert.match(panel, /id="rs-thr" v-model\.number="trim\.thresholdDb" type="range"/, 'Threshold is a slider')
  assert.doesNotMatch(panel, /Shorten/, 'the action is called Trim')
  assert.match(panel, /id="rs-max" v-model="maxText" type="number"/)
  assert.doesNotMatch(panel, /silenceMs|validDb/, 'the phrase detector\'s four fields are not on this tool')
  const cue = read('../../src/composables/useAutoCue.js')
  assert.match(cue, /const cuts = centerCuts\(found\.silences, trim\.maxSilenceS\)/)
  assert.match(cue, /silences\.value = cuts/, 'what is shaded, heard and deleted is the middle')
})

// ── Review fixes (PR 251) ────────────────────────────────────────────────────
test('a selection Hear made is not taken for a region to scan', async () => {
  const { isHeardSelection, noteHeardSelection } = await import('../../src/composables/silencePreview.js')
  noteHeardSelection({ start: 1.2, end: 1.9 })
  assert.equal(isHeardSelection({ start: 1.2, end: 1.9 }), true)
  assert.equal(isHeardSelection({ start: 1.2, end: 2.4 }), false, 'a region the user chose still scans')
  assert.equal(isHeardSelection(null), false)
  noteHeardSelection(null)
  assert.equal(isHeardSelection({ start: 1.2, end: 1.9 }), false)

  const src = await readFile(new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  assert.match(src, /if \(isHeardSelection\(sel\)\) return silenceScan\.value\?\.span \?\? whole/)
  assert.match(src, /noteHeardSelection\(state\.selection\)/)
})

test('Remove Silences keeps its own scan record, apart from the phrase scan', async () => {
  const src = await readFile(new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  const noteScan = src.slice(src.indexOf('function noteScan('), src.indexOf('function noteSilences('))
  assert.doesNotMatch(noteScan, /silenceScan|silences\.value/, 'a phrase scan must not touch the silence result')
  const reset = src.slice(src.indexOf('function resetSettings()'), src.indexOf('return {', src.indexOf('function resetSettings()')))
  assert.doesNotMatch(reset, /forgetScan\(\)/, 'resetting the phrase settings must not drop found silences')
  const panel = await readFile(new URL('../../src/components/panels/RemoveSilencesPanel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /lastScan/)
})

test('an empty Maximum silence field changes nothing and cannot break the panel', async () => {
  const src = await readFile(new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  const fn = src.slice(src.indexOf('function setMaxSilence('), src.indexOf('function resetSettings()'))
  assert.match(fn, /value === ''[^\n]*return/)
  assert.match(fn, /Number\.isFinite\(n\)\) return/)
  const panel = await readFile(new URL('../../src/components/panels/RemoveSilencesPanel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /v-model\.number="trim\.maxSilenceS"/, 'the setting is never bound to the raw field')
  assert.match(panel, /Number\(v\) \|\| 0/, 'the note survives a value that is not a number')
})

test('anything over Threshold ends a silence, however short', () => {
  assert.equal(detectorSettingsFor({ thresholdDb: -48, maxSilenceS: 0.5 }).validMs, 0)
})

test('a setting changed during the first Find still re-finds', async () => {
  const src = await readFile(new URL('../../src/composables/useAutoCue.js', import.meta.url), 'utf8')
  assert.match(src, /if \(!silenceScan\.value && !findingSilences\) return/)
})
