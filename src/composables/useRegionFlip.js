import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { renderInverted, renderReversed } from '../audio/processing.js'

/** The one-click edits that turn the selection round: backwards, or upside down. */
export function useRegionFlip() {
  const { state, hasSelection, showToast } = useEditorState()

  async function flip(render, { what, label, busy, failed, toast }) {
    if (!hasSelection.value) return false
    const { start, end } = state.selection
    const out = await applyToRegion({
      what, label, busy, failed, start, end,
      smoothEdges: true,
      // The render is a promise when part of the region had to load from disk.
      render: async r => ({ buffer: await render(r.segments, r.start, r.end, r.ctx, r.sampleRate, r.channels) }),
    })
    if (out) showToast(toast)
    return !!out
  }

  const reverse = () => flip(renderReversed, {
    what: 'The reverse', label: 'the reverse', busy: 'Reversing...', failed: 'Could not reverse', toast: 'Reversed',
  })
  const invert = () => flip(renderInverted, {
    what: 'The invert', label: 'the invert', busy: 'Inverting...', failed: 'Could not invert', toast: 'Inverted',
  })

  return { reverse, invert }
}
