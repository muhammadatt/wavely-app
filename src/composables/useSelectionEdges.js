import { computed } from 'vue'
import { useEditorState } from './useEditorState.js'
import { edgeSettings } from './edgeSettings.js'
import { selectionToZero, zeroCrossingNear } from '../audio/zeroCross.js'
import { playheadAfterEdgeAdjust } from '../audio/selectionDrag.js'

export const SNAP_OPTIONS = [
  { id: 'snapZero', label: 'Zero crossings', desc: 'The nearest quiet point in the wave' },
  { id: 'snapRuler', label: 'Ruler marks', desc: 'The times above the waveform' },
  { id: 'snapPlayhead', label: 'Playhead', desc: 'While playback is stopped' },
  { id: 'snapToMarkers', label: 'Markers and ranges', desc: 'So a range is easy to select whole' },
]

/** What a dragged MARKER snaps to — its own list, since its magnets differ. */
export const MARKER_SNAP_OPTIONS = [
  { id: 'snapMarkersZero', label: 'Zero crossings', desc: 'A range edge becomes a file’s first sample' },
]

/** Selection Edges: move them to zero crossings, and how edges and joins behave. */
export function useSelectionEdges() {
  const { state, hasSelection, totalDuration, setSelection, setPlayhead, showToast } = useEditorState()
  const opts = () => ({ sampleRate: state.currentFile.sampleRate, duration: totalDuration.value })
  // An edge can sit off screen; the readout is the only sign that it moved.
  const times = computed(() => (state.selection
    ? { start: `${state.selection.start.toFixed(4)} s`, end: `${state.selection.end.toFixed(4)} s` }
    : null))

  function move(next) {
    if (!next) {
      showToast('No zero crossing close enough')
      return
    }
    const before = state.selection.start
    setSelection(next.start, next.end)
    const to = playheadAfterEdgeAdjust(state.selection, before, state.isPlaying)
    if (to !== null) setPlayhead(to)
  }

  /** Both edges, 'inward' or 'outward'. */
  function moveBoth(way) {
    if (hasSelection.value) move(selectionToZero(state.segments, state.selection, way, opts()))
  }

  /** One edge to the next crossing, 'left' or 'right'. */
  function stepEdge(edge, direction) {
    if (!hasSelection.value) return
    const to = zeroCrossingNear(state.segments, state.selection[edge], direction, { ...opts(), step: true })
    const next = { ...state.selection, [edge]: to }
    move(to !== null && next.end > next.start ? next : null)
  }

  return { settings: edgeSettings, hasSelection, times, moveBoth, stepEdge }
}
