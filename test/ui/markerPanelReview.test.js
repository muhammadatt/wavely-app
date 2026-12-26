/**
 * The Markers and Beat Slicer panels after the December 2026 UI review: what
 * the list's rows do, what a label import does to markers already there, and
 * that a silence scan outlives the panel that ran it.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'

// useAutoCue reaches the worklet loaders, whose ?worker&url imports are
// Vite's. The same stub deleteSilences.test.js registers.
const HOOKS = `
const SRC = ${JSON.stringify(new URL('../../src/', import.meta.url).href)}
export async function resolve(specifier, context, next) {
  if (/\\?(worker|url|raw)\\b/.test(specifier)) {
    return { url: 'data:text/javascript,export default "stub:asset"', shortCircuit: true }
  }
  return next(specifier, context)
}
export async function load(url, context, next) {
  const out = await next(url, context)
  if (url.startsWith(SRC) && out.format === 'module') {
    out.source = 'if (!import.meta.env) import.meta.env = {};\\n' + String(out.source)
  }
  return out
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS))

const events = []
globalThis.window = {
  dispatchEvent: e => { events.push(e.type); return true },
  addEventListener() {}, removeEventListener() {},
}
globalThis.CustomEvent = class { constructor(type) { this.type = type } }

const { useEditorState } = await import('../../src/composables/useEditorState.js')
const { useMarkers } = await import('../../src/composables/useMarkers.js')
const { useAutoCue } = await import('../../src/composables/useAutoCue.js')
const { edgeSettings } = await import('../../src/composables/edgeSettings.js')
const { PLAY_EVENT } = await import('../../src/ui/transportBus.js')
const { nextTick } = await import('vue')

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const SR = 44100

function open(name, duration = 10) {
  const editor = useEditorState()
  editor.createDocument(name, {
    duration, sampleRate: SR, numberOfChannels: 1,
    getChannelData: () => new Float32Array(SR * duration),
  })
  edgeSettings.snapZero = false
  edgeSettings.snapMarkersZero = false
  return editor
}

const labelFile = text => ({ target: { files: [{ text: async () => text }], value: 'x' } })

// ── The list ────────────────────────────────────────────────────────────────

test('a range row selects its range; a point row only moves the playhead', () => {
  const editor = open('rows.wav')
  const m = useMarkers()
  editor.setSelection(2, 5)
  editor.addRangeFromSelection()
  editor.dropMarker(7)
  editor.clearSelection()
  events.length = 0

  const range = editor.state.markers.find(k => k.end != null)
  assert.equal(m.goToMarker(range), true)
  assert.deepEqual({ ...editor.state.selection }, { start: 2, end: 5 })
  assert.equal(editor.state.playhead, 2)
  assert.deepEqual(events, [], 'going to a marker plays nothing — that is the ▶')

  editor.clearSelection()
  m.goToMarker(editor.state.markers.find(k => k.end == null))
  assert.equal(editor.state.playhead, 7)
  assert.equal(editor.state.selection, null)
})

test('the list knows which marker the playhead is in', () => {
  const editor = open('current.wav')
  const m = useMarkers()
  editor.setSelection(1, 9); editor.addRangeFromSelection()
  editor.setSelection(2, 3); editor.addRangeFromSelection()
  const point = editor.dropMarker(9.5)
  const [outer, inner] = editor.state.markers.filter(k => k.end != null)

  editor.setPlayhead(2.5)
  assert.equal(m.currentMarkerId.value, inner.id, 'the smallest range holding it')
  editor.setPlayhead(5)
  assert.equal(m.currentMarkerId.value, outer.id)
  editor.setPlayhead(9.5)
  assert.equal(m.currentMarkerId.value, point)
  editor.setPlayhead(0.2)
  assert.equal(m.currentMarkerId.value, null)
})

// ── Label import ────────────────────────────────────────────────────────────

test('importing a label file ADDS to the markers already there', async () => {
  const editor = open('import.wav')
  const m = useMarkers()
  editor.dropMarker(1, { name: 'Mine' })

  await m.importLabels(labelFile('2.000000\t4.000000\tTake\n6.000000\t6.000000\tCue\n'))
  assert.deepEqual(editor.state.markers.map(k => k.name), ['Mine', 'Take', 'Cue'])

  // The same file again adds nothing and costs no undo step.
  const rev = editor.state.revision
  await m.importLabels(labelFile('2.000000\t4.000000\tTake\n6.000000\t6.000000\tCue\n'))
  assert.equal(editor.state.markers.length, 3)
  assert.equal(editor.state.revision, rev)

  editor.undo()
  assert.deepEqual(editor.state.markers.map(k => k.name), ['Mine'], 'one undo takes the import back')
})

// ── Silences ────────────────────────────────────────────────────────────────

test('Hear selects the silence AND plays it from its start', () => {
  const editor = open('hear.wav')
  const cue = useAutoCue()
  cue.silences.value = [{ start: 1, end: 2 }, { start: 4, end: 5 }]
  editor.setPlayhead(8)
  events.length = 0

  cue.stepSilence(1)
  assert.deepEqual({ ...editor.state.selection }, { start: 1, end: 2 })
  assert.equal(editor.state.playhead, 1)
  assert.deepEqual(events, [PLAY_EVENT])
  const panel = read('../../src/components/panels/RemoveSilencesPanel.vue')
  assert.doesNotMatch(panel, /press Play/, 'and the panel no longer asks for a second press')
})

test('a scan outlives the panel: a second useAutoCue() sees the same silences', () => {
  open('persist.wav')
  const first = useAutoCue()
  first.silences.value = [{ start: 1, end: 2 }]
  first.silenceIndex.value = 0
  const second = useAutoCue()
  assert.deepEqual(second.silences.value, [{ start: 1, end: 2 }])
  assert.equal(second.silenceIndex.value, 0)
})

test('but not an edit to the timeline it was found on', async () => {
  const editor = open('stale.wav')
  const cue = useAutoCue()
  cue.silences.value = [{ start: 1, end: 2 }]
  editor.performDeleteSpans([{ start: 0, end: 0.5 }])
  await nextTick()
  assert.deepEqual(useAutoCue().silences.value, [])
})

// ── Layout and wording ──────────────────────────────────────────────────────

test('the marker list sits above the detectors that fill it', () => {
  const panel = read('../../src/components/panels/MarkersPanel.vue')
  const list = panel.indexOf('<ul v-else class="mk-list">')
  assert.ok(list > -1)
  assert.ok(list < panel.indexOf('>Find phrases<'))
})

test('silences are their own tool: found and deleted outside Markers', () => {
  // An edit, not an annotation — it only shared the phrase detector.
  const markers = read('../../src/components/panels/MarkersPanel.vue')
  assert.doesNotMatch(markers, /findSilences|deleteSilences|stepSilence/)
  const panel = read('../../src/components/panels/RemoveSilencesPanel.vue')
  for (const call of ['findSilences', 'stepSilence(-1)', 'stepSilence(1)', 'deleteSilences()', 'deleteSilences({ mark: true })']) {
    assert.ok(panel.includes(call), call)
  }
  assert.match(read('../../src/ui/registry.js'), /id: 'remove-silences',\s+release: 'dev',/)
})

test('converting a marker is said in words, not a bare glyph', () => {
  const panel = read('../../src/components/panels/MarkersPanel.vue')
  assert.match(panel, /'Make point' : 'Make range'/)
  assert.doesNotMatch(panel, /'↦' : '↔'/)
})

test('the slicer names its step buttons and can play one slice', () => {
  const panel = read('../../src/components/panels/SlicerPanel.vue')
  assert.match(panel, /@click="playSlice"/)
  // The Extend buttons are gone (owner: unclear what they were for); the
  // { } keys they advertised still work and the panel says so.
  assert.doesNotMatch(panel, /extendToNextHit|extendToPrevHit/)
  assert.match(panel, /grow the selection one hit at a time/)
  assert.match(panel, /About \{\{ shown\.tempo \}\} BPM/)
})

test('found silences are shaded on the waveform while their panel is open', () => {
  // They were a count and nothing else. Shading, not markers: marker ranges
  // would be exported, listed and left behind after the delete.
  const panel = read('../../src/components/panels/RemoveSilencesPanel.vue')
  assert.match(panel, /showOnWaveform\(\)/)
  const area = read('../../src/components/WaveformArea.vue')
  assert.match(area, /shadeSpans: silencePreview\.active \? silences\.value : \[\]/)
  assert.match(read('../../src/audio/renderer.js'), /shadeSpans\.forEach/)
  const cue = read('../../src/composables/useAutoCue.js')
  assert.match(cue, /onScopeDispose\(\(\) => \{[^}]*silencePreview\.active = false \}\)/)
})
