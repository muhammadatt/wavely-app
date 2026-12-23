/**
 * Selection edges and joins: zero crossings, snapping, and the crossfade an
 * edit leaves where two pieces meet (as heard, and as every render reads it).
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

const { renderRegionToBuffer } = await import('../../src/audio/processing.js')
const { getTimelineDuration } = await import('../../src/audio/operations.js')
const { zeroCrossingNear, selectionToZero } = await import('../../src/audio/zeroCross.js')
const { snapTime } = await import('../../src/audio/snapping.js')
const { edgeSettings } = await import('../../src/composables/edgeSettings.js')
const { applyToRegion } = await import('../../src/composables/regionApply.js')
const { renderReversed, renderInverted, renderChannelMix } = await import('../../src/audio/processing.js')
const { MIX_PRESETS } = await import('../../src/audio/dsp/channelMix.js')
const { toMono } = await import('../../src/audio/dsp/mono.js')
const { useEditorState } = await import('../../src/composables/useEditorState.js')

const SR = 44100
class FakeBuffer {
  get [Symbol.toStringTag]() { return 'AudioBuffer' }

  constructor(channels, sampleRate = SR) {
    this.data = channels
    this.numberOfChannels = channels.length
    this.length = channels[0].length
    this.sampleRate = sampleRate
    this.duration = this.length / sampleRate
  }
  getChannelData(ch) {
    if (ch >= this.numberOfChannels) throw new RangeError('IndexSizeError')
    return this.data[ch]
  }
  copyToChannel(src, ch) { this.data[ch].set(src) }
}
globalThis.AudioBuffer = function AudioBuffer({ length, numberOfChannels, sampleRate }) {
  return new FakeBuffer(Array.from({ length: numberOfChannels }, () => new Float32Array(length)), sampleRate)
}

const HZ = 110
const sine = (n, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * HZ * i) / SR))
/** The steepest step the sine itself takes, sample to sample. */
const SLEW = (0.5 * 2 * Math.PI * HZ) / SR
const biggestStep = (x) => {
  let m = 0
  for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]))
  return m
}
const render = (state, channels = 1) =>
  renderRegionToBuffer(state.segments, 0, getTimelineDuration(state.segments), SR, channels)

function open(data = [sine(3 * SR)]) {
  const editor = useEditorState()
  editor.createDocument('tone.wav', new FakeBuffer(data))
  return editor
}

// Half a cycle apart: the ends of a cut from peak to trough.
const PEAK = 1 + 0.25 / HZ
const TROUGH = 2 + 0.75 / HZ

test('a cut leaves no jump, keeps the length, and touches only the 5 ms around it', (t) => {
  const editor = open()
  t.after(() => { edgeSettings.smoothJoins = true })
  editor.setSelection(PEAK, TROUGH)
  const { start, end } = editor.state.selection

  edgeSettings.smoothJoins = false
  assert.ok(editor.performCut())
  const hard = render(editor.state)[0]
  assert.ok(biggestStep(hard) > 0.9, 'the plain cut jumps')
  editor.undo()

  edgeSettings.smoothJoins = true
  editor.setSelection(start, end)
  assert.ok(editor.performCut())
  const soft = render(editor.state)[0]
  assert.ok(biggestStep(soft) < SLEW + 0.02, `step ${biggestStep(soft)}`)
  assert.equal(soft.length, hard.length)
  const join = Math.round(start * SR)
  const changed = [...soft.keys()].filter(i => soft[i] !== hard[i])
  assert.ok(changed.length > 0)
  assert.ok(changed[0] >= join - 111 && changed.at(-1) <= join + 111, `${changed[0] - join} … ${changed.at(-1) - join}`)

  editor.undo()
  assert.equal(editor.state.segments.length, 1, 'one undo takes the crossfade too')
})

test('a silenced region is digital silence, and the audio fades into it', () => {
  const editor = open()
  editor.setSelection(PEAK, TROUGH)
  const [i0, i1] = [editor.state.selection.start, editor.state.selection.end].map(s => Math.round(s * SR))
  editor.performSilence()
  const x = render(editor.state)[0]
  assert.ok(x.subarray(i0, i1).every(v => v === 0))
  assert.ok(biggestStep(x) < SLEW + 0.02, `step ${biggestStep(x)}`)
})

test('paste and insert silence smooth both of their ends', () => {
  const editor = open()
  editor.setSelection(0.5, PEAK)
  editor.performCopy()
  editor.performPaste(2 + 0.25 / HZ)
  assert.ok(biggestStep(render(editor.state)[0]) < SLEW + 0.02)
  editor.performInsertSilence(1.5 + 0.25 / HZ, 0.25)
  assert.ok(biggestStep(render(editor.state)[0]) < SLEW + 0.02)
})

test('a mono clip joined to a stereo one keeps both sides', () => {
  const editor = open([sine(3 * SR), sine(3 * SR, 0.25)])
  editor.setSelection(PEAK, TROUGH)
  editor.performCut()
  const [l, r] = render(editor.state, 2)
  assert.ok(biggestStep(l) < SLEW + 0.02)
  assert.ok(l.every((v, i) => Math.abs(v - 2 * r[i]) < 1e-6))
})

test('a split changes no sample', () => {
  const editor = open()
  const before = render(editor.state)[0]
  editor.setPlayhead(1.23456789)
  editor.performSplit()
  assert.equal(editor.state.segments.length, 2)
  assert.deepEqual(render(editor.state)[0], before)
})

test('a render has no hole between pieces that meet off the sample grid', () => {
  const ones = new FakeBuffer([new Float32Array(SR).fill(1)])
  const segs = []
  let at = 0
  for (let k = 0; k < 40; k++) {
    const dur = 0.0101 + k * 0.000123
    segs.push({ id: String(k), sourceBuffer: ones, sourceBufferId: 'o', sourceStart: 0.1, sourceEnd: 0.1 + dur, outputStart: at })
    at += dur
  }
  const [x] = renderRegionToBuffer(segs, 0, at, SR, 1)
  assert.equal(x.subarray(0, Math.floor(at * SR)).indexOf(0), -1)
})

test('zero crossings: nearest, one way, and stepping off the one it is on', () => {
  const editor = open()
  const { segments } = editor.state
  const opts = { sampleRate: SR, duration: 3 }
  const isZero = s => Math.abs((s * HZ * 2) % 1 - 0) < 0.01 || Math.abs((s * HZ * 2) % 1 - 1) < 0.01
  const half = 0.5 / HZ
  const near = zeroCrossingNear(segments, 1.001, 'nearest', opts)
  assert.ok(isZero(near) && Math.abs(near - 1.001) <= half / 2 + 1 / SR)
  const right = zeroCrossingNear(segments, near, 'right', opts)
  assert.equal(right, near, 'already on one')
  const next = zeroCrossingNear(segments, near, 'right', { ...opts, step: true })
  assert.ok(Math.abs(next - near - half) < 2 / SR)
  assert.equal(zeroCrossingNear(segments, 3, 'right', opts), 3, 'the end of the file counts')

  const sel = { start: 1.001, end: 2.001 }
  const inward = selectionToZero(segments, sel, 'inward', opts)
  const outward = selectionToZero(segments, sel, 'outward', opts)
  assert.ok(inward.start >= sel.start && inward.end <= sel.end)
  assert.ok(outward.start <= sel.start && outward.end >= sel.end)
  assert.equal(selectionToZero(segments, { start: 1.001, end: 1.0011 }, 'inward', opts), null)
})

test('zero crossings: none in a steady offset, any point of silence, and an inverted side', () => {
  const opts = { sampleRate: SR, duration: 1 }
  const seg = b => [{ id: 's', sourceBuffer: b, sourceBufferId: 'b', sourceStart: 0, sourceEnd: 1, outputStart: 0 }]
  assert.equal(zeroCrossingNear(seg(new FakeBuffer([new Float32Array(SR).fill(0.2)])), 0.5, 'nearest', opts), null)
  assert.equal(zeroCrossingNear(seg(new FakeBuffer([new Float32Array(SR)])), 0.5, 'nearest', opts), 0.5)
  const flipped = seg(new FakeBuffer([sine(SR), sine(SR, -0.5)]))
  const at = zeroCrossingNear(flipped, 0.5 + 0.25 / HZ, 'nearest', opts)
  assert.ok(Math.abs(at - 0.5 - 0.25 / HZ) > 1 / SR, 'the sides cancel, but neither is silent')
})

test('snapping: marks and the playhead pull from 8 px, zero crossings take the rest', () => {
  const editor = open()
  const base = {
    settings: { snapZero: false, snapRuler: false, snapPlayhead: false },
    pixelsPerSecond: 100, rulerStep: 0.5, playhead: 1.7,
    segments: editor.state.segments, sampleRate: SR, duration: 3,
  }
  const on = (o, extra) => ({ ...base, ...extra, settings: { ...base.settings, ...o } })
  assert.equal(snapTime(1.53, base), 1.53)
  assert.equal(snapTime(1.53, on({ snapRuler: true })), 1.5)
  assert.equal(snapTime(1.6, on({ snapRuler: true })), 1.6)
  assert.equal(snapTime(1.65, on({ snapPlayhead: true })), 1.7)
  assert.equal(snapTime(2.95, on({ snapRuler: true }, { rulerStep: 0.8 })), 3)
  assert.equal(snapTime(1.53, on({ snapRuler: true }, { anchor: 1.5 })), 1.53, 'never closes the selection')
  const z = snapTime(1.601, on({ snapRuler: true, snapZero: true }))
  assert.ok(z !== 1.601 && Math.abs(z - 1.601) < 0.005)
})

const ctx = { createBuffer: (n, length, sampleRate) => new globalThis.AudioBuffer({ numberOfChannels: n, length, sampleRate }) }
async function flip(editor, render) {
  const { start, end } = editor.state.selection
  return applyToRegion({
    what: 'It', label: 'it', busy: '…', start, end, smoothEdges: true,
    render: async r => ({ buffer: render(r.segments, r.start, r.end, r.ctx, r.sampleRate, r.channels) }),
  }, { editor: { ...editor, getAudioContext: () => ctx }, peakCache: async () => ({}) })
}

for (const [name, render, at] of [
  ['reverse', renderReversed, (x, i0, i1, i) => x[i1 - 1 - (i - i0)]],
  ['invert', renderInverted, (x, i0, i1, i) => -x[i]],
]) {
  test(`${name}: every sample, with both edges smoothed and nothing outside moved`, async () => {
    const editor = open()
    const before = render_(editor)
    editor.setSelection(PEAK, 2 + 0.4 / HZ)
    const [i0, i1] = [editor.state.selection.start, editor.state.selection.end].map(s => Math.round(s * SR))
    assert.ok(await flip(editor, render))
    const after = render_(editor)
    assert.equal(after.length, before.length)
    const fade = Math.round(0.005 * SR) + 1
    for (let i = 0; i < after.length; i++) {
      if (i >= i0 && i < i0 + fade) continue
      if (i < i1 && i >= i1 - fade) continue
      const want = i >= i0 && i < i1 ? at(before, i0, i1, i) : before[i]
      assert.ok(Math.abs(after[i] - want) < 1e-6, `sample ${i - i0}`)
    }
    assert.ok(biggestStep(after) < SLEW + 0.02, `step ${biggestStep(after)}`)
    editor.undo()
    assert.deepEqual(render_(editor), before)
  })
}
function render_(editor) { return render(editor.state)[0] }

test('channel mixer: every preset, and the source is never written to', () => {
  const editor = open([new Float32Array(SR).fill(0.5), new Float32Array(SR).fill(0.25)])
  const run = (id) => {
    const out = renderChannelMix(editor.state.segments, 0, 1, MIX_PRESETS.find(p => p.id === id).shares, ctx, SR)
    return [out.buffer.data[0][9], out.buffer.data[1][9], out.peak]
  }
  assert.deepEqual(run('swap'), [0.25, 0.5, 0.5])
  assert.deepEqual(run('left'), [0.5, 0.5, 0.5])
  assert.deepEqual(run('right'), [0.25, 0.25, 0.25])
  assert.deepEqual(run('average'), [0.375, 0.375, 0.375])
  assert.deepEqual(run('invert-left'), [-0.5, 0.25, 0.5])
  assert.deepEqual(run('invert-right'), [0.5, -0.25, 0.5])
  assert.deepEqual(run('narrow'), [0.4375, 0.3125, 0.4375])
  assert.deepEqual(run('wide'), [0.5625, 0.1875, 0.5625])
  assert.equal(editor.state.segments[0].sourceBuffer.data[0][9], 0.5)
})

test('a custom mono mix takes the shares it is given', () => {
  assert.deepEqual([...toMono([Float32Array.of(0.5), Float32Array.of(0.25)], { left: 100, right: 200 })], [1])
  assert.deepEqual([...toMono([Float32Array.of(0.5)], { left: 0, right: 200 })], [0.5], 'mono stays as it is')
})
test('a custom mono mix can peak over full scale, and the peak says so', async () => {
  const { peakOf } = await import('../../src/audio/dsp/mono.js')
  const mixed = toMono([Float32Array.of(0.75, -0.5), Float32Array.of(0.5, -1)], { left: 100, right: 100 })
  assert.equal(peakOf(mixed), 1.5)
})
