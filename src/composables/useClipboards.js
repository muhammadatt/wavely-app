import { computed } from 'vue'
import { useEditorState } from './useEditorState.js'
import { MAX_KEPT_CLIPS } from '../audio/clips.js'

const lengthLabel = s => (s < 60 ? `${s.toFixed(2)} s` : `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`)

/** The Clipboards panel: the last few cuts and copies, and what to do with each. */
export function useClipboards() {
  const {
    state, appState, hasFile, hasSelection, showToast,
    performPaste, performCopyToNew, performPasteToNew, selectClip, toggleKeepClip, removeClip,
  } = useEditorState()

  const clips = computed(() => appState.clips.map(c => ({
    clip: c,
    length: lengthLabel(c.duration),
    current: c.id === appState.clipId,
  })))
  const canPaste = computed(() => hasFile.value && !state.isProcessing)

  function paste(id) {
    selectClip(id)
    if (performPaste(state.playhead)) showToast('Pasted at playhead')
  }

  function openAsFile(id) {
    selectClip(id)
    if (performPasteToNew()) showToast('Clipboard opened as a new file')
  }

  function keep(id) {
    if (!toggleKeepClip(id)) showToast(`You can keep up to ${MAX_KEPT_CLIPS}. Stop keeping one first.`)
  }

  function copyToNew() {
    if (performCopyToNew()) showToast('Selection opened as a new file')
  }

  return { clips, canPaste, hasSelection, select: selectClip, paste, openAsFile, keep, remove: removeClip, copyToNew }
}
