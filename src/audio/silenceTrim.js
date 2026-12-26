/**
 * Remove Silences' rule: a threshold and the longest silence to keep.
 *
 * ⚠ IT REPLACED THE PHRASE DETECTOR'S FOUR FIELDS ON THIS TOOL (owner,
 * December 2026). "Silence is below −48 dB for 140 ms / Audio is above −34 dB
 * for 25 ms" is a detector's calibration, and it deleted every pause whole —
 * which is not what tightening a read wants. The question a user can answer
 * is "how long may a pause be?", so that is the control: anything quieter than
 * the threshold for longer than the maximum is SHORTENED TO the maximum, by
 * cutting its MIDDLE. A 7 s silence at a 3 s maximum loses its centre 4 s and
 * keeps 1.5 s on each side — so the room tone that leads out of one phrase
 * and into the next is the tone that was there, and no word is cut close.
 *
 * Pure, so it is tested without a worker or a document.
 */

export const SILENCE_TRIM_DEFAULTS = { thresholdDb: -48, maxSilenceS: 0.5 }

export const SILENCE_TRIM_LIMITS = {
  thresholdDb: { min: -90, max: 0 },
  maxSilenceS: { min: 0, max: 30 },
}

/** Shortest quiet run worth calling a silence, ms — the detector needs one. */
export const MIN_DETECT_MS = 50
/** The phrase detector's own ceiling on `silenceMs`. */
const MAX_DETECT_MS = 5000
/** A cut shorter than this is not worth an edit, s. */
export const MIN_CUT_S = 0.01

const clamp = (v, { min, max }) => Math.min(max, Math.max(min, v))

export function normalizeSilenceTrim(settings = {}) {
  const out = { ...SILENCE_TRIM_DEFAULTS }
  for (const key of Object.keys(SILENCE_TRIM_DEFAULTS)) {
    const v = Number(settings[key])
    if (Number.isFinite(v)) out[key] = clamp(v, SILENCE_TRIM_LIMITS[key])
  }
  return out
}

/**
 * The phrase detector's settings for this rule. One threshold serves as both
 * its levels: below it is silence, above it is audio. A quiet run must last
 * the maximum to matter at all, so that is the detector's minimum (within
 * what it accepts; longer maximums are filtered in `centerCuts`).
 */
export function detectorSettingsFor(settings) {
  const s = normalizeSilenceTrim(settings)
  return {
    silenceDb: s.thresholdDb,
    validDb: s.thresholdDb,
    silenceMs: Math.round(clamp(s.maxSilenceS * 1000, { min: MIN_DETECT_MS, max: MAX_DETECT_MS })),
    // ⚠ 0, NOT THE PHRASE SCAN'S 25. With a qualifier, a sound shorter than
    // it never ends a silence — a 10 ms hit in a long pause stayed inside
    // the cut and was deleted, though it was above Threshold. Here anything
    // over the threshold (one detector block) is audio and is kept.
    validMs: 0,
  }
}

/**
 * The middle of every silence longer than `maxSilenceS`: what a delete takes.
 * Each cut leaves `maxSilenceS / 2` of the silence on either side.
 */
export function centerCuts(gaps, maxSilenceS) {
  const keep = Math.max(0, Number(maxSilenceS) || 0)
  const cuts = []
  for (const g of gaps) {
    const start = g.start + keep / 2
    const end = g.end - keep / 2
    if (end - start >= MIN_CUT_S) cuts.push({ start, end })
  }
  return cuts
}
