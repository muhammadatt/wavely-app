import { computed } from 'vue'
import { useEditorState } from './useEditorState.js'
import { edgeSettings } from './edgeSettings.js'
import { selectionToZero, zeroCrossingNear, ZERO_SEARCH_S } from '../audio/zeroCross.js'
import { whenRegionAudio, whenSpansAudio } from '../audio/regionAudio.js'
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

/** How far round an edge a zero-crossing search reads, with a few samples to spare, seconds. */
const REACH_S = ZERO_SEARCH_S + 0.001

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
    if (!hasSelection.value) return
    const { start, end } = state.selection
    // The selection's edges are kept in memory, so this runs at once nearly always.
    whenSpansAudio(state.segments, [start, end].map(t => [t - REACH_S, t + REACH_S]),
      () => selectionToZero(state.segments, { start, end }, way, opts()), move,
      { current: () => state.selection?.start === start && state.selection?.end === end })
  }

  /** One edge to the next crossing, 'left' or 'right'. */
  function stepEdge(edge, direction) {
    if (!hasSelection.value) return
    const selection = { ...state.selection }
    const at = selection[edge]
    whenRegionAudio(state.segments, at - REACH_S, at + REACH_S,
      () => zeroCrossingNear(state.segments, at, direction, { ...opts(), step: true }),
      (to) => {
        const next = { ...selection, [edge]: to }
        move(to !== null && next.end > next.start ? next : null)
      },
      { current: () => state.selection?.[edge] === at })
  }

  return { settings: edgeSettings, hasSelection, times, moveBoth, stepEdge }
}
