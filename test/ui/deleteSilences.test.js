/**
 * Delete Silences — removing many spans as one edit.
 *
 * TwistedWave's "Delete Silences" and "Delete Silences and Mark" (manual
 * §4.7), against the real editor rather than a stand-in.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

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

const { getTimelineDuration } = await import('../../src/audio/operations.js')
const { useEditorState } = await import('../../src/composables/useEditorState.js')
const { edgeSettings } = await import('../../src/composables/edgeSettings.js')

const SR = 44100
class FakeBuffer {
  constructor(channels, sampleRate = SR) {
    this.data = channels
    this.numberOfChannels = channels.length
    this.length = channels[0].length
    this.sampleRate = sampleRate
    this.duration = this.length / sampleRate
  }
  getChannelData(ch) { return this.data[ch] }
  copyToChannel(src, ch) { this.data[ch].set(src) }
}
globalThis.AudioBuffer = function AudioBuffer({ length, numberOfChannels, sampleRate }) {
  return new FakeBuffer(Array.from({ length: numberOfChannels }, () => new Float32Array(length)), sampleRate)
}

/** A 10 s document whose samples count up, so what survives is identifiable. */
function tenSeconds() {
  const editor = useEditorState()
  const n = SR * 10
  const data = new Float32Array(n)
  for (let i = 0; i < n; i++) data[i] = i / n
  editor.createDocument('t.wav', new FakeBuffer([data]))
  return editor
}

const dur = editor => getTimelineDuration(editor.state.segments)

test('many spans go in ONE edit, and one undo brings them all back', () => {
  const editor = tenSeconds()
  const before = dur(editor)
  const out = editor.performDeleteSpans([
    { start: 0, end: 1 }, { start: 2.5, end: 4 }, { start: 5, end: 7 },
  ])
  assert.equal(out.removed, 3)
  assert.ok(Math.abs(out.seconds - 4.5) < 1e-6)
  assert.ok(Math.abs(dur(editor) - (before - 4.5)) < 1e-3,
    `timeline is ${dur(editor)}, expected ${before - 4.5}`)
  editor.undo()
  assert.ok(Math.abs(dur(editor) - before) < 1e-6, 'one undo, not three')
})

test('BACK TO FRONT — a forward pass would cut the wrong audio', () => {
  // Each delete shortens the timeline, so working forwards leaves every later
  // span pointing past where its audio now is. What survives says which.
  const editor = tenSeconds()
  // Smoothing off: it bakes a 5 ms crossfade clip at every join, which is
  // correct and would obscure the structure this test is about.
  const smooth = edgeSettings.smoothJoins
  edgeSettings.smoothJoins = false
  try {
    editor.performDeleteSpans([{ start: 1, end: 2 }, { start: 5, end: 6 }])
    // Three pieces left: 0–1, 2–5, 6–10, in that order and at those sources.
    const sources = editor.state.segments
      .map(s => [Number(s.sourceStart.toFixed(3)), Number(s.sourceEnd.toFixed(3))])
    assert.deepEqual(sources, [[0, 1], [2, 5], [6, 10]])
  } finally { edgeSettings.smoothJoins = smooth }
})

test('the spans need not arrive in order', () => {
  const smooth = edgeSettings.smoothJoins
  edgeSettings.smoothJoins = false
  try {
    const a = tenSeconds()
    a.performDeleteSpans([{ start: 1, end: 2 }, { start: 5, end: 6 }])
    const ordered = a.state.segments.map(s => [s.sourceStart, s.sourceEnd])
    const b = tenSeconds()
    b.performDeleteSpans([{ start: 5, end: 6 }, { start: 1, end: 2 }])
    assert.deepEqual(b.state.segments.map(s => [s.sourceStart, s.sourceEnd]), ordered)
  } finally { edgeSettings.smoothJoins = smooth }
})

test('MARKERS LAND WHERE THE CUTS ARE, not where the spans were', () => {
  // In the finished timeline a cut sits at its start minus everything removed
  // before it. Marking the raw span starts would put every marker but the
  // first in the wrong place.
  const editor = tenSeconds()
  const smooth = edgeSettings.smoothJoins
  edgeSettings.smoothJoins = false        // so joins are exact, not crossfaded
  try {
    const out = editor.performDeleteSpans(
      [{ start: 1, end: 2 }, { start: 5, end: 6 }, { start: 8, end: 9 }],
      'delete silences and mark', { mark: true })
    // Cuts at 1, then 5−1=4, then 8−2=6.
    assert.deepEqual(out.joins.map(j => Number(j.toFixed(3))), [1, 4, 6])
    assert.deepEqual(
      editor.state.markers.map(m => Number(m.start.toFixed(3))), [1, 4, 6])
  } finally { edgeSettings.smoothJoins = smooth }
})

test('without mark, nothing is added to the list', () => {
  const editor = tenSeconds()
  editor.performDeleteSpans([{ start: 1, end: 2 }])
  assert.equal(editor.state.markers.length, 0)
})

test('a cut at the very start marks nothing — there is no join there', () => {
  const editor = tenSeconds()
  const out = editor.performDeleteSpans([{ start: 0, end: 1 }], 'x', { mark: true })
  assert.deepEqual(out.joins.map(j => Number(j.toFixed(3))), [0])
  assert.equal(editor.state.markers.length, 0, 'a marker at 0 marks nothing')
})

test('empty, inverted and out-of-range spans are refused, not acted on', () => {
  const editor = tenSeconds()
  const before = dur(editor)
  assert.equal(editor.performDeleteSpans([]), null)
  assert.equal(editor.performDeleteSpans(null), null)
  assert.equal(editor.performDeleteSpans([{ start: 3, end: 3 }]), null)
  assert.equal(editor.performDeleteSpans([{ start: 4, end: 2 }]), null)
  assert.equal(dur(editor), before, 'and the timeline is untouched')
})

test('a span running past the end is clamped to it', () => {
  const editor = tenSeconds()
  const out = editor.performDeleteSpans([{ start: 9, end: 999 }])
  assert.ok(Math.abs(out.seconds - 1) < 1e-3, `removed ${out.seconds}, expected 1`)
  assert.ok(Math.abs(dur(editor) - 9) < 1e-3)
})

test('the playhead is pulled back onto the shortened timeline', () => {
  const editor = tenSeconds()
  editor.state.playhead = 9.5
  editor.performDeleteSpans([{ start: 0, end: 5 }])
  assert.ok(editor.state.playhead <= dur(editor) + 1e-9,
    `playhead ${editor.state.playhead} is past the end ${dur(editor)}`)
})
