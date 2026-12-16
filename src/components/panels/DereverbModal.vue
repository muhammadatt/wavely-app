<script setup>
/**
 * Dereverb — online WPE, live (useDereverb.js). One control: MIX. IN / OUT
 * meters either side, DELTA to hear what is removed. The filter learns the room
 * as the audio plays, so there is nothing to set up first.
 */
import { ref } from 'vue'
import { useDereverb, DEREVERB_DEFAULTS } from '../../composables/useDereverb.js'
import ModulaKnob from '../modula/ModulaKnob.vue'
import LevelMeter from '../meters/LevelMeter.vue'
import FloatingWindow from './FloatingWindow.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'
import { isDereverbBenchVisible } from '../../audio/effects/dereverbBench.js'

defineProps({ z: { type: Number, default: 500 } })

const {
  mix, delay, memory, engaged, delta, inputLevels, outputLevels,
  toggleEngaged, toggleDelta, setMix, setDelay, setMemory, apply, teardown, closeModal,
} = useDereverb()

const { isPlaying, togglePlayback, close, applyAndClose } = usePluginWindow({
  engaged,
  toggle: toggleEngaged,
  apply,
  teardown,
  closeModal,
})

/** The dev-only tuning bench under the faceplate (dereverbBench.js). */
const showBench = isDereverbBenchVisible()
const benchOpen = ref(false)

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
    apply-disabled-hint="Turn DeReverb on to apply it"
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

    <div v-if="showBench" class="dr-bench-wrap" data-bench>
      <button
        type="button" class="dr-bench-toggle" :aria-expanded="benchOpen"
        @click="benchOpen = !benchOpen"
      >BENCH {{ benchOpen ? '▴' : '▾' }}</button>
      <template v-if="benchOpen">
        <div class="dr-bench-row" title="Prediction delay in frames: changing it re-learns the room">
          <span class="dr-bench-label">Delay</span>
          <button
            v-for="d in [2, 4]" :key="d" type="button" class="dr-bench-opt"
            :class="{ on: delay === d }" @click="setDelay(d)"
          >{{ d }}{{ d === 2 ? ' (ships)' : '' }}</button>
        </div>
        <div class="dr-bench-row" title="How long the filter remembers the room">
          <span class="dr-bench-label">Memory</span>
          <button
            v-for="m in [['short', '1.2 s (ships)'], ['long', '12 s']]" :key="m[0]" type="button"
            class="dr-bench-opt" :class="{ on: memory === m[0] }" @click="setMemory(m[0])"
          >{{ m[1] }}</button>
        </div>
        <p class="dr-bench-note">C = 2 / 1.2 s · D = 4 / 12 s. A new delay starts the filter over.</p>
      </template>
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
.dr-bench-wrap { margin-top: 10px; border-top: 1px dashed rgba(127, 127, 127, .3); padding-top: 8px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.dr-bench-toggle { background: none; border: 0; cursor: pointer; font: 600 10px/1 var(--m-font-ui); letter-spacing: .12em; color: #8a929a; }
.dr-bench-toggle:hover { color: #c3c9cf; }
.dr-bench-row { align-self: stretch; display: flex; align-items: center; gap: 8px; padding: 0 8px; }
.dr-bench-label { flex: none; width: 70px; font: 600 10px/1 var(--m-font-ui); letter-spacing: .08em; color: #aeb6bd; }
.dr-bench-opt { flex: 1; padding: 5px 8px; border-radius: 6px; border: 1px solid rgba(255, 255, 255, .1); background: rgba(255, 255, 255, .03); color: #aeb6bd; font: 500 11px/1 var(--m-font-ui); cursor: pointer; }
.dr-bench-opt.on { border-color: var(--m-accent, #e8a33d); color: #fff; background: rgba(232, 163, 61, .15); }
.dr-bench-note { margin: 0; font: 500 10px/1.4 var(--m-font-ui); color: var(--m-ink-4); }
</style>
