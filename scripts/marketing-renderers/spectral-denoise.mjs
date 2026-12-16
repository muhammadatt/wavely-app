import { SR, renderAligned } from './shared.mjs'
import { learnNoiseProfile } from '../../src/audio/dsp/spectralDenoise.js'
import { processDenoiserBuffer, DENOISER_LATENCY_SAMPLES, DENOISER_KERNEL_DEFAULTS, distanceMixFor } from '../../src/audio/denoiserProcessor.js'
import { estimateRoomDecay } from '../../src/audio/dsp/roomDecay.js'
import { voiceProfileSpans } from '../../src/audio/analysisWindow.js'

// ⚠ effects/denoiser.js (DENOISER_DEFAULTS, toKernelParams) imports its worklet
// loader through a Vite `?worker&url` import, which Node cannot load. Its
// defaults and mapping (a rename: reduction → reductionDb, threshold →
// thresholdDb) are repeated here; keep them in step.
const DENOISER_DEFAULTS = { reduction: 12, threshold: 3, smoothing: 100, noiseMode: 'learned', reverb: 0, distance: 0 }
const NOISE_PROFILE_MAX_S = 600 // processing.js
// useDenoiser.js: the room decay ECHO uses is read off this much of the file, in this many spread blocks.
const DECAY_SAMPLE_S = 20
const DECAY_SAMPLE_BLOCKS = 5

/** ECHO's room decay, measured as the panel does (useDenoiser's measureDecay); the kernel's default when too few decays. */
function roomDecayOf(mono) {
  const dur = mono.length / SR
  const parts = voiceProfileSpans(0, dur, DECAY_SAMPLE_S, DECAY_SAMPLE_BLOCKS)
    .map(sp => mono.subarray(Math.round(sp.start * SR), Math.round(sp.end * SR)))
  const sample = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { sample.set(p, at); at += p.length }
  return estimateRoomDecay(sample, SR)?.decayS ?? null
}

/**
 * Room Denoise: what the solo window does with a sample's settings and Apply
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
 * smoothing, noiseMode, reverb (ECHO on the panel), distance (REVERB on the
 * panel). The profile and ECHO's room decay are measured, never stored; the
 * decay is measured on the clip as the panel measures it on a file.
 */
export default function render(channels, settings) {
  const p = { ...DENOISER_DEFAULTS, ...settings }
  const adaptive = p.noiseMode === 'adaptive'

  const total = channels[0].length
  const mono = new Float32Array(total)
  for (const ch of channels) for (let i = 0; i < total; i++) mono[i] += ch[i]
  if (channels.length > 1) for (let i = 0; i < total; i++) mono[i] /= channels.length

  let profile = null
  let note = 'ADAPTIVE (tracking, unseeded)'
  if (!adaptive) {
    const n = Math.min(total, NOISE_PROFILE_MAX_S * SR)
    const learned = learnNoiseProfile(mono.subarray(0, n), { mode: 'auto', sampleRate: SR })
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
    reverbAmount: p.reverb,
    reverbDecayS: DENOISER_KERNEL_DEFAULTS.reverbDecayS,
    distanceMix: distanceMixFor(p.distance),
  }
  let room = ''
  if (p.reverb > 0) {
    const decayS = roomDecayOf(mono)
    if (decayS != null) kp.reverbDecayS = decayS
    room += `, Echo ${p.reverb} (decay ${decayS != null ? `${decayS.toFixed(2)} s measured` : `${kp.reverbDecayS} s default`})`
  }
  if (p.distance > 0) room += `, Reverb ${p.distance}`
  const out = renderAligned(channels, DENOISER_LATENCY_SAMPLES,
    padded => processDenoiserBuffer(padded, SR, kp).channelData)
  return { channels: out, note: `${note}; Reduction ${p.reduction} dB, Threshold +${p.threshold} dB, Smoothing ${p.smoothing}${room}` }
}
