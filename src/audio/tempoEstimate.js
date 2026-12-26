/**
 * A rough tempo from a list of hit times — a sanity check on the Beat
 * Slicer's detection, not a beat tracker.
 *
 * The idea: in a loop the hits sit on a grid, so most gaps between
 * neighbouring hits are a whole number of some shortest step. Find that step,
 * and the tempo is a power-of-two multiple of it folded into the range people
 * count in.
 *
 * ⚠ IT ANSWERS null RATHER THAN GUESS. Speech, a free-time take or a detector
 * set so high it marks noise all give gaps with no common step; printing
 * "137 BPM" there would be a number with nothing behind it. A wrong reading
 * is worse than none, because the reason to show it is to confirm the hits
 * are right.
 *
 * ⚠ THE OCTAVE IS A CONVENTION. A grid of 0.25 s steps is 240, 120 or 60 BPM
 * depending on what you call a beat; this folds into 70–180, which is why the
 * panel says "about".
 */

/** Fewer gaps than this say nothing about a grid. */
export const MIN_GAPS = 4
/** How far a gap may sit from a whole number of steps, as a share of a step. */
export const GRID_TOLERANCE = 0.12
/** The share of gaps that must sit on the grid. */
export const GRID_SHARE = 0.8
export const BPM_MIN = 70
export const BPM_MAX = 180

const median = (list) => {
  const s = [...list].sort((a, b) => a - b)
  const n = s.length
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
}

/**
 * @param {number[]} hits  times in seconds, any order
 * @returns {number|null}  beats per minute, rounded, or null when the hits
 *   do not sit on a grid
 */
export function estimateTempo(hits) {
  const times = [...(hits ?? [])].filter(Number.isFinite).sort((a, b) => a - b)
  const gaps = []
  for (let i = 1; i < times.length; i++) {
    const g = times[i] - times[i - 1]
    if (g > 0.02) gaps.push(g)
  }
  if (gaps.length < MIN_GAPS) return null

  // The step is the typical SHORT gap: the median of the gaps no longer than
  // 1.5× the shortest quartile, so a few long rests do not drag it up.
  const sorted = [...gaps].sort((a, b) => a - b)
  const low = sorted[Math.floor(sorted.length / 4)]
  const step = median(gaps.filter(g => g <= low * 1.5))
  if (!(step > 0)) return null

  let onGrid = 0
  let total = 0
  let steps = 0
  for (const g of gaps) {
    const n = Math.max(1, Math.round(g / step))
    if (Math.abs(g - n * step) <= GRID_TOLERANCE * step) {
      onGrid++
      total += g
      steps += n
    }
  }
  if (onGrid / gaps.length < GRID_SHARE || steps === 0) return null

  // Refined over every on-grid gap, which averages out the detector's jitter.
  let bpm = 60 / (total / steps)
  while (bpm > BPM_MAX) bpm /= 2
  while (bpm < BPM_MIN) bpm *= 2
  return Math.round(bpm)
}
