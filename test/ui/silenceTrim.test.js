import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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
    { silenceDb: -40, validDb: -40, silenceMs: 1500, validMs: 25 })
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
  assert.match(panel, /v-model\.number="trim\.maxSilenceS"/)
  assert.doesNotMatch(panel, /silenceMs|validDb/, 'the phrase detector\'s four fields are not on this tool')
  const cue = read('../../src/composables/useAutoCue.js')
  assert.match(cue, /const cuts = centerCuts\(found\.silences, trim\.maxSilenceS\)/)
  assert.match(cue, /silences\.value = cuts/, 'what is shaded, heard and deleted is the middle')
})
