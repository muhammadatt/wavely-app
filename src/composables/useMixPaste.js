import { computed, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { renderMixPaste } from '../audio/processing.js'
import { clock } from '../audio/statisticsText.js'
import { MIX_LEVEL_MAX_DB, MIX_LEVEL_MIN_DB } from '../audio/dsp/mixPaste.js'

// Kept while the app is open: the same bed usually goes under several places.
const levelDb = ref(0)

const seconds = s => (s < 60 ? `${s.toFixed(2)} s` : `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`)

/**
 * Mix Paste: the current clipboard added to the audio from the playhead on,
 * where Paste pushes that audio later. A clip that runs past the end of the
 * file makes the file longer.
 */
export function useMixPaste() {
  const { state, hasFile, hasClipboard, clipLoading, currentClip, totalDuration, showToast } = useEditorState()

  const unmet = computed(() => {
    if (!hasFile.value) return 'Open a file first'
    if (clipLoading.value) return 'Loading the clipboard…'
    return hasClipboard.value ? '' : 'Copy or cut something first'
  })
  const levelValid = computed(() => Number.isFinite(levelDb.value)
    && levelDb.value >= MIX_LEVEL_MIN_DB && levelDb.value <= MIX_LEVEL_MAX_DB)
  const canApply = computed(() => levelValid.value && !state.isProcessing)

  /** What Apply would do, for the panel: the clip, and how far it runs past the end. */
  const plan = computed(() => {
    const clip = currentClip.value
    if (!hasFile.value || !clip?.segments.length) return null
    const start = Math.min(Math.max(0, state.playhead), totalDuration.value)
    const added = Math.max(0, start + clip.duration - totalDuration.value)
    return {
      clip,
      length: seconds(clip.duration),
      // Where it lands: the playhead is easy to lose track of.
      from: clock(start),
      to: clock(start + clip.duration),
      // Under a sample is rounding, not a longer file.
      added: added > 1e-4 ? seconds(added) : '',
    }
  })

  async function apply() {
    if (unmet.value || !canApply.value || !plan.value) return false
    const { clip } = plan.value
    const level = levelDb.value
    const rate = state.currentFile.sampleRate
    // On the sample grid, as Paste is, or the mix cannot line up with what is there.
    const start = Math.round(Math.min(Math.max(0, state.playhead), totalDuration.value) * rate) / rate
    const out = await applyToRegion({
      what: 'The mix paste',
      label: 'the mix paste',
      busy: 'Mixing in the clipboard...',
      start,
      end: start + clip.duration,
      // The clip starts and stops mid-wave; its two ends are crossfaded in.
      smoothEdges: true,
      render: async r => renderMixPaste(r.segments, r.start, clip, level, r.ctx, r.sampleRate, r.channels),
      failed: 'Could not mix in the clipboard',
    })
    if (!out) return false
    if (out.peak > 1) showToast('Mixed in. Peaks are now over 0 dB, so turn it down before saving.', 6000, { tone: 'warn' })
    else showToast('Mixed in at the playhead')
    return true
  }

  return { levelDb, unmet, levelValid, canApply, plan, apply }
}
