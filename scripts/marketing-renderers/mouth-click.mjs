import { SR, renderAligned } from './shared.mjs'
import { processMouthClickBuffer } from '../../src/audio/mouthClickProcessor.js'
import { MOUTH_CLICK_DEFAULTS, toKernelParams, mouthClickLatencySamples } from '../../src/audio/mouthClickParams.js'

/**
 * Mouth De-Click: useMouthClick's apply → applyMouthClickRegion
 * (src/audio/processing.js), the mouth-click worklet over the region with its
 * constant latency trimmed. Here its kernel's processMouthClickBuffer, the same
 * code. No measurement: nothing is solved per file. No pre-roll: a selection
 * starting at t = 0 gets none (regionPreRoll clamps to the timeline).
 *
 * Settings (pluginSettingsExtra mouthClickSettings): sensitivity, frequency, length.
 */
export default function render(channels, settings) {
  const panel = { ...MOUTH_CLICK_DEFAULTS, ...settings }
  let kernel = null
  const out = renderAligned(channels, mouthClickLatencySamples(SR), (padded) => {
    const r = processMouthClickBuffer(padded, SR, toKernelParams(panel))
    kernel = r.kernel
    return r.channelData
  })
  return {
    channels: out,
    note: `sensitivity ${panel.sensitivity}, frequency ${panel.frequency} Hz, length ${panel.length}: ${kernel.clicks} clicks repaired, ${kernel.late} late`,
  }
}
