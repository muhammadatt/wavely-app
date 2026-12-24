/**
 * The Statistics window's figures as plain text, for an email, a ticket or a
 * notes file. One "label: value" per line and no columns, because the text is
 * pasted into proportional fonts as often as into fixed ones.
 *
 * It takes what the window shows (useStatistics.js) rather than the raw
 * measurement, so the two can never print different figures.
 */

/** `0:12.345`, or `1:02:03.456` from an hour up. */
export function clock(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3600000)
  const m = Math.floor(ms / 60000) % 60
  const s = `${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

const HEADLINE_ORDER = ['lufs', 'peak', 'noise', 'average']

/**
 * @param {object} p
 * @param {string} p.fileName
 * @param {{start: number, end: number, whole: boolean}} p.region what was measured, seconds
 * @param {object} p.headline the four cards, keyed lufs / peak / noise / average
 * @param {string} p.compareLabel the chosen target's name, or '' for Off
 * @param {string} p.compareNote
 * @param {string[]} p.channels
 * @param {Array<{label: string, unit: string, cells: string[]}>} p.rows
 * @param {{cells: string[]}} p.clipped
 * @param {string} p.silenceNote
 */
export function statisticsText({
  fileName, region, headline, compareLabel, compareNote, channels, rows, clipped, silenceNote,
}) {
  const reading = (value, unit) => (value === '—' ? 'none' : `${value} ${unit}`)

  const figures = HEADLINE_ORDER.map((id) => {
    const c = headline[id]
    const at = Number.isFinite(c.atS) ? ` at ${clock(region.start + c.atS)}` : ''
    const note = c.note ? ` (${c.note})` : ''
    return `${c.label}: ${reading(c.value, c.unit)}${at}${note}`
  })

  const compared = HEADLINE_ORDER.filter(id => headline[id].limit).map((id) => {
    const c = headline[id]
    // The card's "Target: -16" after this line's own label would be two colons.
    const limit = c.limit.replace(': ', ' ').replace(/^T/, 't')
    return `${c.label}: ${limit}${c.verdict ? ` (${c.verdict.text})` : ''}`
  })

  const perChannel = (label, cells, unit) => {
    const values = cells.length === 1 ? cells[0] : cells.map((v, i) => `${channels[i]} ${v}`).join(', ')
    return `${label}: ${values}${unit ? ` ${unit}` : ''}`
  }

  const blocks = [
    [
      fileName,
      region.whole
        ? `Whole file, ${clock(region.end - region.start)}`
        : `Selection, ${clock(region.start)} to ${clock(region.end)}`,
    ],
    figures,
    compareLabel && [`Compared with ${compareLabel}`, ...compared, compareNote],
    [
      channels.length === 1 ? 'Mono' : 'Per channel',
      ...rows.map(r => perChannel(r.label, r.cells, r.unit)),
      perChannel('Possibly clipped samples', clipped.cells, ''),
    ],
    [silenceNote],
  ]
  return blocks
    .map(b => (b || []).filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n')
}
