/**
 * Spectral Denoise — how far the kernel takes steady noise down, for the
 * panel's NOISE FLOOR "before → after" readout.
 *
 * ⚠ It is NOT the Reduction knob. Reduction is a floor on the gain; the
 * MMSE-LSA rule, Threshold and Smoothing decide how near the noise gets to it
 * (Reduction 40 measures ~34 dB at Threshold 0, ~36 at +3 / +6; Reduction 60
 * at Threshold 0 ~50). The readout
 * once printed noise − Reduction and promised up to 20 dB that never came.
 *
 * So it RUNS THE KERNEL: one second of deterministic white noise against its
 * own learned profile, the same settings, and reads the drop after the
 * decision-directed recursion has settled. The per-bin rule is scale-free and
 * its smoothing works on ratios, so the drop holds for any steady noise whose
 * profile fits — a learned profile, or what ADAPTIVE tracks. ~25 ms; memoised.
 */

import { processDenoiserBuffer } from './denoiserProcessor.js'
import { learnNoiseProfile } from './dsp/spectralDenoise.js'

const SR = 44100
const N = Math.round(SR * 1.2)
const SETTLED = Math.round(SR * 0.6) // past the latency and the recursion's start

let probe = null
function getProbe() {
  if (probe) return probe
  let s = 0x2545f491
  const x = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    x[i] = ((s / 4294967296) * 2 - 1) * 0.01
  }
  probe = { x, profile: learnNoiseProfile(x).profile }
  return probe
}

function powerOf(a, from, to) {
  let acc = 0
  for (let i = from; i < to; i++) acc += a[i] * a[i]
  return acc / (to - from)
}

const cache = new Map()
// With ECHO off the room's settings render nothing, so they stay out of the
// key: a room decay landing at ECHO 0 is not a new setting to measure.
const key = (p) => {
  const base = `${+p.reductionDb.toFixed(2)}|${+p.thresholdDb.toFixed(2)}|${+p.smoothing.toFixed(1)}`
  const amount = +(p.reverbAmount ?? 0)
  if (!(amount > 0)) return base
  return `${base}|${+amount.toFixed(1)}|${+(p.reverbDecayS ?? 0).toFixed(3)}|${p.reverbWeightMin ?? ''}|${p.reverbWeightHiDb ?? ''}|${p.reverbLateS ?? ''}`
}

/** The cached drop (dB, ≥ 0) for these settings, or undefined if not yet measured. */
export function cachedNoiseDropDb(p) {
  return cache.get(key(p))
}

/**
 * dB the kernel takes off steady noise at { reductionDb, thresholdDb, smoothing, reverbAmount?, reverbDecayS? }.
 */
export function noiseDropDb(p) {
  const k = key(p)
  const hit = cache.get(k)
  if (hit !== undefined) return hit
  const { x, profile } = getProbe()
  const { channelData, latencySamples } = processDenoiserBuffer([x], SR, {
    profile, reductionDb: p.reductionDb, thresholdDb: p.thresholdDb, smoothing: p.smoothing,
    // REVERB's tail estimate rides on steady noise too (its own past, decayed),
    // so it moves what the noise drops by.
    reverbAmount: p.reverbAmount ?? 0, reverbDecayS: p.reverbDecayS ?? undefined,
    reverbWeightMin: p.reverbWeightMin, reverbWeightHiDb: p.reverbWeightHiDb, reverbLateS: p.reverbLateS,
  })
  const y = channelData[0]
  const before = powerOf(x, SETTLED - latencySamples, N - latencySamples)
  const after = powerOf(y, SETTLED, N)
  const drop = Math.max(0, 10 * Math.log10(before / Math.max(after, 1e-30)))
  if (cache.size > 256) cache.clear()
  cache.set(k, drop)
  return drop
}
