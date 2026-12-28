/**
 * Convert Channels: the mix, the commit with its undo, and timelines that hold
 * clips with fewer channels than the file. Loader stub as in regionApply.test.js.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { namedSource } from '../helpers/sources.js'
import { segmentBuffer } from '../../src/audio/sources.js'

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


const { toMono } = await import('../../src/audio/dsp/mono.js')
const { renderMono, renderRegionToBuffer } = await import('../../src/audio/processing.js')
const { regionPeakDb, regionAlignDb } = await import('../../src/audio/analysisWindow.js')
const { applyToRegion } = await import('../../src/composables/regionApply.js')
const { useEditorState } = await import('../../src/composables/useEditorState.js')

const SR = 1000
globalThis.AudioBuffer = function AudioBuffer({ length, numberOfChannels }) {
  return new FakeBuffer(Array.from({ length: numberOfChannels }, () => new Float32Array(length)))
}
class FakeBuffer {
  // As a real AudioBuffer: keeps Vue from wrapping it in a proxy.
  get [Symbol.toStringTag]() { return 'AudioBuffer' }

  constructor(channels) {
    this.data = channels.map(c => Float32Array.from(c))
    this.numberOfChannels = channels.length
    this.length = channels[0].length
    this.sampleRate = SR
    this.duration = this.length / SR
  }
  getChannelData(ch) {
    if (ch >= this.numberOfChannels) throw new RangeError('IndexSizeError')
    return this.data[ch]
  }
  copyToChannel(src, ch) { this.data[ch].set(src) }
}
const ctx = { createBuffer: (n, len) => new FakeBuffer(Array.from({ length: n }, () => new Float32Array(len))) }
const stereo = () => new FakeBuffer([new Float32Array(SR).fill(0.5), new Float32Array(SR).fill(-0.25)])
const seg = b => [{ id: 's', sourceBufferId: namedSource('b', b), sourceStart: 0, sourceEnd: 1, outputStart: 0 }]

test('the mix averages, and one side is taken as it is', () => {
  const make = () => [Float32Array.of(1, 0.5), Float32Array.of(1, -0.5)]
  assert.deepEqual([...toMono(make(), 'all')], [1, 0])
  assert.deepEqual([...toMono(make(), 'left')], [1, 0.5])
  assert.deepEqual([...toMono(make(), 'right')], [1, -0.5])
  assert.deepEqual([...toMono([Float32Array.of(0.3)], 'right')], [Math.fround(0.3)])
})

test('rendering to mono never writes to the source buffer', async () => {
  const b = stereo()
  const out = await renderMono(seg(b), 0, 1, 'all', ctx, SR, 2)
  assert.equal(out.numberOfChannels, 1)
  assert.equal(out.length, SR)
  assert.equal(out.data[0][10], 0.125)
  assert.equal(b.data[0][10], 0.5)
})

test('converting sets the channel count, and undo / redo carry it', async () => {
  const editor = useEditorState()
  editor.createDocument('stereo.wav', stereo())
  const real = { ...editor, getAudioContext: () => ctx }
  const out = await applyToRegion({
    what: 'It', label: 'it', busy: '...', start: 0, end: 1,
    render: async r => ({ buffer: await renderMono(r.segments, r.start, r.end, 'all', r.ctx, r.sampleRate, r.channels), fileChannels: 1 }),
  }, { editor: real, peakCache: async () => ({}) })
  assert.ok(out)
  assert.equal(editor.state.currentFile.channels, 1)
  editor.undo()
  assert.equal(editor.state.currentFile.channels, 2)
  assert.equal(segmentBuffer(editor.state.segments[0]).numberOfChannels, 2)
  editor.redo()
  assert.equal(editor.state.currentFile.channels, 1)
})

test('a mono clip in a stereo timeline plays on both channels instead of throwing', () => {
  const segs = seg(new FakeBuffer([new Float32Array(SR).fill(0.5)]))
  const [l, r] = renderRegionToBuffer(segs, 0, 1, SR, 2)
  assert.equal(l[5], 0.5)
  assert.equal(r[5], 0.5)
  assert.ok(Math.abs(regionPeakDb(segs, 0, 1, SR, 2) + 6.02) < 0.01)
  assert.ok(Number.isFinite(regionAlignDb(segs, 0, 1, SR, 2)))
})

test('a stereo clip pasted into a mono file is mixed, and stays stereo on the clipboard', () => {
  const editor = useEditorState()
  const ramp = new FakeBuffer([
    Float32Array.from({ length: SR }, (_, i) => i / SR), new Float32Array(SR).fill(-0.5)])
  editor.createDocument('from.wav', ramp)
  editor.state.selection = { start: 0.25, end: 0.75 }
  editor.performCopy()
  editor.createDocument('mono.wav', new FakeBuffer([new Float32Array(SR)]))
  assert.equal(editor.performPaste(1), true)

  const pasted = editor.state.segments.at(-1)
  assert.equal(segmentBuffer(pasted).numberOfChannels, 1)
  assert.equal(segmentBuffer(pasted).length, SR / 2, 'only the part that plays is kept')
  assert.ok(editor.getPeakCache(pasted.sourceBufferId))
  assert.equal('sourceBuffer' in pasted, false, 'the segment names its audio, and the store holds it')
  const [out] = renderRegionToBuffer(editor.state.segments, 0, 1.5, SR, 1)
  assert.ok(Math.abs(out[1000 + 100] - (0.35 - 0.5) / 2) < 1e-6)
  assert.ok(Math.abs(ramp.data[0][350] - 0.35) < 1e-6, 'the source is untouched')

  editor.createDocument('stereo2.wav', stereo())
  editor.performPaste(0)
  assert.equal(segmentBuffer(editor.state.segments[0]), ramp)
})

test('a restored file is as wide as its widest clip', () => {
  const editor = useEditorState()
  const mono = new FakeBuffer([new Float32Array(SR)])
  const both = new Map([['m', mono], ['s', stereo()]])
  const at = (id, outputStart) => ({ id, sourceBufferId: id, sourceStart: 0, sourceEnd: 1, outputStart })
  const id = editor.restoreDocument({ name: 'x.wav', segments: [at('m', 0), at('s', 1)], selection: null }, both)
  assert.equal(editor.getDocument(id).currentFile.channels, 2)
})

test('mono to stereo is the count alone: no new audio, both sides equal, undoable', async () => {
  const { measureBandSpectrum } = await import('../../src/audio/saturationBenchAnalysis.js')
  const { snapshotDocument } = await import('../../src/audio/sessionSnapshot.js')
  const editor = useEditorState()
  const mono = new FakeBuffer([Float32Array.from({ length: SR }, (_, i) => Math.sin(i))])
  editor.createDocument('m.wav', mono)
  const id = editor.appState.activeDocumentId
  assert.equal(editor.performMakeStereo(), true)
  assert.equal(editor.performMakeStereo(), false, 'already stereo')
  const { state } = editor
  assert.equal(state.currentFile.channels, 2)
  assert.equal(segmentBuffer(state.segments[0]), mono)
  const [l, r] = renderRegionToBuffer(state.segments, 0, 1, SR, 2)
  assert.deepEqual(l, r)
  assert.equal(l[7], mono.data[0][7])
  assert.deepEqual(
    measureBandSpectrum(state.segments, 0, 1, SR, 2), measureBandSpectrum(state.segments, 0, 1, SR, 1))

  // Session autosave keeps the count, which the clips alone cannot tell it.
  const back = editor.restoreDocument(snapshotDocument(editor.getDocument(id)), new Map([[state.segments[0].sourceBufferId, mono]]))
  assert.equal(editor.getDocument(back).currentFile.channels, 2)

  editor.undo()
  assert.equal(state.currentFile.channels, 1)
  editor.redo()
  assert.equal(state.currentFile.channels, 2)
})

test('a stereo clip keeps both sides in a mono file made stereo', () => {
  const editor = useEditorState()
  const both = stereo()
  editor.createDocument('s.wav', both)
  editor.state.selection = { start: 0, end: 0.5 }
  editor.performCopy()
  editor.createDocument('m2.wav', new FakeBuffer([new Float32Array(SR)]))
  editor.performMakeStereo()
  editor.performPaste(1)
  const [l, r] = renderRegionToBuffer(editor.state.segments, 0, 1.5, SR, 2)
  assert.equal(l[1100], 0.5)
  assert.equal(r[1100], -0.25)
})

test('a pasted clip never starts below zero, whatever its cut time rounds to', async () => {
  const { clipToMono } = await import('../../src/audio/monoClip.js')
  const rate = 48000
  const buffer = chans => Object.assign(new FakeBuffer(chans), { sampleRate: rate })
  const src = buffer([new Float32Array(rate * 2).fill(0.5), new Float32Array(rate * 2).fill(0.5)])
  for (const at of [0.028999999999999998, 0.09899999999999999]) {
    const { segments: [s], buffers } = clipToMono(
      [{ sourceBufferId: namedSource('s', src), sourceStart: at, sourceEnd: at + 1, outputStart: 0 }],
      n => buffer([new Float32Array(n)]))
    // The caller stores the new buffers before the segments are read.
    for (const [id, made] of buffers) namedSource(id, made)
    assert.ok(s.sourceStart >= 0, `${at} -> ${s.sourceStart}`)
    const [out] = renderRegionToBuffer([s], 0, 1, rate, 1)
    assert.equal(out[1000], 0.5)
  }
})
