/**
 * The Auto Leveler on a region too long to hold (regionStream.js): the
 * analysis fed the region a window at a time, and the gain curve written
 * window by window into a rendered source. Both give what the in-memory path
 * gives (test/ui/streamedAutoLevel.test.js compares them): the analysis is
 * the same code fed in pieces (dsp/autoLevel.js `createAutoLevelAnalysis`),
 * and `applyGainSegments` already takes a window of the curve.
 */
import { regionFrameCount } from './regionRender.js'
import { scanRegion, streamMap } from './regionStream.js'
import { applyGainSegments, createAutoLevelAnalysis, monoMixdown, planAutoLevel } from './dsp/autoLevel.js'

/**
 * `prepareAutoLevel` over a region read a window at a time.
 * @returns {Promise<import('./dsp/autoLevel.js').PreparedAutoLevel>}
 */
export async function streamAutoLevelPrepare(segments, start, end, sampleRate, channels, {
  frameVoiced, frameDurationS, noiseFloorDbfs, onProgress = null, windowFrames,
}) {
  const totalSamples = regionFrameCount(start, end, sampleRate)
  const plan = planAutoLevel({ totalSamples, sampleRate, frameVoiced, frameDurationS })
  if (!plan.applicable) return plan
  const analysis = createAutoLevelAnalysis(plan)
  await scanRegion(segments, start, end, sampleRate, channels, (data, from) => {
    analysis.push(monoMixdown(data))
    onProgress?.(Math.min(1, (from + data[0].length) / totalSamples))
  }, { windowFrames, why: 'auto leveler analysis' })
  return analysis.finish(noiseFloorDbfs)
}

/** `applyAutoLevelRegion` as a rendered source. */
export function streamAutoLevelApply(segments, start, end, gainSegments, analysisStartSec, sampleRate, channels, options) {
  const offsetSamples = Math.round((start - analysisStartSec) * sampleRate)
  return streamMap(segments, start, end, sampleRate, channels, {
    ...options,
    map: (data, from) => applyGainSegments(data, gainSegments, data[0].length, offsetSamples + from),
  })
}
