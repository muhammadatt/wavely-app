<script setup>
/**
 * Dereverb — the Noise Reduction 4b face (offlineFace.css): STRENGTH tiles with
 * a line on the chosen one, then a MIX card. An OFFLINE process: Process the
 * selection, listen in the editor, Undo if it is wrong (useDereverb.js).
 */
import { useDereverb, DEREVERB_DEFAULTS } from '../../composables/useDereverb.js'
import { useEditorState } from '../../composables/useEditorState.js'
import ModulaKnob from '../modula/ModulaKnob.vue'
import ModulaButton from '../modula/ModulaButton.vue'
import ModulaField from '../modula/ModulaField.vue'
import FloatingWindow from './FloatingWindow.vue'
import { computed } from 'vue'
import { radioArrowKey, radioTabStop } from '../../ui/radioKeys.js'
import { usePluginWindow } from '../../composables/usePluginWindow.js'

defineProps({ z: { type: Number, default: 500 } })

const { params, processing, setStrength, setMix, apply, cancel, closeModal } = useDereverb()
const { state } = useEditorState()

const ACCENT = '#e8a33d'
const D = DEREVERB_DEFAULTS

const STRENGTHS = [
  { value: 'light', label: 'Light', sub: 'Short tail, fastest' },
  { value: 'medium', label: 'Medium', sub: 'Most rooms' },
  { value: 'strong', label: 'Strong', sub: 'Long tail, slowest' },
]

const ABOUT = {
  light: 'Takes out the first tenth of a second of the room’s tail. Quick, and the gentlest on the voice.',
  medium: 'Takes out about a fifth of a second of tail. The right first choice for a small or medium room.',
  strong: 'Reaches further into the tail with finer timing, for a live room. Several times slower than Medium.',
}

const strengthStop = computed(() => radioTabStop(STRENGTHS, s => s.value === params.strength))
const pick = s => setStrength(s.value)

const { applyAndClose } = usePluginWindow({ apply, closeModal, closeOnlyOnSuccess: true })
</script>

<template>
  <FloatingWindow
    window-id="dereverb"
    :z="z"
    :width="520"
    :accent="ACCENT"
    design="modula"
    brand-lead="DE"
    brand-tail="REVERB"
    :show-engage="false"
    offline
    show-apply
    apply-label="Process selection"
    apply-label-short="Process"
    apply-feature="dereverb"
    :apply-disabled="processing"
    apply-disabled-hint="Dereverb is running"
    @apply="applyAndClose"
  >
    <div class="of-tiles" data-help="strength" role="radiogroup" aria-label="Dereverb strength">
      <button
        v-for="(s, i) in STRENGTHS" :key="s.value"
        type="button" class="of-tile m-focusable" role="radio"
        :class="{ 'is-on': params.strength === s.value }"
        :aria-checked="String(params.strength === s.value)"
        :tabindex="i === strengthStop ? 0 : -1"
        :disabled="processing"
        @click="pick(s)" @keydown="radioArrowKey($event, i, STRENGTHS, pick)"
      >
        <span class="of-tile-label">{{ s.label }}</span>
        <span class="of-tile-sub">{{ s.sub }}</span>
      </button>
    </div>
    <p class="of-mode-about">{{ ABOUT[params.strength] ?? '' }}</p>

    <section class="of-card of-wide" data-help="mix">
      <div class="of-wide-text">
        <span class="of-card-name">MIX</span>
        <span class="of-about">Below 100% blends some of the room back in.</span>
      </div>
      <div class="of-wide-controls">
        <ModulaKnob
          variant="halo" :size="56"
          :model-value="params.mix" :min="0" :max="1" :step="0.01"
          :default-value="D.mix" :color="ACCENT" aria-label="Mix"
          :disabled="processing"
          title="How much of the processed audio to keep. Drag up or down; double-click to reset"
          @update:model-value="setMix"
        />
        <ModulaField
          :model-value="Math.round(params.mix * 100)" :min="0" :max="100" :step="1"
          :width="52" :default-value="Math.round(D.mix * 100)" :format-value="v => `${Math.round(v)}%`"
          :disabled="processing" aria-label="Mix"
          @update:model-value="v => setMix(v / 100)"
        />
      </div>
    </section>

    <template #offline-note>
      <span v-if="processing" class="of-running">
        <span class="of-running-lamp"></span>
        <span class="of-running-text">{{ state.processingStage || 'Starting…' }}</span>
        <ModulaButton variant="ghost" size="sm" @click="cancel">Cancel</ModulaButton>
      </span>
      <span v-else class="of-note">No preview - Renders in your browser.</span>
    </template>
  </FloatingWindow>
</template>

<style scoped src="./offlineFace.css"></style>
