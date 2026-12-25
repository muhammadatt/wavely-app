import { clock } from './statisticsText.js'

/** One line saying what the SELECTION picture is of. */
export function sourceStatus({ measuring, hasSpectrum, region }) {
  if (!hasSpectrum) return measuring ? 'Measuring…' : 'Open a file to measure'
  const what = !region || region.whole
    ? 'Average of the whole file'
    : `Average of ${clock(region.start)} to ${clock(region.end)}`
  return measuring ? `${what} · measuring…` : what
}
