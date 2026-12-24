import { computed, reactive } from 'vue'
import { useEditorState } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { renderChannelMix } from '../audio/processing.js'
import { MIX_MAX_PCT, MIX_MIN_PCT, MIX_PRESETS, MIX_UNCHANGED, sameMix } from '../audio/dsp/channelMix.js'

// Kept while the app is open: the same fix usually goes on several files.
const shares = reactive({ ...MIX_UNCHANGED })

/** Channel Mixer: rebuild each side of the selection from a share of both. */
export function useChannelMixer() {
  const { state, hasFile, hasSelection, showToast } = useEditorState()

  const isStereo = computed(() => state.currentFile?.channels === 2)
  // What stands in the way, in the order the user would fix it.
  const unmet = computed(() => {
    if (!hasFile.value) return 'Open a file first'
    if (!isStereo.value) return 'This file isn’t stereo'
    return hasSelection.value ? '' : 'Make a selection to apply'
  })
  const valid = computed(() => Object.values(shares)
    .every(v => Number.isFinite(v) && v >= MIX_MIN_PCT && v <= MIX_MAX_PCT))
  const unchanged = computed(() => sameMix(shares, MIX_UNCHANGED))
  const canApply = computed(() => valid.value && !unchanged.value && !state.isProcessing)
  const presetId = computed(() => MIX_PRESETS.find(p => sameMix(p.shares, shares))?.id ?? null)

  function pick(preset) {
    Object.assign(shares, preset.shares)
  }

  function reset() {
    Object.assign(shares, MIX_UNCHANGED)
  }

  async function apply() {
    if (unmet.value || !canApply.value) return false
    const { start, end } = state.selection
    const asked = { ...shares }
    const out = await applyToRegion({
      what: 'The channel mix',
      label: 'the channel mix',
      busy: 'Mixing channels...',
      start,
      end,
      smoothEdges: true,
      render: async r => renderChannelMix(r.segments, r.start, r.end, asked, r.ctx, r.sampleRate),
      failed: 'Could not mix the channels',
    })
    if (!out) return false
    if (out.peak > 1) showToast('Channels mixed. Peaks are now over 0 dB, so turn it down before saving.', 6000, { tone: 'warn' })
    else showToast('Channels mixed')
    return true
  }

  return { shares, presets: MIX_PRESETS, presetId, unmet, valid, unchanged, canApply, pick, reset, apply }
}
