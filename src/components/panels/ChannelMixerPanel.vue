<script setup>
import { useChannelMixer } from '../../composables/useChannelMixer.js'
import { MIX_MAX_PCT, MIX_MIN_PCT } from '../../audio/dsp/channelMix.js'
import ApplyAction from '../ui/ApplyAction.vue'

const { shares, presets, presetId, unmet, valid, unchanged, canApply, pick, reset, apply } = useChannelMixer()

const SIDES = [
  { id: 'left', label: 'New left', fields: [['leftFromLeft', 'Left'], ['leftFromRight', 'Right']] },
  { id: 'right', label: 'New right', fields: [['rightFromLeft', 'Left'], ['rightFromRight', 'Right']] },
]
</script>

<template>
  <div class="font-['Inter']">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div class="cm-presets" role="group" aria-label="Presets">
        <button
          v-for="p in presets" :key="p.id"
          type="button" class="cm-chip" :aria-pressed="presetId === p.id" @click="pick(p)"
        >{{ p.label }}</button>
      </div>

      <div v-for="side in SIDES" :key="side.id" class="cm-card">
        <span class="cm-caption">{{ side.label }}</span>
        <div class="cm-fields">
          <label v-for="[key, name] in side.fields" :key="key" class="cm-field">
            <span>{{ name }}</span>
            <input
              v-model.number="shares[key]"
              type="number" step="5" :min="MIX_MIN_PCT" :max="MIX_MAX_PCT"
              :aria-label="`${name} channel in the ${side.label.toLowerCase()}, percent`"
            >
            <span>%</span>
          </label>
        </div>
      </div>

      <p class="cm-note">A minus sign turns that side upside down.</p>
      <button type="button" class="cm-reset" :disabled="unchanged" @click="reset">Reset</button>

      <ApplyAction
        :met="!unmet"
        :message="unmet"
        label="Mix Channels"
        :disabled="!canApply"
        :disabled-hint="!valid ? `Enter ${MIX_MIN_PCT} to ${MIX_MAX_PCT} percent` : unchanged ? 'This mix changes nothing' : ''"
        @apply="apply"
      />
    </div>
  </div>
</template>

<style scoped>
.cm-presets { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.cm-chip {
  height: 30px;
  border: 1px solid rgba(255, 255, 255, .09);
  border-radius: 8px;
  background: rgba(255, 255, 255, .03);
  font: 600 11.5px/1 'Inter', sans-serif;
  color: rgba(255, 255, 255, .6);
  cursor: pointer;
}
.cm-chip:hover { background: rgba(255, 255, 255, .07); }
.cm-chip[aria-pressed='true'] { border-color: rgba(53, 211, 230, .5); background: rgba(53, 211, 230, .12); color: #7fe9f6; }
.cm-chip:focus-visible, .cm-reset:focus-visible { outline: 2px solid #35d3e6; outline-offset: 1px; }
.cm-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid rgba(255, 255, 255, .07);
  border-radius: 12px;
  background: rgba(255, 255, 255, .03);
}
.cm-caption { font: 600 11px/1 'Inter', sans-serif; color: rgba(255, 255, 255, .55); }
.cm-fields { display: flex; gap: 8px; }
.cm-field {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 8px;
  border: 1px solid rgba(255, 255, 255, .12);
  border-radius: 8px;
  background: rgba(0, 0, 0, .25);
  font: 500 11px/1 'Inter', sans-serif;
  color: rgba(255, 255, 255, .5);
}
.cm-field:focus-within { border-color: #35d3e6; }
.cm-field input {
  flex: 1;
  min-width: 0;
  width: 0;
  height: 34px;
  border: 0;
  outline: 0;
  background: none;
  text-align: right;
  font: 700 13px/1 'JetBrains Mono', monospace;
  color: #eaf6f8;
  appearance: textfield;
}
.cm-field input::-webkit-inner-spin-button { appearance: none; }
.cm-note { margin: 0; font: 500 11px/1.45 'Inter', sans-serif; color: rgba(255, 255, 255, .45); }
.cm-reset {
  align-self: flex-start;
  margin-top: -8px;
  padding: 4px 0;
  border: 0;
  background: none;
  font: 600 11.5px/1 'Inter', sans-serif;
  color: #7fe9f6;
  cursor: pointer;
}
.cm-reset:disabled { color: rgba(255, 255, 255, .3); cursor: default; }
</style>
