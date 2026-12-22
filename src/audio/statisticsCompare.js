/**
 * Setting a file's statistics beside a delivery target — the Statistics
 * window's "Compare with" switch.
 *
 * ⚠ OFF IS THE DEFAULT (owner, December 2026): most people measuring a file are
 * not making an audiobook, so the window states figures and names no platform
 * until one is chosen.
 *
 * ⚠ ONLY ACX GETS A VERDICT (`ok` true / false, drawn green / amber): it is the
 * one that checks files against limits and turns them away. The others are
 * norms that players adjust to, so they get a plain distance (`ok` null) and
 * never read as a pass or a fail. Even for ACX this is levels only, never
 * "accepted": it checks the format too, and listens.
 *
 * Everything is judged on the figure AS PRINTED (one decimal): a reading of
 * -60.0 beside "too loud" would look like a mistake.
 */
import { OUTPUT_PROFILES } from './presets.js'
import { targetById } from './loudnessTargets.js'

/** The switch, in order. `id` is a loudness target's (loudnessTargets.js). */
export const COMPARE_OPTIONS = [
  { value: 'off', label: 'Off', title: 'Only show the measurements' },
  { value: 'podcast', label: 'Podcast', title: 'Compare with the usual podcast loudness' },
  { value: 'spotify', label: 'Spotify / YouTube', title: 'Compare with the level music and video services play at' },
  { value: 'broadcast', label: 'Broadcast', title: 'Compare with the European broadcast standard, EBU R128' },
  { value: 'acx', label: 'ACX', title: 'Compare with the levels ACX asks audiobooks to meet' },
]

const { loudnessRange, truePeakCeiling, noiseFloorCeiling } = OUTPUT_PROFILES.acx

export const ACX_LEVELS = {
  rmsMinDb: loudnessRange[0],
  rmsMaxDb: loudnessRange[1],
  peakMaxDb: truePeakCeiling,
  noiseMaxDb: noiseFloorCeiling,
}

/** Within this of a loudness norm, printed, is "On target" (reasoned). */
export const ON_TARGET_DB = 0.5

const printed = v => Math.round(v * 10) / 10

/** `{ ok, text }` against [min, max]; null when there is nothing to judge. */
function judge(value, min, max, below, above) {
  if (!Number.isFinite(value)) return null
  const v = printed(value)
  if (v > max) return { ok: false, text: `${(v - max).toFixed(1)} dB ${above}` }
  if (v < min) return { ok: false, text: `${(min - v).toFixed(1)} dB ${below}` }
  return { ok: true, text: 'In range' }
}

function compareAcx(stats, wholeFile) {
  const l = ACX_LEVELS
  // ACX measures the file, so a selection's figures say nothing about it.
  const s = wholeFile ? stats : null
  return {
    rms: {
      limit: `ACX: ${l.rmsMinDb} to ${l.rmsMaxDb}`,
      result: s && judge(s.rmsDb, l.rmsMinDb, l.rmsMaxDb, 'too quiet', 'too loud'),
    },
    peak: {
      limit: `ACX: ${l.peakMaxDb} or lower`,
      result: s && judge(s.peakDb, -Infinity, l.peakMaxDb, '', 'too high'),
    },
    noise: {
      limit: `ACX: ${l.noiseMaxDb} or lower`,
      // With no clear pause the quietest stretch may be the voice, which is no
      // evidence about the room either way.
      result: !s || s.noiseFloorUnclear ? null : judge(s.noiseFloorDb, -Infinity, l.noiseMaxDb, '', 'too loud'),
    },
  }
}

function compareNorm(stats, target) {
  let lufs = null
  if (Number.isFinite(stats?.lufs)) {
    const off = printed(printed(stats.lufs) - target.targetDb)
    const by = Math.abs(off).toFixed(1)
    lufs = {
      ok: null,
      text: Math.abs(off) <= ON_TARGET_DB ? 'On target' : `${by} dB ${off > 0 ? 'louder' : 'quieter'}`,
    }
  }
  let peak = null
  if (Number.isFinite(stats?.truePeakDb)) {
    const over = printed(printed(stats.truePeakDb) - target.ceilingDb)
    peak = { ok: null, text: over > 0 ? `True peak is ${over.toFixed(1)} dB over` : 'True peak is under it' }
  }
  return {
    lufs: { limit: `Target: ${target.targetDb}`, result: lufs },
    peak: { limit: `True peak: ${target.ceilingDb} or lower`, result: peak },
  }
}

/**
 * What to print under each headline figure.
 *
 * @param {string} id a COMPARE_OPTIONS value
 * @param {object|null} stats `measureStatistics`' result
 * @param {boolean} wholeFile
 * @returns {Object<string, {limit: string, result: {ok: boolean|null, text: string}|null}>}
 *   keyed lufs / rms / peak / noise; a figure the target says nothing about is absent
 */
export function compareStatistics(id, stats, wholeFile) {
  if (id === 'acx') return compareAcx(stats, wholeFile)
  const target = COMPARE_OPTIONS.some(o => o.value === id) ? targetById(id) : null
  return target ? compareNorm(stats, target) : {}
}
