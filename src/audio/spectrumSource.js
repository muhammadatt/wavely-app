import { clock } from './statisticsText.js'

/** One line saying what the SELECTION picture is of. */
export function sourceStatus({ measuring, hasSpectrum, region }) {
  if (!hasSpectrum) return measuring ? 'Measuring…' : 'Open a file to measure'
  // The length says how much went into the average, which the times alone do not.
  const length = region ? ` (${duration(region.end - region.start)})` : ''
  const what = !region || region.whole
    ? `Average of the whole file${length}`
    : `Average of ${clock(region.start)} to ${clock(region.end)}${length}`
  return measuring ? `${what} · measuring…` : what
}

/** A length in words short enough for a status line: 0.85 s, 12.4 s, 3 min 05 s, 1 h 02 min. */
export function duration(seconds) {
  const s = Math.max(0, seconds)
  // Compared after rounding, so 59.96 s reads "1 min 00 s", never "60.0 s".
  if (s < 9.995) return `${s.toFixed(2)} s`
  if (s < 59.95) return `${s.toFixed(1)} s`
  const whole = Math.round(s)
  if (whole < 3600) return `${Math.floor(whole / 60)} min ${String(whole % 60).padStart(2, '0')} s`
  return `${Math.floor(whole / 3600)} h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')} min`
}
