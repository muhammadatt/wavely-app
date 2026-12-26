import { computed } from 'vue'
import { useEditorState } from './useEditorState.js'
import { MAX_KEPT_CLIPS } from '../audio/clips.js'

const lengthLabel = s => (s < 60 ? `${s.toFixed(2)} s` : `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`)

/** The Clipboards panel: the last few cuts and copies, and what to do with each. */
export function useClipboards() {
  const {
    state, appState, hasFile, hasSelection, showToast,
    performPaste, performCopyToNew, performPasteToNew, selectClip, toggleKeepClip, removeClip, clipLoading,
  } = useEditorState()

  const clips = computed(() => appState.clips.map(c => ({
    clip: c,
    length: lengthLabel(c.duration),
    current: c.id === appState.clipId,
    // Its audio is on its way back from disk; Paste waits for it.
    loading: c.id === appState.clipId && clipLoading.value,
  })))
  const canPaste = computed(() => hasFile.value && !state.isProcessing)

  // Another clipboard's audio may be on disk: choosing it loads it, and the
  // paste follows unless the user chose a different one meanwhile.
  async function paste(id) {
    // The file Paste was pressed on: after a switch while the clipboard
    // loaded, `state` is another file, and the paste would land in it.
    const docId = appState.activeDocumentId
    if (!(await selectClip(id)) || appState.clipId !== id) return
    if (appState.activeDocumentId !== docId) return
    if (performPaste(state.playhead)) showToast('Pasted at playhead')
  }

  async function openAsFile(id) {
    if (!(await selectClip(id)) || appState.clipId !== id) return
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
