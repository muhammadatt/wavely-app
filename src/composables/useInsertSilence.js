import { afterAudio } from '../audio/regionAudio.js'
import { computed, ref } from 'vue'
import { useEditorState } from './useEditorState.js'

/** Seconds. The top is a typing guard, not a technical limit. */
export const SILENCE_MIN_S = 0.01
export const SILENCE_MAX_S = 600

export const SILENCE_PLACES = [
  { id: 'playhead', label: 'Playhead', toast: 'at the playhead' },
  { id: 'start', label: 'Start', toast: 'at the start' },
  { id: 'end', label: 'End', toast: 'at the end' },
]

// Kept while the app is open: adding the same pause in several places is the
// usual job, and closing the rail between them must not forget the length.
const lengthS = ref(1)
const place = ref('playhead')

/** Insert Silence: how much, where, and the edit itself. */
export function useInsertSilence() {
  const { state, hasFile, totalDuration, performInsertSilence, setPlayhead, showToast } = useEditorState()

  // The field is empty, or holds text, while a number is being typed.
  const lengthValid = computed(() => Number.isFinite(lengthS.value)
    && lengthS.value >= SILENCE_MIN_S && lengthS.value <= SILENCE_MAX_S)
  const canApply = computed(() => lengthValid.value && !state.isProcessing)

  function apply() {
    if (!hasFile.value || !lengthValid.value) return false
    const at = { playhead: state.playhead, start: 0, end: totalDuration.value }[place.value]
    const where = place.value
    const length = lengthS.value
    // Usually done at once; a promise when the audio at that point had to load.
    return afterAudio(performInsertSilence(at, length), (ok) => {
      if (!ok) return false
      if (where !== 'playhead') {
        // The new pause may be off screen; the playhead goes to it and it is shown.
        setPlayhead(at)
        window.dispatchEvent(new CustomEvent('wavely:reveal-time', { detail: { time: at } }))
      }
      showToast(`Added ${length} s of silence ${SILENCE_PLACES.find(p => p.id === where).toast}`)
      return true
    })
  }

  return { lengthS, place, hasFile, lengthValid, canApply, apply }
}
