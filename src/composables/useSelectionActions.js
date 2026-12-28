/**
 * The selection's quick actions — Cut, Copy, Paste, Silence, Trim — shared by
 * the desktop SelectionBar and the mobile shell's action bar, so both run the
 * same operation with the same toast. Each is a no-op without its
 * precondition, and the toast fires only once the operation has run. Silence
 * and Trim dispatch the registry's operations, as the rail and the right-click
 * menu do.
 */
import { afterAudio } from '../audio/regionAudio.js'
import { computed, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useOperationDispatch } from './useOperationDispatch.js'
import { getOperation } from '../ui/registry.js'
import { nudgeStep, nudgedSelection, playheadAfterEdgeAdjust } from '../audio/selectionDrag.js'

// The waveform's zoom, which the nudge step follows: WaveformArea announces
// every view change as `wavely:view-update`. One listener for the app.
const viewPps = ref(100)
if (typeof window !== 'undefined') {
  window.addEventListener('wavely:view-update', (e) => {
    const pps = e.detail?.pixelsPerSecond
    if (Number.isFinite(pps) && pps > 0) viewPps.value = pps
  })
}

export function useSelectionActions() {
  const {
    state, hasSelection, hasClipboard, performCut, performCopy, performPaste, showToast,
    totalDuration, setPlayhead,
  } = useEditorState()
  const { dispatch } = useOperationDispatch()

  // Cut, Paste, Silence and Trim change the timeline, which the editor refuses
  // while this file renders an apply.
  const busy = computed(() => !!state.isProcessing)

  function copy() {
    if (!hasSelection.value) return
    performCopy()
    showToast('Copied to clipboard')
  }

  function cut() {
    if (!hasSelection.value) return
    afterAudio(performCut(), ok => ok && showToast('Cut to clipboard'))
  }

  function paste() {
    if (!hasClipboard.value) return
    afterAudio(performPaste(state.playhead), ok => ok && showToast('Pasted at playhead'))
  }

  function silence() {
    dispatch(getOperation('silence'))
  }

  function trim() {
    dispatch(getOperation('trim'))
  }


  /** Seconds one nudge moves an edge: ~3 px at the current zoom, a round number. */
  const nudgeSeconds = computed(() => nudgeStep(viewPps.value))

  /** Move the selection's `edge` ('start' | 'end') one step, `direction` −1 or +1. */
  function nudge(edge, direction) {
    if (!state.selection) return
    const before = state.selection.start
    state.selection = nudgedSelection(state.selection, edge, direction * nudgeSeconds.value, totalDuration.value)
    // Each nudge is a drop: the playhead snaps to a moved start, as after a drag.
    const to = playheadAfterEdgeAdjust(state.selection, before, state.isPlaying)
    if (to !== null) setPlayhead(to)
  }

  return { busy, copy, cut, paste, silence, trim, nudge, nudgeSeconds }
}
