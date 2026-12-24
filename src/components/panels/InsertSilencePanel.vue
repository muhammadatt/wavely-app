<script setup>
import {
  SILENCE_MAX_S, SILENCE_MIN_S, SILENCE_PLACES, useInsertSilence,
} from '../../composables/useInsertSilence.js'
import ApplyAction from '../ui/ApplyAction.vue'

const { lengthS, place, hasFile, lengthValid, canApply, apply } = useInsertSilence()
</script>

<template>
  <div class="font-['Inter']">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div class="is-card">
        <label class="is-caption" for="insert-silence-length">Length</label>
        <div class="is-field" :class="{ 'is-bad': !lengthValid }">
          <input
            id="insert-silence-length"
            v-model.number="lengthS"
            type="number" inputmode="decimal" step="any" :min="SILENCE_MIN_S" :max="SILENCE_MAX_S"
            :aria-invalid="!lengthValid"
            @keydown.enter.prevent="canApply && apply()"
          >
          <span>seconds</span>
        </div>
        <div class="is-chips">
          <button
            v-for="s in [0.5, 1, 2, 5]" :key="s"
            type="button" class="is-chip" :aria-pressed="lengthS === s" @click="lengthS = s"
          >{{ s }} s</button>
        </div>
      </div>

      <div class="is-card">
        <span id="insert-silence-where" class="is-caption">Insert at</span>
        <div class="is-chips" role="group" aria-labelledby="insert-silence-where">
          <button
            v-for="p in SILENCE_PLACES" :key="p.id"
            type="button" class="is-chip" :aria-pressed="place === p.id" @click="place = p.id"
          >{{ p.label }}</button>
        </div>
      </div>

      <p class="is-note">Everything after it moves later. Background noise stops during the pause.</p>

      <ApplyAction
        :met="hasFile"
        message="Open a file first"
        label="Insert Silence"
        :disabled="!canApply"
        :disabled-hint="lengthValid ? '' : `Enter ${SILENCE_MIN_S} to ${SILENCE_MAX_S} seconds`"
        @apply="apply"
      />
    </div>
  </div>
</template>

<style scoped>
.is-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid rgba(255, 255, 255, .07);
  border-radius: 12px;
  background: rgba(255, 255, 255, .03);
}
.is-caption {
  font: 600 11px/1 'Inter', sans-serif;
  color: rgba(255, 255, 255, .55);
}
.is-field {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border: 1px solid rgba(255, 255, 255, .12);
  border-radius: 9px;
  background: rgba(0, 0, 0, .25);
}
.is-field:focus-within { border-color: #35d3e6; }
.is-field.is-bad { border-color: var(--color-warn); }
.is-field input {
  flex: 1;
  min-width: 0;
  height: 38px;
  border: 0;
  outline: 0;
  background: none;
  font: 700 16px/1 'JetBrains Mono', monospace;
  color: #eaf6f8;
  appearance: textfield;
}
.is-field input::-webkit-inner-spin-button { appearance: none; }
.is-field span { font: 500 11.5px/1 'Inter', sans-serif; color: rgba(255, 255, 255, .5); }
.is-chips { display: flex; gap: 6px; }
.is-chip {
  flex: 1;
  height: 30px;
  border: 1px solid rgba(255, 255, 255, .09);
  border-radius: 8px;
  background: rgba(255, 255, 255, .03);
  font: 600 11.5px/1 'Inter', sans-serif;
  color: rgba(255, 255, 255, .6);
  cursor: pointer;
}
.is-chip:hover { background: rgba(255, 255, 255, .07); }
.is-chip[aria-pressed='true'] {
  border-color: rgba(53, 211, 230, .5);
  background: rgba(53, 211, 230, .12);
  color: #7fe9f6;
}
.is-chip:focus-visible { outline: 2px solid #35d3e6; outline-offset: 1px; }
.is-note { margin: 0; font: 500 11px/1.45 'Inter', sans-serif; color: rgba(255, 255, 255, .45); }
</style>
