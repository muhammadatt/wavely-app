import { SR } from './shared.mjs'
import { processDereverbBuffer } from '../../src/audio/dereverbProcessor.js'

// ⚠ effects/dereverb.js (DEREVERB_DEFAULTS, toKernelParams) imports its worklet
// loader through a Vite `?worker&url` import, which Node cannot load. Its
// default and mapping (Mix 0–100 % → 0–1) are repeated here; keep them in step.
const DEREVERB_DEFAULTS = { mix: 100 }

/**
 * DeReverb: Apply on the whole clip. The region starts at 0, so the apply
 * path's pre-roll is empty and the filter learns the room from the clip's
 * first frame, as here; processDereverbBuffer trims the latency.
 *
 * Settings (pluginSettingsExtra): mix. The learned room is never stored.
 */
export default function render(channels, settings) {
  const p = { ...DEREVERB_DEFAULTS, ...settings }
  const mix = Math.max(0, Math.min(100, p.mix)) / 100
  const out = processDereverbBuffer(channels, SR, { mix }).channelData
  return { channels: out, note: `Mix ${p.mix} %` }
}
