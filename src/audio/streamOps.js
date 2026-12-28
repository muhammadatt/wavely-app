/**
 * The measurements and the one render that take a region a window at a time
 * on a worker, for a region too long to hold in memory
 * (docs/disk-backed-audio-stage-2.md, step 6). Each is the window-at-a-time
 * twin of an in-memory function and gives its answer (test/dsp/
 * windowedMeters.test.js).
 *
 * An op is made from `(params, sampleRate, channels)` and is
 * `{ push(channelData) → channelData | null, finish() → { result, channelData? } }`:
 * `push` takes the region's next window and may hand audio back (the render),
 * `finish` gives the result and any audio still held.
 *
 * Served by `serveStreamOps` (workers/streamOpWorker.js; tests run it
 * in-process), driven by audio/streamSession.js.
 */
import { createLoudnessMeter } from './dsp/loudness.js'
import { createStatisticsMeter } from './dsp/statistics.js'
import { createAverageSpectrum } from './dsp/averageSpectrum.js'
import { createGainLimiter } from './dsp/loudnessNormalize.js'
import { createPhraseEnvelope, findPhrasesInEnvelope, suggestLevels } from './dsp/phraseDetect.js'
import { voxExactPassOp } from './voxPressorExactStream.js'
import { tapeMakeupOp } from './phatassTapeMakeup.js'
import { createOnsetFlux, createOnsetRefiner, pickOnsetFrames, sliceSpans } from './dsp/transientDetect.js'

/** A measurement: every window in, one result out. */
const measure = (meter, wrap = r => r) => ({
  push(channelData) { meter.push(channelData); return null },
  finish: () => ({ result: wrap(meter.finish()) }),
})

export const STREAM_OPS = {
  /** `measureLoudness`. */
  loudness: (params, sampleRate, channels) => measure(createLoudnessMeter(sampleRate, channels, params)),

  /** `measureStatistics`. */
  statistics: (params, sampleRate, channels) => measure(createStatisticsMeter(sampleRate, channels)),

  /** `averageSpectrum`. */
  spectrum: (params, sampleRate, channels) => measure(createAverageSpectrum(sampleRate, channels, params.fftSize)),

  /** Auto-Cue's scan (the process worker's `findPhrases`): `{ phrases, levels }`. */
  phrases(params, sampleRate, channels) {
    const envelope = createPhraseEnvelope(sampleRate, channels)
    const stats = params.withLevels ? createStatisticsMeter(sampleRate, channels) : null
    return {
      push(channelData) {
        envelope.push(channelData)
        stats?.push(channelData)
        return null
      },
      finish() {
        const levels = stats ? suggestLevels(stats.finish()) : null
        const settings = stats && levels ? { ...params, ...levels } : params
        const { env, length } = envelope.finish()
        return { result: { phrases: findPhrasesInEnvelope(env, length, sampleRate, settings), levels } }
      },
    }
  },

  /** The slicer's first pass: the frames that are hits, and the region's length. */
  onsetFrames(params, sampleRate, channels) {
    const flux = createOnsetFlux(sampleRate, channels)
    return measure(flux, r => ({ frames: pickOnsetFrames(r.flux, r.hopS, params), length: r.length }))
  },

  /** Its second: each hit placed on its attack, and the slices (`findTransients` + `sliceSpans`). */
  onsetRefine(params, sampleRate, channels) {
    const refiner = createOnsetRefiner(sampleRate, channels, params.frames)
    return measure(refiner, transients => ({
      transients,
      slices: sliceSpans(transients, params.length / sampleRate, params),
    }))
  },

  /** One stage of VoxPressor's exact restores (voxPressorExactStream.js): `{ peakDb }`. */
  voxExactPass: voxExactPassOp,

  /** PHATaSS's TAPE makeup, read exactly (phatassTapeMakeup.js). */
  tapeMakeup: tapeMakeupOp,

  /**
   * One pass of the loudness normalizer (`normalizeSteps`): the gain, the
   * limiter when there is a ceiling, and the pass's output read on the
   * target's own meters. `emit` hands the output back, to be written.
   */
  normalizePass(params, sampleRate, channels) {
    const { gainDb, ceilingDb = null, unit, emit = false } = params
    const stage = createGainLimiter(channels, gainDb, ceilingDb, sampleRate)
    const rms = unit === 'RMS'
    const meter = createLoudnessMeter(sampleRate, channels, { lufs: !rms, rms, truePeak: !rms })
    const through = (out) => {
      meter.push(out)
      return emit ? out : null
    }
    return {
      push: channelData => through(stage.push(channelData)),
      finish() {
        const channelData = through(stage.flush())
        const m = meter.finish()
        return {
          channelData,
          result: {
            achievedDb: rms ? m.rmsDb : m.lufs,
            achievedPeakDb: rms ? m.samplePeakDb : m.truePeakDb,
          },
        }
      },
    }
  },
}

/**
 * The worker's protocol, one op per worker:
 *
 *   → { type: 'open', op, params, sampleRate, channels }   ← { type: 'ready' }
 *   → { type: 'push', channelData }  (transferred)         ← { type: 'pushed', channelData | null }
 *   → { type: 'finish' }                                   ← { type: 'done', result, channelData | null }
 *   ← { type: 'error', message }
 */
export function serveStreamOps(scope, ops = STREAM_OPS) {
  let op = null
  const buffers = channelData => (channelData ?? []).map(d => d.buffer)
  scope.onmessage = (e) => {
    const msg = e.data
    try {
      if (msg.type === 'open') {
        const make = ops[msg.op]
        if (!make) throw new Error(`Unknown stream op: ${msg.op}`)
        op = make(msg.params ?? {}, msg.sampleRate, msg.channels)
        scope.postMessage({ type: 'ready' })
      } else if (msg.type === 'push') {
        if (!op) throw new Error('The stream worker was sent audio before an op')
        const channelData = op.push(msg.channelData) ?? null
        scope.postMessage({ type: 'pushed', channelData }, buffers(channelData))
      } else if (msg.type === 'finish') {
        if (!op) throw new Error('The stream worker was asked to finish before an op')
        const { result, channelData = null } = op.finish()
        scope.postMessage({ type: 'done', result, channelData }, buffers(channelData))
      }
    } catch (err) {
      scope.postMessage({ type: 'error', message: String(err?.message ?? err) })
    }
  }
}
