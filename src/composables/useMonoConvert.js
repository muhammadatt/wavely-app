import { computed, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { renderMono } from '../audio/processing.js'

export const MONO_OPTIONS = [
  { id: 'all', label: 'Mix both channels', desc: 'Left and right in equal parts', toast: 'Converted to mono' },
  { id: 'left', label: 'Left channel only', desc: 'When the right is empty or noisy', toast: 'Converted to mono from the left channel' },
  { id: 'right', label: 'Right channel only', desc: 'When the left is empty or noisy', toast: 'Converted to mono from the right channel' },
]

/** Convert to Mono: the whole file, whatever is selected, as one undo step. */
export function useMonoConvert() {
  const { state, hasFile, totalDuration, showToast } = useEditorState()
  const source = ref('all')

  const isMono = computed(() => state.currentFile?.channels === 1)
  const canConvert = computed(() => hasFile.value && !isMono.value)
  /** Why it cannot run, for the panel's notice. */
  const blocked = computed(() => (hasFile.value ? 'This file is already mono' : 'Open a file first'))
  const busy = computed(() => !!state.isProcessing)

  async function apply() {
    if (!canConvert.value) return false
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

  return { source, canConvert, blocked, busy, apply }
}
