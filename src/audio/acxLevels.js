/**
 * The three levels ACX checks on a submitted file — average loudness (RMS),
 * peak and noise floor — against its published limits, for the Statistics
 * window.
 *
 * ⚠ LEVELS ONLY, NOT A CERTIFICATE. ACX also checks the format and listens to
 * the recording, so nothing here may read as "accepted". The limits come from
 * the `acx` output profile, the one the mastering chain and its report use.
 *
 * Judged on the figure AS PRINTED (one decimal): a reading of −60.0 beside
 * "too loud" would look like a mistake.
 */
import { OUTPUT_PROFILES } from './presets.js'

const { loudnessRange, truePeakCeiling, noiseFloorCeiling } = OUTPUT_PROFILES.acx

export const ACX_LEVELS = {
  rmsMinDb: loudnessRange[0],
  rmsMaxDb: loudnessRange[1],
  peakMaxDb: truePeakCeiling,
  noiseMaxDb: noiseFloorCeiling,
}

const printed = v => Math.round(v * 10) / 10

/** `{ ok, text }` against [min, max]; null when there is nothing to judge. */
function judge(value, min, max, below, above) {
  if (!Number.isFinite(value)) return null
  const v = printed(value)
  if (v > max) return { ok: false, text: `${(v - max).toFixed(1)} dB ${above}` }
  if (v < min) return { ok: false, text: `${(min - v).toFixed(1)} dB ${below}` }
  return { ok: true, text: 'In range' }
}

/**
 * @param {object|null} stats `measureStatistics`' result, for a WHOLE file: ACX
 *   measures the file, so a selection's figures say nothing about it
 * @returns {{rms:object|null, peak:object|null, noise:object|null}}
 */
export function acxVerdicts(stats) {
  if (!stats) return { rms: null, peak: null, noise: null }
  const l = ACX_LEVELS
  return {
    rms: judge(stats.rmsDb, l.rmsMinDb, l.rmsMaxDb, 'too quiet', 'too loud'),
    peak: judge(stats.peakDb, -Infinity, l.peakMaxDb, '', 'too high'),
    // With no clear pause the quietest stretch may be the voice, which is no
    // evidence about the room either way.
    noise: stats.noiseFloorUnclear ? null
      : judge(stats.noiseFloorDb, -Infinity, l.noiseMaxDb, '', 'too loud'),
  }
}
