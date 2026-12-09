<script setup>
/**
 * Spectral Denoise's faders (SENSITIVITY, and REDUCTION beside it — `caption`), standing beside the spectrum: a slim
 * vertical slot whose cap moves the dashed noise line on the plot the same
 * way — up raises the line and more counts as noise (owner, December 2026:
 * the knob alone did not say which way the line went). Its travel is the
 * kernel's Threshold range; drag, wheel, arrows, double-click resets, and the
 * value shows in a bubble on hover / focus / drag like the knobs', and always
 * in a small readout under the caption (it showed only on hover, and the
 * Reduction setting was nowhere on the face).
 */
import { computed, ref } from 'vue'
import { useModulaDrag, DRAG_PROPS } from '../../modula/useModulaDrag.js'
import ModulaValueTip from '../../modula/ModulaValueTip.vue'

const props = defineProps({
  ...DRAG_PROPS,
  /** Height of the whole fader, px (the slot, its caption and its readout). */
  height: { type: Number, default: 160 },
  marks: { type: Array, default: () => [] },
  accent: { type: String, default: '#e8a33d' },
  /** Engraved under the slot. */
  caption: { type: String, default: 'SENS' },
})
const emit = defineEmits(['update:modelValue'])

const CAPTION = 18
const READOUT = 15
const CAP = 12
const slotH = computed(() => props.height - CAPTION - READOUT)
/** The cap's centre rides this span inside the slot. */
const span = computed(() => slotH.value - CAP - 8)

const { dragging, pct, handlers } = useModulaDrag(
  props, v => emit('update:modelValue', v),
  { axis: 'y', travelPx: () => span.value },
)
const yOf = p => 4 + CAP / 2 + (1 - p) * span.value
const capY = computed(() => yOf(pct.value))
const markY = v => yOf((v - props.min) / (props.max - props.min))

const hovered = ref(false)
const focused = ref(false)
const tipOn = computed(() => !props.disabled && (dragging.value || hovered.value || focused.value))
const text = computed(() => props.formatValue(props.modelValue))

const aria = computed(() => ({
  role: 'slider',
  tabindex: props.disabled ? -1 : 0,
  'aria-label': props.ariaLabel || 'Sensitivity',
  'aria-orientation': 'vertical',
  'aria-valuemin': props.min,
  'aria-valuemax': props.max,
  'aria-valuenow': props.modelValue,
  'aria-valuetext': text.value,
}))
</script>

<template>
  <div class="sf" :class="{ 'is-disabled': disabled }" :style="{ height: `${height}px` }">
    <div
      class="sf-slot m-focusable" :style="{ height: `${slotH}px` }"
      v-bind="aria" v-on="handlers"
      @pointerenter="hovered = true" @pointerleave="hovered = false"
      @focus="focused = true" @blur="focused = false"
    >
      <span class="sf-track" />
      <span
        class="sf-fill"
        :style="{ top: `${capY}px`, bottom: '4px', background: accent }"
      />
      <span v-for="m in marks" :key="m.value" class="sf-mark" :style="{ top: `${markY(m.value)}px` }">
        <i /><b>{{ m.label }}</b>
      </span>
      <span class="sf-cap" :class="{ 'is-dragging': dragging }" :style="{ top: `${capY - CAP / 2}px`, '--sf-accent': accent }">
        <ModulaValueTip :text="text" :show="tipOn" size="sm" :offset="30" />
      </span>
    </div>
    <div class="sf-caption">{{ caption }}</div>
    <div class="sf-readout">{{ text }}</div>
  </div>
</template>

<style scoped>
.sf { display: flex; flex-direction: column; align-items: flex-end; width: 46px; flex: none; user-select: none; }
.sf.is-disabled { opacity: .4; }
.sf-slot { position: relative; width: 46px; cursor: ns-resize; touch-action: none; border-radius: 8px; outline: none; }
.sf.is-disabled .sf-slot { cursor: default; }
.sf-track {
  position: absolute; left: 33px; top: 4px; bottom: 4px; width: 6px; margin-left: -3px; border-radius: 3px;
  background: #07090c; box-shadow: inset 0 1px 3px rgba(0, 0, 0, .9), 0 0 0 1px rgba(255, 255, 255, .05);
}
.sf-fill { position: absolute; left: 33px; margin-left: 2px; width: 2px; border-radius: 1px; opacity: .7; }
.sf-mark { position: absolute; left: 0; right: 0; height: 0; pointer-events: none; }
.sf-mark i { position: absolute; left: 22px; top: 0; width: 5px; height: 1px; background: rgba(255, 255, 255, .28); }
.sf-mark b {
  position: absolute; left: 0; top: -5px; font: 600 8.5px/10px var(--m-font-mono, ui-monospace, monospace);
  color: rgba(255, 255, 255, .42); letter-spacing: 0;
}
.sf-cap {
  position: absolute; left: 36px; width: 22px; height: 12px; margin-left: -11px; border-radius: 3px;
  background: linear-gradient(180deg, #3a414b, #232830);
  box-shadow: 0 2px 4px rgba(0, 0, 0, .7), inset 0 1px 0 rgba(255, 255, 255, .14), 0 0 0 1px rgba(0, 0, 0, .6);
}
.sf-cap::after {
  content: ''; position: absolute; left: 4px; right: 4px; top: 50%; height: 2px; margin-top: -1px; border-radius: 1px;
  background: var(--sf-accent); box-shadow: 0 0 5px var(--sf-accent);
}
.sf-cap.is-dragging { cursor: grabbing; }
.sf-readout { height: 15px; width: 46px; display: flex; align-items: flex-end; justify-content: center; white-space: nowrap; font: 600 10px/1 var(--m-font-mono, ui-monospace, monospace); color: #eaf6f8; font-variant-numeric: tabular-nums; }
.sf.is-disabled .sf-readout { color: rgba(255, 255, 255, .55); }
.sf-caption { height: 18px; width: 46px; display: flex; align-items: flex-end; justify-content: center; white-space: nowrap; font: 700 8.5px/1 var(--m-font-mono, ui-monospace, monospace); letter-spacing: .12em; color: rgba(255, 255, 255, .55); }
</style>
