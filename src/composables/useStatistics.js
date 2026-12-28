import { computed, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useRegionMeasurement } from './useRegionMeasurement.js'
import { useMonoAsStereo } from './useMonoAsStereo.js'
import { useTransport } from './useTransport.js'
import { measureRegionStatistics } from '../audio/processing.js'
import { COMPARE_OPTIONS, compareStatistics } from '../audio/statisticsCompare.js'
import { statisticsText } from '../audio/statisticsText.js'
import { NOISE_WINDOW_S } from '../audio/dsp/statistics.js'
import { lufsReading } from '../audio/dsp/loudness.js'

/** What the figures are set beside; Off until the user picks one, then kept per browser. */
const COMPARE_KEY = 'wavely:statistics-compare'
function storedCompare() {
  try {
    const v = localStorage.getItem(COMPARE_KEY)
    return COMPARE_OPTIONS.some(o => o.value === v) ? v : 'off'
  } catch { return 'off' }
}

/** `-20.1`, or `—` when there is no level to give. */
const db = v => (Number.isFinite(v) ? v.toFixed(1) : '—')
/** A signed percentage of full scale, with no "-0.00". */
const percent = v => {
  const s = (v * 100).toFixed(2)
  return Number(s) === 0 ? '0.00' : s
}

/** Why there is no noise floor to print, or what to know about the one there is. */
export function noiseNote(m) {
  if (!m) return ''
  if (m.noiseFloorDb === null) {
    return m.durationS < NOISE_WINDOW_S ? 'Needs at least half a second' : 'No pause with room noise in it'
  }
  return m.noiseFloorUnclear ? 'No clear pause, so this may not be noise' : ''
}

/** The per-channel table: `[{ label, unit, cells: string[], warn? }]`. */
export function statisticsRows(m) {
  if (!m) return []
  const row = (label, unit, cell) => ({ label, unit, cells: m.channels.map(cell) })
  return [
    row('Peak', 'dBFS', c => db(c.peakDb)),
    row('True peak', 'dBTP', c => db(c.truePeakDb)),
    row('Average level (RMS)', 'dBFS', c => db(c.rmsDb)),
    row('Loudest 50 ms (RMS)', 'dBFS', c => db(c.loudestDb)),
    row('Quietest 50 ms (RMS)', 'dBFS', c => db(c.quietestDb)),
    row('DC offset', '%', c => percent(c.dcOffset)),
  ]
}

export function channelLabels(count) {
  if (count === 1) return ['Mono']
  if (count === 2) return ['Left', 'Right']
  return Array.from({ length: count }, (_, i) => `Ch ${i + 1}`)
}

/**
 * The Statistics window: what the selection, or the whole file, measures.
 * Nothing here changes the audio. Call it from the window's setup — the
 * measurement lives as long as the window does (useRegionMeasurement.js).
 */
export function useStatistics() {
  const { state, hasSelection, setPlayhead, showToast } = useEditorState()
  const { stop } = useTransport()
  const { monoAsStereo } = useMonoAsStereo()
  const { measurement, measuring, measuredRegion } =
    useRegionMeasurement(measureRegionStatistics, 'Statistics')

  /**
   * Whether the figures on screen are the whole file's. ⚠ Read from what was
   * MEASURED, not the live selection: until the next reading lands they still
   * describe the old region, and must not be judged as the new one.
   */
  const whole = computed(() =>
    measurement.value ? measuredRegion.value.whole : !hasSelection.value)

  const compareWith = ref(storedCompare())
  function setCompareWith(id) {
    compareWith.value = id
    try { localStorage.setItem(COMPARE_KEY, id) } catch { /* private mode: not kept */ }
  }

  /** Whether the file is mono, the only kind "Count mono as stereo" changes. */
  const isMono = computed(() => state.currentFile?.channels === 1)

  const headline = computed(() => {
    const read = measurement.value
    const m = read && { ...read, lufs: lufsReading(read, monoAsStereo.value) }
    const against = compareStatistics(compareWith.value, m, whole.value)
    const card = (id, fields) => ({
      ...fields, limit: against[id]?.limit ?? '', verdict: against[id]?.result ?? null,
    })
    return {
      lufs: card('lufs', {
        label: 'Loudness', unit: 'LUFS', value: db(m?.lufs),
        note: monoAsStereo.value && m?.channels.length === 1 ? 'Mono counted as stereo' : '',
        title: 'How loud it sounds overall, as podcast, music and video services measure it',
      }),
      peak: card('peak', {
        label: 'Peak', unit: 'dBFS', value: db(m?.peakDb), atS: m?.peakAtS ?? null,
        title: 'The loudest single moment',
      }),
      noise: card('noise', {
        label: 'Noise floor', unit: 'dBFS RMS', value: db(m?.noiseFloorDb),
        atS: m?.noiseFloorAtS ?? null, note: noiseNote(m),
        title: 'Your background noise: the level of the quietest half second',
      }),
      average: card('rms', {
        label: 'Average level', unit: 'dBFS RMS', value: db(m?.rmsDb),
        title: 'The average level of everything measured, pauses included',
      }),
    }
  })

  const compareNote = computed(() => {
    if (compareWith.value !== 'acx') return ''
    return !whole.value
      ? 'ACX checks the whole file. Clear the selection to compare.'
      : 'ACX also listens to every file, so levels in range don’t guarantee acceptance.'
  })

  const rows = computed(() => statisticsRows(measurement.value))
  const channels = computed(() => channelLabels(measurement.value?.channels.length ?? 1))
  const clipped = computed(() => {
    const m = measurement.value
    return m && {
      cells: m.channels.map(c => c.clipped.toLocaleString('en-US')),
      any: m.clipped > 0,
      atS: m.clipAtS,
    }
  })
  const silenceNote = computed(() => {
    const s = measurement.value?.digitalSilenceS ?? 0
    return s >= 0.05 ? `${s.toFixed(1)} s of digital silence left out of the noise floor` : ''
  })

  /** Put the playhead on a moment of the measured region, and bring it into view. */
  function goTo(atS) {
    // A figure being re-measured describes audio, or a region, that has moved.
    if (atS === null || atS === undefined || measuring.value) return
    if (state.isPlaying) stop()
    const time = measuredRegion.value.start + atS
    setPlayhead(time)
    window.dispatchEvent(new CustomEvent('wavely:reveal-time', { detail: { time } }))
  }

  /** Everything the window shows, on the clipboard as plain text. */
  async function copyText() {
    if (!measurement.value || measuring.value) return
    const text = statisticsText({
      fileName: state.currentFile.name,
      region: measuredRegion.value,
      headline: headline.value,
      compareLabel: compareWith.value === 'off'
        ? '' : COMPARE_OPTIONS.find(o => o.value === compareWith.value).label,
      compareNote: compareNote.value,
      channels: channels.value,
      rows: rows.value,
      clipped: clipped.value,
      silenceNote: silenceNote.value,
    })
    try {
      await navigator.clipboard.writeText(text)
      showToast('Statistics copied')
    } catch {
      showToast('Could not copy. Your browser blocked the clipboard.', 5000, { tone: 'warn' })
    }
  }

  return {
    whole, measurement, measuring, isMono,
    compareWith, setCompareWith, compareNote,
    headline, rows, channels, clipped, silenceNote, goTo, copyText,
  }
}
