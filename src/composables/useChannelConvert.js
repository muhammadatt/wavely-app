import { computed, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { renderMono } from '../audio/processing.js'

export const MONO_OPTIONS = [
  { id: 'all', label: 'Mix both channels', desc: 'Left and right in equal parts', toast: 'Converted to mono' },
  { id: 'left', label: 'Left channel only', desc: 'When the right is empty or noisy', toast: 'Converted to mono from the left channel' },
  { id: 'right', label: 'Right channel only', desc: 'When the left is empty or noisy', toast: 'Converted to mono from the right channel' },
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

  const toStereo = computed(() => state.currentFile?.channels === 1)
  // The button turns into the OPPOSITE conversion the moment one lands, so the
  // second half of a double-click would convert the file straight back (or land
  // on one of the options that just appeared under the pointer).
  const settling = ref(false)
  const busy = computed(() => !!state.isProcessing || settling.value)

  function settle() {
    settling.value = true
    setTimeout(() => { settling.value = false }, SETTLE_MS)
  }

  async function apply() {
    if (!hasFile.value || busy.value) return false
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
    const out = await applyToRegion({
      what: 'The conversion to mono',
      label: 'the conversion to mono',
      busy: 'Converting to mono...',
      start: 0,
      end: totalDuration.value,
      render: async r => ({
        buffer: renderMono(r.segments, r.start, r.end, option.id, r.ctx, r.sampleRate, r.channels),
        fileChannels: 1,
      }),
      failed: 'Could not convert to mono',
    })
    if (out) showToast(option.toast)
    return !!out
  }

  return { source, toStereo, hasFile, busy, apply }
}
