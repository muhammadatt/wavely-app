<script setup>
import { useMonoAsStereo } from '../../../composables/useMonoAsStereo.js'
import ModulaChip from '../../modula/ModulaChip.vue'

/** The "Count mono as stereo" switch of Loudness Normalize and Statistics: one setting, drawn in both. */
defineProps({
  color: { type: String, default: 'var(--m-accent)' },
  disabled: { type: Boolean, default: false },
})

const { monoAsStereo, setMonoAsStereo } = useMonoAsStereo()
</script>

<template>
  <ModulaChip
    lamp
    :model-value="monoAsStereo"
    label="COUNT MONO AS STEREO"
    :color="color"
    :disabled="disabled"
    data-help="mono"
    :title="disabled
      ? 'Only changes LUFS. ACX uses RMS, which reads the same either way'
      : 'Reads a mono file as it plays from two speakers, 3 dB louder than one channel alone'"
    @update:model-value="setMonoAsStereo"
  />
</template>
