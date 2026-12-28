/** Mix Paste: a clip added to the audio already there, and a file that grows to fit it. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { namedSource } from '../helpers/sources.js'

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

const { mixClipInto } = await import('../../src/audio/dsp/mixPaste.js')
const { renderMixPaste, renderRegionToBuffer } = await import('../../src/audio/processing.js')
const { getTimelineDuration, replaceRegionWithBuffer } = await import('../../src/audio/operations.js')

const SR = 1000
class FakeBuffer {
  constructor(channels) {
    this.data = channels
    this.numberOfChannels = channels.length
    this.length = channels[0].length
    this.sampleRate = SR
    this.duration = this.length / SR
  }
  getChannelData(ch) { return this.data[ch] }
  copyToChannel(src, ch) { this.data[ch].set(src) }
}
const ctx = { createBuffer: (n, length) => new FakeBuffer(Array.from({ length: n }, () => new Float32Array(length))) }
const flat = (n, v) => new Float32Array(n).fill(v)
const whole = (buffer, id) => [{ id, sourceBufferId: namedSource(id, buffer), sourceStart: 0, sourceEnd: buffer.duration, outputStart: 0 }]
const clipOf = (...channels) => {
  const buffer = new FakeBuffer(channels)
  return { segments: whole(buffer, 'clip'), duration: buffer.duration, channels: channels.length }
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`)

test('the clip is added at its level and the loudest sample is reported', () => {
  const base = [flat(4, 0.5), flat(4, -0.5)]
  const peak = mixClipInto(base, [flat(2, 0.5)], -6.0206)
  near(base[0][0], 0.75)
  near(base[1][1], -0.25)
  assert.equal(base[0][2], 0.5, 'past the clip the audio is untouched')
  near(peak, 0.75)
  near(mixClipInto([flat(2, 0.8)], [flat(2, 0.8)], 0), 1.6)
})

test('a mix inside the file leaves its length alone', async () => {
  const file = whole(new FakeBuffer([flat(4 * SR, 0.25)]), 'file')
  const { buffer, peak } = await renderMixPaste(file, 1, clipOf(flat(SR, 0.5)), 0, ctx, SR, 1)
  assert.equal(buffer.length, SR)
  near(peak, 0.75)
  const out = replaceRegionWithBuffer(file, 1, 2, namedSource('mix', buffer))
  assert.equal(getTimelineDuration(out), 4)
  const [data] = renderRegionToBuffer(out, 0, 4, SR, 1)
  near(data[999], 0.25)
  near(data[1000], 0.75)
  near(data[1999], 0.75)
  near(data[2000], 0.25)
})

test('a clip that runs past the end makes the file longer', async () => {
  const file = whole(new FakeBuffer([flat(2 * SR, 0.25)]), 'file')
  const clip = clipOf(flat(SR, 0.5))
  const { buffer } = await renderMixPaste(file, 1.5, clip, 0, ctx, SR, 1)
  const out = replaceRegionWithBuffer(file, 1.5, 2.5, namedSource('mix', buffer))
  assert.equal(getTimelineDuration(out), 2.5)
  const [data] = renderRegionToBuffer(out, 0, 2.5, SR, 1)
  near(data[1499], 0.25)
  near(data[1500], 0.75)
  near(data[2000], 0.5)
  near(data[2499], 0.5)
})

test('with the playhead at the very end the clip goes on the end', async () => {
  const file = whole(new FakeBuffer([flat(2 * SR, 0.25)]), 'file')
  const { buffer } = await renderMixPaste(file, 2, clipOf(flat(SR, 0.5)), -6.0206, ctx, SR, 1)
  const out = replaceRegionWithBuffer(file, 2, 3, namedSource('mix', buffer))
  assert.equal(out.length, 2)
  assert.equal(getTimelineDuration(out), 3)
  const [data] = renderRegionToBuffer(out, 0, 3, SR, 1)
  near(data[1999], 0.25)
  near(data[2000], 0.25)
  // An ordinary replace that covers nothing still changes nothing.
  assert.equal(replaceRegionWithBuffer(file, 0.5, 0.5, namedSource('x', buffer)), file)
})

test('a stereo clip in a mono file is mixed to mono, and a mono clip plays on both sides', async () => {
  const mono = whole(new FakeBuffer([flat(SR, 0)]), 'file')
  const down = await renderMixPaste(mono, 0, clipOf(flat(SR, 0.2), flat(SR, 0.6)), 0, ctx, SR, 1)
  assert.equal(down.buffer.numberOfChannels, 1)
  near(down.buffer.getChannelData(0)[10], 0.4)

  const stereo = whole(new FakeBuffer([flat(SR, 0.1), flat(SR, -0.1)]), 'file')
  const up = await renderMixPaste(stereo, 0, clipOf(flat(SR, 0.5)), 0, ctx, SR, 2)
  near(up.buffer.getChannelData(0)[10], 0.6)
  near(up.buffer.getChannelData(1)[10], 0.4)
})

test('a clip from a file at another sample rate keeps its length and pitch', async () => {
  // 1 s of a 50 Hz sine recorded at twice the file's rate.
  const clipRate = 2 * SR
  const sine = Float32Array.from({ length: clipRate }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 50 * i) / clipRate))
  const buffer2 = new FakeBuffer([sine])
  buffer2.sampleRate = clipRate
  buffer2.duration = 1
  const clip = { segments: whole(buffer2, 'clip'), duration: 1, channels: 1, sampleRate: clipRate }
  const file = whole(new FakeBuffer([flat(2 * SR, 0)]), 'file')
  const { buffer } = await renderMixPaste(file, 0, clip, 0, ctx, SR, 1)
  assert.equal(buffer.length, SR)
  const data = buffer.getChannelData(0)
  // Still 50 Hz at the file's rate, all the way to the clip's end.
  for (const i of [205, 505, 905]) {
    const want = 0.5 * Math.sin((2 * Math.PI * 50 * i) / SR)
    assert.ok(Math.abs(data[i] - want) < 0.01, `${data[i]} is not ${want} at ${i}`)
  }
})
