/**
 * The output of a STREAMED render (docs/disk-backed-audio-stage-2.md, step
 * 6): audio written into the source store a chunk at a time, each chunk on
 * disk and out of memory before the next is rendered, so a region too long to
 * hold is never in memory whole, before or after the effect.
 *
 *   const sink = createRenderedSink({ sampleRate, channels })
 *   await sink.write(channelArrays)      // any number of frames, in order
 *   const rendered = sink.finish()       // a RENDERED SOURCE
 *
 * A RENDERED SOURCE stands where an apply's AudioBuffer stood:
 *   { renderedSource: true, id, length, sampleRate, numberOfChannels, duration, peaks }
 * It has no samples to index (`getChannelData` throws). `replaceRegion` takes
 * one and puts the stored source on the timeline; `computePeakCache` returns
 * its `peaks`, built on the way; the Effect Chain reads it by id for the next
 * slot. So an apply's commit code is the same for both.
 *
 * ⚠ UNTIL IT IS COMMITTED NOTHING REFERENCES IT, so it is PENDING here: the
 * editor never releases a pending source as unreferenced, and deletes every
 * one still pending once no file is processing (`sweepRendered`), which is
 * how a render that failed after its output was written, or was refused at
 * its commit, leaves nothing behind. `discardRendered` drops one early (the
 * chain's intermediate results).
 */
import { v4 as uuidv4 } from 'uuid'
import { beginSource, sourceChunkFrames } from './sources.js'
import { peakBuilder } from './peakBuilder.js'

/** The peak cache's resolution: what every import and apply builds. */
const PEAK_SAMPLES_PER_PX = 256

/** id → rendered source, written and not yet on a timeline */
const pending = new Map()
let host = { remove: () => {} }

/** The editor installs how a stored source is deleted. Returns the previous host. */
export function setRenderedSourceHost(next) {
  const prev = host
  host = next ?? { remove: () => {} }
  return prev
}

export function isRenderedSource(value) {
  return value?.renderedSource === true
}

/** Whether a stored source is a render's output not yet committed. */
export function isPendingRendered(id) {
  return pending.has(id)
}

/** A rendered source went onto a timeline: it is the editor's now. */
export function adoptRendered(rendered) {
  if (isRenderedSource(rendered)) pending.delete(rendered.id)
}

/** Delete a rendered source that will not be committed. Anything else is ignored. */
export function discardRendered(rendered) {
  if (!isRenderedSource(rendered) || !pending.has(rendered.id)) return
  pending.delete(rendered.id)
  host.remove(rendered.id)
}

let sweepHolds = 0

/**
 * Keep pending sources from being swept while a flow that is NOT a file's
 * processing (a share's render, a noise learn through the slots ahead, a
 * resumed server job, a session restore) still reads or commits them: an
 * apply ending on another file would otherwise delete them under it. Call
 * the returned release when done; what is still pending goes at the next sweep.
 */
export function holdRendered() {
  sweepHolds++
  let released = false
  return () => {
    if (released) return
    released = true
    sweepHolds--
  }
}

/** Delete every rendered source still pending. The editor calls it when no file is processing. */
export function sweepRendered() {
  if (sweepHolds > 0) return
  for (const rendered of [...pending.values()]) discardRendered(rendered)
}

/**
 * A source ALREADY in the store (a server result decoded by the streaming
 * import) as a rendered source, pending like any other until it is committed.
 */
export function renderedFromStored({ id, length, sampleRate, channels, peaks = null }) {
  const rendered = {
    renderedSource: true,
    id,
    length,
    sampleRate,
    numberOfChannels: channels,
    duration: length / sampleRate,
    peaks,
    getChannelData: noSamples,
    copyFromChannel: noSamples,
    copyToChannel: noSamples,
  }
  pending.set(id, rendered)
  return rendered
}

function noSamples() {
  throw new Error('A streamed render has no samples in memory: read it through its source id')
}

/**
 * @param {object} o
 * @param {number} o.sampleRate
 * @param {number} o.channels
 * @param {number} [o.expectedFrames]  sizes the peak cache up front
 * @param {(o: { length, numberOfChannels, sampleRate }) => AudioBuffer} [o.createBuffer]
 */
export function createRenderedSink({ sampleRate, channels, expectedFrames = 0, id = uuidv4(), createBuffer = o => new AudioBuffer(o) }) {
  const chunkFrames = sourceChunkFrames()
  const writer = beginSource(id, { sampleRate, channels })
  if (!writer || !chunkFrames) throw new Error('No source store to write a render into')
  const peaks = peakBuilder(channels, PEAK_SAMPLES_PER_PX, expectedFrames)
  let chunk = createBuffer({ length: chunkFrames, numberOfChannels: channels, sampleRate })
  let fill = 0
  let length = 0
  let peak = 0
  let state = 'open'

  async function flush(final) {
    if (fill === 0) return
    let out = chunk
    if (fill < chunkFrames) {
      out = createBuffer({ length: fill, numberOfChannels: channels, sampleRate })
      for (let c = 0; c < channels; c++) out.getChannelData(c).set(chunk.getChannelData(c).subarray(0, fill))
    }
    fill = 0
    if (!final) chunk = createBuffer({ length: chunkFrames, numberOfChannels: channels, sampleRate })
    await writer.append(out)
  }

  return {
    id,
    get length() { return length },
    /** The largest sample magnitude written so far. */
    get peak() { return peak },
    /** Append frames: one Float32Array per channel, all the same length. */
    async write(data) {
      if (state !== 'open') throw new Error(`The render sink is ${state}`)
      if (data.length !== channels) throw new Error(`A render of ${data.length} channels into a ${channels}-channel sink`)
      const n = data[0].length
      for (let c = 0; c < channels; c++) {
        const d = data[c]
        peaks.add(c, d)
        for (let i = 0; i < n; i++) {
          const a = d[i] < 0 ? -d[i] : d[i]
          if (a > peak) peak = a
        }
      }
      for (let at = 0; at < n;) {
        const take = Math.min(n - at, chunkFrames - fill)
        for (let c = 0; c < channels; c++) chunk.getChannelData(c).set(data[c].subarray(at, at + take), fill)
        fill += take
        at += take
        length += take
        if (fill === chunkFrames) await flush(false)
      }
    },
    /** Close the source and hand back what stands for it. */
    async finish() {
      if (state !== 'open') throw new Error(`The render sink is ${state}`)
      if (length === 0) { this.abort(); throw new Error('The render produced no audio') }
      await flush(true)
      state = 'finished'
      writer.finish()
      const rendered = {
        renderedSource: true,
        id,
        length,
        sampleRate,
        numberOfChannels: channels,
        duration: length / sampleRate,
        peak,
        peaks: { samplesPerPx: PEAK_SAMPLES_PER_PX, channels: peaks.finish() },
        getChannelData: noSamples,
        copyFromChannel: noSamples,
        copyToChannel: noSamples,
      }
      pending.set(id, rendered)
      return rendered
    },
    abort() {
      if (state !== 'open') return
      state = 'aborted'
      writer.abort()
    },
  }
}
