import { computed, reactive, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { renderMono } from '../audio/processing.js'
import { MONO_MIX_MAX_PCT, peakOf } from '../audio/dsp/mono.js'

export const MONO_OPTIONS = [
  { id: 'all', label: 'Mix both channels', desc: 'Left and right in equal parts', toast: 'Converted to mono' },
  { id: 'left', label: 'Left channel only', desc: 'When the right is empty or noisy', toast: 'Converted to mono from the left channel' },
  { id: 'right', label: 'Right channel only', desc: 'When the left is empty or noisy', toast: 'Converted to mono from the right channel' },
  { id: 'custom', label: 'Custom mix', desc: 'You set how much of each', toast: 'Converted to mono' },
]

/** How long the button rests after a conversion (see `settling`). */
const SETTLE_MS = 600

/**
 * Convert Channels: stereo to mono, or mono to stereo, whichever the file is
 * not. The whole file, whatever is selected, as one undo step.
 */
export function useChannelConvert() {
  const { state, hasFile, totalDuration, showToast, performMakeStereo } = useEditorState()
  const source = ref('all')
  const custom = reactive({ left: 50, right: 50 })
  const customValid = computed(() => Object.values(custom)
    .every(v => Number.isFinite(v) && v >= 0 && v <= MONO_MIX_MAX_PCT) && custom.left + custom.right > 0)

  const toStereo = computed(() => state.currentFile?.channels === 1)
  // The button turns into the OPPOSITE conversion the moment one lands, so the
  // second half of a double-click would convert the file straight back (or land
  // on one of the options that just appeared under the pointer).
  const settling = ref(false)
  const busy = computed(() => !!state.isProcessing || settling.value)
  const canApply = computed(() => !busy.value && (toStereo.value || source.value !== 'custom' || customValid.value))

  function settle() {
    settling.value = true
    setTimeout(() => { settling.value = false }, SETTLE_MS)
  }

  async function apply() {
    if (!hasFile.value || !canApply.value) return false
    const done = toStereo.value ? makeStereo() : await makeMono()
    if (done) settle()
    return done
  }

  function makeStereo() {
    if (!performMakeStereo()) return false
    showToast('Converted to stereo')
    return true
  }

  async function makeMono() {
    const option = MONO_OPTIONS.find(o => o.id === source.value)
    const from = option.id === 'custom' ? { ...custom } : option.id
    const out = await applyToRegion({
      what: 'The conversion to mono',
      label: 'the conversion to mono',
      busy: 'Converting to mono...',
      start: 0,
      end: totalDuration.value,
      render: async r => ({
        buffer: await renderMono(r.segments, r.start, r.end, from, r.ctx, r.sampleRate, r.channels),
        fileChannels: 1,
      }),
      failed: 'Could not convert to mono',
    })
    // The one mix that can come out louder than its sides ('all' averages).
    if (out && option.id === 'custom' && (out.buffer.peak ?? peakOf(out.buffer.getChannelData(0))) > 1) {
      showToast('Converted to mono. Peaks are now over 0 dB, so turn it down before saving.', 6000, { tone: 'warn' })
    } else if (out) showToast(option.toast)
    return !!out
  }

  return { source, custom, customValid, toStereo, hasFile, busy, canApply, apply }
}
