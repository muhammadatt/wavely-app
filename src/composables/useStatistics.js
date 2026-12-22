import { computed } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useRegionMeasurement } from './useRegionMeasurement.js'
import { useTransport } from './useTransport.js'
import { measureRegionStatistics } from '../audio/processing.js'
import { acxVerdicts, ACX_LEVELS } from '../audio/acxLevels.js'
import { NOISE_WINDOW_S } from '../audio/dsp/statistics.js'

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
  return m.noiseFloorUnclear ? 'No clear pause, so this may be the voice' : ''
}

/** The per-channel table: `[{ label, unit, cells: string[], warn? }]`. */
export function statisticsRows(m) {
  if (!m) return []
  const row = (label, unit, cell) => ({ label, unit, cells: m.channels.map(cell) })
  return [
    row('Peak', 'dBFS', c => db(c.peakDb)),
    row('True peak', 'dBTP', c => db(c.truePeakDb)),
    row('Average loudness (RMS)', 'dBFS', c => db(c.rmsDb)),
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
  const { state, hasSelection, setPlayhead } = useEditorState()
  const { stop } = useTransport()
  const { measurement, measuring, region } =
    useRegionMeasurement(measureRegionStatistics, 'Statistics')

  /** ACX measures the file, so a selection is never judged against it. */
  const verdicts = computed(() => acxVerdicts(hasSelection.value ? null : measurement.value))

  const headline = computed(() => {
    const m = measurement.value
    const v = verdicts.value
    return {
      average: {
        label: 'Average loudness', unit: 'dBFS RMS', value: db(m?.rmsDb),
        limit: `ACX: ${ACX_LEVELS.rmsMinDb} to ${ACX_LEVELS.rmsMaxDb}`, verdict: v.rms,
        title: 'The average level of everything measured, pauses included, as ACX measures it',
      },
      peak: {
        label: 'Peak', unit: 'dBFS', value: db(m?.peakDb),
        limit: `ACX: ${ACX_LEVELS.peakMaxDb} or lower`, verdict: v.peak, atS: m?.peakAtS ?? null,
        title: 'The loudest single moment',
      },
      noise: {
        label: 'Noise floor', unit: 'dBFS RMS', value: db(m?.noiseFloorDb),
        limit: `ACX: ${ACX_LEVELS.noiseMaxDb} or lower`, verdict: v.noise, atS: m?.noiseFloorAtS ?? null,
        note: noiseNote(m),
        title: 'Your background noise: the level of the quietest half second',
      },
      lufs: {
        label: 'Integrated loudness', unit: 'LUFS', value: db(m?.lufs),
        limit: 'For podcasts and streaming', verdict: null,
        title: 'Loudness as podcast and streaming platforms measure it',
      },
    }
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
    const time = region().start + atS
    setPlayhead(time)
    window.dispatchEvent(new CustomEvent('wavely:reveal-time', { detail: { time } }))
  }

  return {
    hasSelection, measurement, measuring,
    headline, rows, channels, clipped, silenceNote, goTo,
  }
}
