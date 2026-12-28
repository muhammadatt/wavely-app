/**
 * Loudness Normalize and the beat slicer's scan on a region too long to hold
 * in memory (docs/disk-backed-audio-stage-2.md, step 6): the two that take
 * more than one pass over the region. Each pass is `runStreamOp`.
 */
import { normalizeSteps } from './dsp/loudnessNormalize.js'
import { sliceSpans } from './dsp/transientDetect.js'
import { runStreamOp } from './streamSession.js'

/**
 * `renderLoudnessNormalize` with the region read once per pass: once to
 * measure it, once per pass of the solve (`normalizeSteps`, the same solve),
 * and once more to write the result when the solve took more than a gain.
 * The report is measured on the pass that is written, as it is in memory.
 *
 * @returns {Promise<{ buffer: object, report: object }>} `buffer` is a rendered source
 */
export async function streamLoudnessNormalize(segments, start, end, sampleRate, channels, target, peakMode, {
  createWorker, job = { cancelled: false }, windowFrames,
}) {
  const run = (op, params, write = false) => runStreamOp(segments, start, end, sampleRate, channels, {
    op, params, write, createWorker, job, windowFrames, why: 'loudness normalize',
  })
  const rms = target.unit === 'RMS'
  // Only the meters the target is stated in: the plan reads no others.
  const before = (await run('loudness', { lufs: !rms, rms, truePeak: !rms })).result
  const steps = normalizeSteps(before, target, peakMode)
  let step = steps.next()
  let rendered = null
  while (!step.done) {
    const { gainDb, ceilingDb, last } = step.value
    const pass = await run('normalizePass', { gainDb, ceilingDb, unit: target.unit, emit: last }, last)
    if (last) rendered = pass.rendered
    step = steps.next(pass.result)
  }
  const { render, report } = step.value
  if (!rendered) {
    // The limiter's solve does not know its last pass until it has measured
    // it, so that one is run again to be written. A silent region is copied.
    const { gainDb, ceilingDb } = render ?? { gainDb: 0, ceilingDb: null }
    rendered = (await run('normalizePass', { gainDb, ceilingDb, unit: target.unit, emit: true }, true)).rendered
  }
  return { buffer: rendered, report }
}

/** The beat slicer's scan (`findTransients` + `sliceSpans`) in two passes: the hits' frames, then their attacks. */
export async function streamTransients(segments, start, end, sampleRate, channels, settings, { createWorker, job = { cancelled: false }, windowFrames }) {
  const run = (op, params) => runStreamOp(segments, start, end, sampleRate, channels, {
    op, params, createWorker, job, windowFrames, why: 'slice scan',
  })
  const { frames, length } = (await run('onsetFrames', settings)).result
  if (!frames.length) return { transients: [], slices: sliceSpans([], length / sampleRate, settings) }
  return (await run('onsetRefine', { ...settings, frames, length })).result
}
