<script setup>
/**
 * Dereverb — online WPE, live (useDereverb.js). One control: MIX. IN / OUT
 * meters either side, DELTA to hear what is removed. The filter learns the room
 * as the audio plays, so there is nothing to set up first.
 */
import { useDereverb, DEREVERB_DEFAULTS } from '../../composables/useDereverb.js'
import ModulaKnob from '../modula/ModulaKnob.vue'
import LevelMeter from '../meters/LevelMeter.vue'
import FloatingWindow from './FloatingWindow.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'

defineProps({ z: { type: Number, default: 500 } })

const {
  mix, engaged, delta, inputLevels, outputLevels,
  toggleEngaged, toggleDelta, setMix, apply, teardown, closeModal,
} = useDereverb()

const { isPlaying, togglePlayback, close, applyAndClose } = usePluginWindow({
  engaged,
  toggle: toggleEngaged,
  apply,
  teardown,
  closeModal,
})

const ACCENT = '#e8a33d'
const METER_H = 180
</script>

<template>
  <FloatingWindow
    window-id="dereverb"
    :z="z"
    :width="460"
    :accent="ACCENT"
    design="modula"
    brand-lead="DE"
    brand-tail="REVERB"
    :engaged="engaged"
    show-delta
    :delta="delta"
    :delta-disabled="!engaged"
    delta-title="Hear only the room being removed"
    show-preview
    previewable
    :previewing="isPlaying"
    show-apply
    apply-feature="dereverb"
    :apply-disabled="!engaged"
    apply-disabled-hint="Turn Dereverb on to apply it"
    @toggle-engaged="toggleEngaged"
    @toggle-delta="toggleDelta"
    @toggle-preview="togglePlayback"
    @apply="applyAndClose"
    @close="close"
  >
    <div class="dr-grid">
      <div class="dr-meter" data-help="in-meter">
        <LevelMeter variant="modula" scale-side="left" :levels="inputLevels" label="IN" :height="METER_H" />
      </div>

      <div class="dr-panel">
        <ModulaKnob
          data-help="mix"
          variant="led" :size="140" show-value editable
          :model-value="mix" :min="0" :max="100" :step="1"
          :default-value="DEREVERB_DEFAULTS.mix"
          label="Mix" :color="ACCENT" :format-value="v => `${Math.round(v)}%`"
          :disabled="!engaged"
          title="How much of the dereverberated audio to keep. Double-click to reset; click the value to type one"
          @update:model-value="setMix"
        />
        <p class="dr-about">
          Learns the room as it plays, then takes its echo out of the voice.
          Give it a couple of seconds of speech to settle.
        </p>
      </div>

      <div class="dr-meter" data-help="out-meter">
        <LevelMeter variant="modula" scale-side="right" :levels="outputLevels" label="OUT" :height="METER_H" />
      </div>
    </div>
  </FloatingWindow>
</template>

<style scoped>
.dr-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 10px;
  align-items: start;
}
.dr-meter {
  display: flex;
  justify-content: center;
  padding: 12px 4px;
}
.dr-panel {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 18px 14px 16px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.dr-about {
  margin: 0 6px;
  text-align: center;
  font: 500 10px/1.5 var(--m-font-ui);
  color: var(--m-ink-4);
}
</style>
