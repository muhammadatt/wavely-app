<script setup>
import { useMixPaste } from '../../composables/useMixPaste.js'
import { MIX_LEVEL_MAX_DB, MIX_LEVEL_MIN_DB } from '../../audio/dsp/mixPaste.js'
import WaveformThumbnail from '../WaveformThumbnail.vue'
import ApplyAction from '../ui/ApplyAction.vue'

const { levelDb, unmet, levelValid, canApply, plan, apply } = useMixPaste()

const signed = v => `${v > 0 ? '+' : ''}${v}`
</script>

<template>
  <div class="font-['Inter']">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div v-if="plan" class="mp-card">
        <span class="mp-caption">Clipboard</span>
        <WaveformThumbnail :doc="plan.clip" :width="226" :height="34" color="#35d3e6" />
        <span class="mp-line">
          <span class="mp-name" :title="plan.clip.name">{{ plan.clip.name }}</span>
          <span class="mp-length">{{ plan.length }}</span>
        </span>
        <span class="mp-lands" data-testid="mix-paste-lands">Lands at {{ plan.from }} to {{ plan.to }}</span>
      </div>

      <div class="mp-card">
        <label class="mp-caption" for="mix-paste-level">Clipboard level</label>
        <div class="mp-field" :class="{ 'is-bad': !levelValid }">
          <input
            id="mix-paste-level"
            v-model.number="levelDb"
            type="number" inputmode="decimal" step="1" :min="MIX_LEVEL_MIN_DB" :max="MIX_LEVEL_MAX_DB"
            :aria-invalid="!levelValid"
            @keydown.enter.prevent="!unmet && canApply && apply()"
          >
          <span>dB</span>
        </div>
        <div class="mp-chips">
          <button
            v-for="db in [6, 0, -6, -12, -18]" :key="db"
            type="button" class="mp-chip" :aria-pressed="levelDb === db" @click="levelDb = db"
          >{{ signed(db) }}</button>
        </div>
      </div>

      <p class="mp-note">
        Plays the clipboard on top of the audio from the playhead on. Nothing moves later.
        <template v-if="plan?.added"> The clipboard runs past the end, so the file gets {{ plan.added }} longer.</template>
      </p>

      <ApplyAction
        :met="!unmet"
        :message="unmet"
        label="Mix In at Playhead"
        :disabled="!canApply"
        :disabled-hint="levelValid ? '' : `Enter ${MIX_LEVEL_MIN_DB} to ${MIX_LEVEL_MAX_DB} dB`"
        @apply="apply"
      />
    </div>
  </div>
</template>

<style scoped>
.mp-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid rgba(255, 255, 255, .07);
  border-radius: 12px;
  background: rgba(255, 255, 255, .03);
  overflow: hidden;
}
.mp-caption { font: 600 11px/1 'Inter', sans-serif; color: rgba(255, 255, 255, .55); }
.mp-lands { font: 500 11px/1.2 'JetBrains Mono', monospace; color: rgba(255, 255, 255, .6); font-variant-numeric: tabular-nums; }
.mp-line { display: flex; gap: 8px; align-items: baseline; }
.mp-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 600 11.5px/1.2 'Inter', sans-serif;
  color: #eaf6f8;
}
.mp-length { font: 600 10.5px/1 'JetBrains Mono', monospace; color: rgba(255, 255, 255, .55); }
.mp-field {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border: 1px solid rgba(255, 255, 255, .12);
  border-radius: 9px;
  background: rgba(0, 0, 0, .25);
}
.mp-field:focus-within { border-color: #35d3e6; }
.mp-field.is-bad { border-color: var(--color-warn); }
.mp-field input {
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
.mp-field input::-webkit-inner-spin-button { appearance: none; }
.mp-field span { font: 500 11.5px/1 'Inter', sans-serif; color: rgba(255, 255, 255, .5); }
.mp-chips { display: flex; gap: 6px; }
.mp-chip {
  flex: 1;
  height: 30px;
  border: 1px solid rgba(255, 255, 255, .09);
  border-radius: 8px;
  background: rgba(255, 255, 255, .03);
  font: 600 11.5px/1 'JetBrains Mono', monospace;
  color: rgba(255, 255, 255, .6);
  cursor: pointer;
}
.mp-chip:hover { background: rgba(255, 255, 255, .07); }
.mp-chip[aria-pressed='true'] {
  border-color: rgba(53, 211, 230, .5);
  background: rgba(53, 211, 230, .12);
  color: #7fe9f6;
}
.mp-chip:focus-visible { outline: 2px solid #35d3e6; outline-offset: 1px; }
.mp-note { margin: 0; font: 500 11px/1.45 'Inter', sans-serif; color: rgba(255, 255, 255, .45); }
</style>
