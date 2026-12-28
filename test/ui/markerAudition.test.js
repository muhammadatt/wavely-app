/**
 * Auditioning a range, and what a dragged marker snaps to.
 *
 * The behaviours the owner asked for in December 2026: double-click inside a
 * range to select it, a Play button per range row, a selection that snaps to
 * range edges, and a marker that snaps to a zero crossing.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { rangeAtTime, createMarker } from '../../src/audio/markers.js'
import { snapTime, snapMarkerTime, SNAP_PX, SNAP_ZERO_REACH_S } from '../../src/audio/snapping.js'
import { EDGE_DEFAULTS } from '../../src/composables/edgeSettings.js'
import { register } from 'node:module'
import { namedSource } from '../helpers/sources.js'

// Lets the editor's composables load under node:test: stubs the `?worker|url`
// imports and injects import.meta.env. The same block as the other composable
// tests in this directory.
const HOOKS = `
const SRC = ${JSON.stringify(new URL('../../src/', import.meta.url).href)}
export async function resolve(s, c, n) {
  if (/\\?(worker|url|raw)\\b/.test(s)) return { url: 'data:text/javascript,export default "x"', shortCircuit: true }
  return n(s, c)
}
export async function load(u, c, n) {
  const o = await n(u, c)
  if (u.startsWith(SRC) && o.format === 'module') o.source = 'if (!import.meta.env) import.meta.env = {};\\n' + String(o.source)
  return o
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS))

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
const waveform = read('../../src/components/WaveformArea.vue')
const panel = read('../../src/components/panels/MarkersPanel.vue')

// ── rangeAtTime: what a double click picks ──────────────────────────────────

const R = (start, end, name = '') => ({ ...createMarker(start, { end, name }) })
const P = start => ({ ...createMarker(start) })

test('a time inside a range finds it', () => {
  const ms = [R(1, 2, 'a'), R(3, 4, 'b')]
  assert.equal(rangeAtTime(ms, 1.5).name, 'a')
  assert.equal(rangeAtTime(ms, 3.5).name, 'b')
})

test('a time outside every range finds nothing', () => {
  assert.equal(rangeAtTime([R(1, 2)], 2.5), null)
  assert.equal(rangeAtTime([], 1), null)
  assert.equal(rangeAtTime(null, 1), null)
})

test('POINTS ARE NOT CANDIDATES — a point has no inside', () => {
  assert.equal(rangeAtTime([P(1), P(2)], 1.5), null)
  // And a point mixed in with ranges does not shadow them.
  assert.equal(rangeAtTime([P(1.5), R(1, 2, 'a')], 1.5).name, 'a')
})

test('THE SMALLEST ENCLOSING RANGE WINS, not the first', () => {
  // Ranges nest — a chapter holding its phrases, a bar holding its slices —
  // and the inner one is what the pointer meant. Order must not decide it.
  const outer = R(0, 10, 'chapter')
  const inner = R(4, 5, 'phrase')
  assert.equal(rangeAtTime([outer, inner], 4.5).name, 'phrase')
  assert.equal(rangeAtTime([inner, outer], 4.5).name, 'phrase')
  // Outside the inner one, the outer is still reachable.
  assert.equal(rangeAtTime([outer, inner], 8).name, 'chapter')
})

test('the edges count as inside, so a click on a boundary still picks it', () => {
  assert.equal(rangeAtTime([R(1, 2, 'a')], 1).name, 'a')
  assert.equal(rangeAtTime([R(1, 2, 'a')], 2).name, 'a')
})

// ── Selection snapping to markers ───────────────────────────────────────────

const base = {
  pixelsPerSecond: 100, segments: [], sampleRate: 48000, duration: 10,
}

test('a selection edge is taken by a nearby range edge', () => {
  const settings = { ...EDGE_DEFAULTS, snapToMarkers: true, snapZero: false }
  const markers = [R(2, 3)]
  // 4 px away at 100 px/s is 0.04 s.
  assert.equal(snapTime(2.04, { ...base, settings, markers, anchor: 0 }), 2)
  assert.equal(snapTime(2.96, { ...base, settings, markers, anchor: 0 }), 3)
})

test('and is left alone beyond the snap distance', () => {
  const settings = { ...EDGE_DEFAULTS, snapToMarkers: true, snapZero: false }
  const far = 2 + (SNAP_PX + 4) / base.pixelsPerSecond
  assert.equal(snapTime(far, { ...base, settings, markers: [R(2, 3)], anchor: 0 }), far)
})

test('with the switch off, markers are not magnets', () => {
  const settings = { ...EDGE_DEFAULTS, snapToMarkers: false, snapZero: false }
  assert.equal(snapTime(2.04, { ...base, settings, markers: [R(2, 3)], anchor: 0 }), 2.04)
})

test('a point is a magnet too — it is a place worth landing on', () => {
  const settings = { ...EDGE_DEFAULTS, snapToMarkers: true, snapZero: false }
  assert.equal(snapTime(5.03, { ...base, settings, markers: [P(5)], anchor: 0 }), 5)
})

test('markers default to being magnets, and omitting them is safe', () => {
  assert.equal(EDGE_DEFAULTS.snapToMarkers, true)
  // Callers that pass no markers must not throw — the default is [].
  assert.equal(snapTime(2.04, { ...base, settings: EDGE_DEFAULTS, anchor: 0 }), 2.04)
})

// ── Marker snapping ─────────────────────────────────────────────────────────

/** A one-segment timeline over `data`, in the shape operations.js reads. */
function segmentsOf(data, sampleRate = 48000) {
  const buffer = {
    sampleRate, numberOfChannels: 1, length: data.length,
    duration: data.length / sampleRate,
    getChannelData: () => data,
  }
  return [{
    id: 's', sourceBufferId: namedSource('b', buffer),
    sourceStart: 0, sourceEnd: data.length / sampleRate, outputStart: 0,
  }]
}

/** Negative before 1.0 s, positive after: one unambiguous crossing there. */
function rampSegments(sampleRate = 48000, seconds = 4) {
  const n = sampleRate * seconds
  const data = new Float32Array(n)
  for (let i = 0; i < n; i++) data[i] = (i - sampleRate) / sampleRate
  return segmentsOf(data, sampleRate)
}

test('A DRAGGED MARKER LANDS ON THE ZERO CROSSING, which is the point', () => {
  // A range edge becomes the first sample of an exported file, and a
  // discontinuity there is an audible click.
  const segments = rampSegments()
  const at = snapMarkerTime(1.004, {
    settings: EDGE_DEFAULTS, segments, sampleRate: 48000, duration: 4,
  })
  assert.ok(Math.abs(at - 1) < 0.0005, `landed at ${at}, expected ~1.0`)
  assert.notEqual(at, 1.004, 'and it really moved')
})

test('it is ON by default, where the selection switch is off', () => {
  assert.equal(EDGE_DEFAULTS.snapMarkersZero, true)
  assert.equal(EDGE_DEFAULTS.snapZero, false)
})

test('with the switch off the marker goes exactly where it was dropped', () => {
  const settings = { ...EDGE_DEFAULTS, snapMarkersZero: false }
  assert.equal(snapMarkerTime(1.004, {
    settings, segments: rampSegments(), sampleRate: 48000, duration: 4,
  }), 1.004)
})

test('nothing within reach leaves the time alone', () => {
  // All-positive audio: no crossing anywhere, so nothing to snap to.
  const segments = segmentsOf(new Float32Array(48000 * 4).fill(0.5))
  assert.equal(snapMarkerTime(2.5, {
    settings: EDGE_DEFAULTS, segments, sampleRate: 48000, duration: 4,
  }), 2.5)
})

test('a marker does NOT snap to the ruler, the playhead or another marker', () => {
  // Its magnets are deliberately not the selection's: pulling one marker onto
  // another would make a zero-length range out of a slip.
  const src = read('../../src/audio/snapping.js')
  const body = src.slice(src.indexOf('export function snapMarkerTime'))
  for (const forbidden of ['rulerStep', 'playhead', 'markers']) {
    assert.ok(!body.includes(forbidden), `snapMarkerTime must not use ${forbidden}`)
  }
  assert.ok(SNAP_ZERO_REACH_S > 0)
})

// ── Wiring ──────────────────────────────────────────────────────────────────

test('the waveform snaps a marker while it is dragged, not at the drop', () => {
  // So the flag shows where it will land.
  const move = waveform.slice(waveform.indexOf('function handleMarkerMove'))
  assert.ok(move.indexOf('snapMarkerTime') < move.indexOf('function handleMarkerUp'))
})

test('double click is wired, and skips the marker lane', () => {
  assert.match(waveform, /@dblclick="handleDoubleClick"/)
  const fn = waveform.slice(waveform.indexOf('function handleDoubleClick'))
  assert.ok(fn.indexOf('inMarkerLane') < fn.indexOf('rangeAtTime'),
    'a double click on a flag is its rename, not a selection')
  assert.match(fn.slice(0, fn.indexOf('\n}')), /setSelection\(range\.start, range\.end\)/)
})

test('the selection drag passes the markers in, or they could not be magnets', () => {
  assert.match(waveform, /markers: state\.markers/)
})

test('AUDITION PLAYS THE ROW: from its start, and never stops instead', async () => {
  // ⚠ The panel used to do this with requestTogglePlayback, so clicking a row
  // while anything played STOPPED it rather than auditioning that row; and
  // playRange starts from the playhead when it sits inside the selection, so
  // a row containing the playhead started midway. Found by Copilot's review
  // of PR #243. Tested as behaviour, against the real composable.
  const events = []
  globalThis.window = {
    dispatchEvent: e => { events.push(e.type); return true },
    addEventListener() {}, removeEventListener() {},
  }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }

  const { useEditorState } = await import('../../src/composables/useEditorState.js')
  const { useMarkers } = await import('../../src/composables/useMarkers.js')
  const { PLAY_EVENT, TOGGLE_PLAY_EVENT } = await import('../../src/ui/transportBus.js')

  const SR = 44100
  const editor = useEditorState()
  editor.createDocument('aud.wav', {
    duration: 10, sampleRate: SR, numberOfChannels: 1,
    getChannelData: () => new Float32Array(SR * 10),
  })
  const m = useMarkers()
  editor.setSelection(2, 5)
  editor.addRangeFromSelection()
  const range = editor.state.markers.find(k => k.end != null)

  // The playhead starts INSIDE the range: the case that used to start midway.
  editor.setPlayhead(3.5)
  assert.equal(m.auditionRange(range), true)

  assert.equal(editor.state.playhead, range.start, 'it must play from the start')
  assert.deepEqual(
    { start: editor.state.selection.start, end: editor.state.selection.end },
    { start: range.start, end: range.end })
  assert.deepEqual(events, [PLAY_EVENT], 'a plain Play, not a toggle')
  assert.ok(!events.includes(TOGGLE_PLAY_EVENT))

  // A point has nothing to play, and must not disturb the transport.
  events.length = 0
  assert.equal(m.auditionRange(editor.state.markers.find(k => k.end == null) ?? null), false)
  assert.deepEqual(events, [])

  delete globalThis.window
  delete globalThis.CustomEvent
})

test('the panel decides none of that itself', () => {
  // "Panels draw; composables decide" — the .vue must not reach the transport.
  assert.doesNotMatch(panel, /requestTogglePlayback/)
  assert.match(panel, /auditionRange/, 'it calls the composable')
})

test('the Play button is only on range rows', () => {
  assert.match(panel, /v-if="isRange\(m\)" type="button" class="mk-play"/)
})
