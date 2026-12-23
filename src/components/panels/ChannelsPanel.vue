<script setup>
import { MONO_OPTIONS, useChannelConvert } from '../../composables/useChannelConvert.js'
import ApplyAction from '../ui/ApplyAction.vue'

const { source, toStereo, hasFile, busy, apply } = useChannelConvert()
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

      <p class="m-0 text-[11px] leading-[1.45] font-medium text-[rgba(255,255,255,.45)]">Converts the whole file.</p>

      <ApplyAction
        :met="hasFile"
        message="Open a file first"
        :label="toStereo ? 'Convert to Stereo' : 'Convert to Mono'"
        :disabled="busy"
        @apply="apply"
      />
    </div>
  </div>
</template>
