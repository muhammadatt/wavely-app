<script setup>
import { MONO_OPTIONS, useChannelConvert } from '../../composables/useChannelConvert.js'
import { MONO_MIX_MAX_PCT } from '../../audio/dsp/mono.js'
import ApplyAction from '../ui/ApplyAction.vue'

const { source, custom, customValid, toStereo, hasFile, busy, canApply, apply } = useChannelConvert()
</script>

<template>
  <div class="font-['Inter']">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-2.5">
      <p v-if="toStereo" class="m-0 text-[12px] leading-[1.5] font-medium text-[rgba(255,255,255,.7)]">
        Puts the same sound on the left and right, so you can add stereo music or effects.
      </p>
      <button
        v-for="opt in toStereo ? [] : MONO_OPTIONS"
        :key="opt.id"
        type="button"
        class="text-left px-[14px] py-[13px] rounded-[12px] border cursor-pointer transition-all"
        :style="source === opt.id
          ? 'background:rgba(53,211,230,.12);border-color:rgba(53,211,230,.5)'
          : 'background:rgba(255,255,255,.03);border-color:rgba(255,255,255,.07)'"
        :aria-pressed="source === opt.id"
        :disabled="busy"
        @click="source = opt.id">
        <div class="flex items-start gap-[11px]">
          <span class="relative top-[1px] w-4 h-4 rounded-full border-[1.5px] shrink-0 flex items-center justify-center"
            style="border-color:rgba(255,255,255,.25)">
            <span v-if="source === opt.id" class="w-2 h-2 rounded-full" style="background:#35d3e6"></span>
          </span>
          <div>
            <div class="text-[12.5px] font-semibold mb-[2px]" :style="{ color: source === opt.id ? '#7fe9f6' : '#eaf6f8' }">
              {{ opt.label }}
            </div>
            <div class="text-[10.5px] leading-snug font-medium text-[rgba(255,255,255,.45)]">{{ opt.desc }}</div>
          </div>
        </div>
      </button>

      <div v-if="!toStereo && source === 'custom'" class="flex gap-2">
        <label v-for="side in ['left', 'right']" :key="side" class="mix-field" :class="{ 'is-bad': !customValid }">
          <span>{{ side === 'left' ? 'Left' : 'Right' }}</span>
          <input
            v-model.number="custom[side]" type="number" step="5" min="0" :max="MONO_MIX_MAX_PCT"
            :aria-label="`${side} channel, percent`">
          <span>%</span>
        </label>
      </div>

      <p class="m-0 text-[11px] leading-[1.45] font-medium text-[rgba(255,255,255,.45)]">Converts the whole file.</p>

      <ApplyAction
        :met="hasFile"
        message="Open a file first"
        :label="toStereo ? 'Convert to Stereo' : 'Convert to Mono'"
        :disabled="!canApply"
        :disabled-hint="busy ? '' : `Enter 0 to ${MONO_MIX_MAX_PCT} percent`"
        @apply="apply"
      />
    </div>
  </div>
</template>

<style scoped>
.mix-field {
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
.mix-field:focus-within { border-color: #35d3e6; }
.mix-field.is-bad { border-color: var(--color-warn); }
.mix-field input {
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
.mix-field input::-webkit-inner-spin-button { appearance: none; }
</style>
