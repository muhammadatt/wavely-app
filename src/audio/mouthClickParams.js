/**
 * Mouth De-Click — UI params, their mapping to the kernel, and the latency.
 *
 * Lives apart from the worklet and the effect wrapper so the apply path, the
 * composable and the tests can all read it without pulling either in.
 *
 * Two controls, both live:
 *   Sensitivity  how far a high-band burst must stand over its surroundings to
 *                be taken for a click (50 = 12 dB, the prototype's threshold).
 *   Frequency    the repair's split: only the band ABOVE it is rebuilt over a
 *                click, so the vowel underneath is never touched.
 *   Length       SHORT / LONG: how far past its peak a click's repair may
 *                reach (8 / 16 ms). LONG takes the tails of wet lip smacks,
 *                at the price of reaching into the sound after them.
 *
 * The design and its measurements are in mouthClickProcessor.js.
 */

export const MOUTH_CLICK_DEFAULTS = {
  sensitivity: 50, // 0–100
  length: 'short', // 'short' | 'long' — see CLICK_LENGTHS
  frequency: 1500, // Hz — the repair split. Clicks on real narration carry energy well under 2.5 kHz (the first default), which a 2.5 kHz split left in
}

export const FREQUENCY_MIN_HZ = 1000
export const FREQUENCY_MAX_HZ = 6000

/**
 * The panel's DEPTH knob is Frequency turned round: 0 = GENTLE (the split at
 * 6 kHz, only the very top rebuilt), 100 = DEEP (1 kHz, most of the click's
 * body). Log in frequency. The stored setting stays `frequency` in Hz, so
 * presets, saved chains and the kernel never see the knob's scale.
 */
export function depthOfFrequency(hz) {
  const f = clamp(hz, FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ, MOUTH_CLICK_DEFAULTS.frequency)
  return (100 * Math.log(FREQUENCY_MAX_HZ / f)) / Math.log(FREQUENCY_MAX_HZ / FREQUENCY_MIN_HZ)
}

/** Depth 0–100 → the repair split, Hz, to the nearest 10 Hz. */
export function frequencyOfDepth(depth) {
  const d = clamp(depth, 0, 100, depthOfFrequency(MOUTH_CLICK_DEFAULTS.frequency))
  const hz = FREQUENCY_MAX_HZ * Math.pow(FREQUENCY_MIN_HZ / FREQUENCY_MAX_HZ, d / 100)
  return Math.round(hz / 10) * 10
}

/**
 * How far under the threshold a burst may score and still be drawn on the
 * scope as a NEAR MISS — about what Sensitivity's upper half adds (50 → 100 =
 * 12 → 6 dB), so a marked click is one turning Sensitivity up would catch.
 */
export const NEAR_MISS_DB = 6

/**
 * Click length → how far a span may reach past the click's peak, ms
 * (`spanForwardMs`). The span still ends sooner wherever the top band has been
 * quiet for 1.5 ms; this is only the cap.
 * ⚠ ON THE OWNER'S NARRATION A SPAN RARELY FINDS THAT QUIET inside speech, so
 * LONG mostly runs to its cap (median span 10.9 → 17.6 ms) and its gain there
 * was small (band > 5 kHz, median excess after repair 10.4 → 10.0 dB, against
 * 11.8 at click-free spots); the extra reach took the top band of what follows
 * a median 2.3 dB down, up to 15 dB on a few spans. A choice for smacky
 * recordings, not a default.
 */
export const CLICK_LENGTHS = { short: 8, long: 16 }
export const CLICK_LENGTH_IDS = Object.keys(CLICK_LENGTHS)

function clamp(v, lo, hi, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return n < lo ? lo : n > hi ? hi : n
}

/**
 * Sensitivity → detection threshold, dB of a burst's peak over its
 * neighbourhood. Two straight lines, 0 = 24 dB, 50 = 12 dB (the prototype's, the
 * one the owner auditioned on "The War of the Worlds"), 100 = 6 dB.
 */
export function thresholdDb(sensitivity) {
  const s = clamp(sensitivity, 0, 100, MOUTH_CLICK_DEFAULTS.sensitivity)
  return s <= 50 ? 24 - 0.24 * s : 12 - 0.12 * (s - 50)
}

/** Map UI param names to kernel param names. */
export function toKernelParams(params) {
  const d = MOUTH_CLICK_DEFAULTS
  const p = { ...d, ...params }
  return {
    thresholdDb: thresholdDb(p.sensitivity),
    splitHz: clamp(p.frequency, FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ, d.frequency),
    spanForwardMs: CLICK_LENGTHS[p.length] ?? CLICK_LENGTHS[d.length],
  }
}

/** Plugin latency, ms — see MOUTH_CLICK_TUNING and `mouthClickLatencySamples`. */
export const MOUTH_CLICK_LATENCY_MS = 50

/**
 * Plugin latency, samples. CONSTANT: the lookahead a click's detection and
 * repair need (the kernel's header derives it), whatever the settings.
 */
export function mouthClickLatencySamples(sampleRate) {
  return Math.round((MOUTH_CLICK_LATENCY_MS / 1000) * sampleRate)
}

/**
 * Pre-roll for apply, seconds. The detector's longest memory is its 18 ms
 * background window plus the filters' settling; half a second is many times
 * that, so an applied region starts on the state a playing preview would have.
 */
export const MOUTH_CLICK_PREROLL_S = 0.5
