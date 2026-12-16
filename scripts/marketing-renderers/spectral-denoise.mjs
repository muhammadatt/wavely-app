import { SR, renderAligned } from './shared.mjs'
import { learnNoiseProfile } from '../../src/audio/dsp/spectralDenoise.js'
import { processDenoiserBuffer, DENOISER_LATENCY_SAMPLES } from '../../src/audio/denoiserProcessor.js'

// ⚠ effects/denoiser.js (DENOISER_DEFAULTS, toKernelParams) imports its worklet
// loader through a Vite `?worker&url` import, which Node cannot load. Its
// defaults and mapping (a rename: reduction → reductionDb, threshold →
// thresholdDb) are repeated here; keep them in step.
const DENOISER_DEFAULTS = { reduction: 12, threshold: 3, smoothing: 100, noiseMode: 'learned' }
const NOISE_PROFILE_MAX_S = 600 // processing.js

/**
 * Spectral Denoise: what the solo window does with a sample's settings and Apply
 * on the whole clip.
 *   LEARNED — turning it on learns the noise ('auto': the quietest tenth of the
 *     frames, on the channel mean; learnNoiseProfileRegion over the whole file,
 *     ≤ 10 min — these clips are far shorter, so one span), then
 *     applyDenoiserRegion renders with that frozen profile.
 *   ADAPTIVE — turning it on learns nothing, so the kernel tracks the noise
 *     from the first frame, unseeded, as the window does.
 * The region starts at 0, so the apply path's pre-roll is empty, as here; the
 * STFT's latency is trimmed (renderAligned).
 *
 * Settings (pluginSettingsExtra denoiserSettings): reduction, threshold,
 * smoothing, noiseMode. The profile is measured, never stored.
 */
export default function render(channels, settings) {
  const p = { ...DENOISER_DEFAULTS, ...settings }
  const adaptive = p.noiseMode === 'adaptive'

  let profile = null
  let note = 'ADAPTIVE (tracking, unseeded)'
  if (!adaptive) {
    const n = Math.min(channels[0].length, NOISE_PROFILE_MAX_S * SR)
    const mono = new Float32Array(n)
    for (const ch of channels) for (let i = 0; i < n; i++) mono[i] += ch[i]
    if (channels.length > 1) for (let i = 0; i < n; i++) mono[i] /= channels.length
    const learned = learnNoiseProfile(mono, { mode: 'auto', sampleRate: SR })
    if (!learned.ok) throw new Error(`could not learn the noise (${learned.reason})`)
    profile = learned.profile
    note = `LEARNED (auto): noise ${learned.noiseDb.toFixed(1)} dBFS, ${learned.gapDb.toFixed(1)} dB under the speech`
  }

  const kp = {
    profile,
    noiseMode: adaptive ? 'adaptive' : 'learned',
    reductionDb: p.reduction,
    thresholdDb: p.threshold,
    smoothing: p.smoothing,
    transientLocal: 1, // CLICKS ships on
  }
  const out = renderAligned(channels, DENOISER_LATENCY_SAMPLES,
    padded => processDenoiserBuffer(padded, SR, kp).channelData)
  return { channels: out, note: `${note}; Reduction ${p.reduction} dB, Threshold +${p.threshold} dB, Smoothing ${p.smoothing}` }
}
