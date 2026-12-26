<script setup>
import { useClipboards } from '../../composables/useClipboards.js'
import WaveformThumbnail from '../WaveformThumbnail.vue'
import ApplyAction from '../ui/ApplyAction.vue'

const { clips, canPaste, hasSelection, select, paste, openAsFile, keep, remove, copyToNew } = useClipboards()
</script>

<template>
  <div class="font-['Inter']">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-3">
      <p v-if="!clips.length" class="cb-note">Cut or copy something and it shows up here.</p>
      <p v-else class="cb-note">Paste uses the highlighted one.</p>

      <div v-for="{ clip, length, current, loading } in clips" :key="clip.id" class="cb-card" :class="{ 'is-current': current }">
        <button type="button" class="cb-pick" :aria-pressed="current" @click="select(clip.id)">
          <WaveformThumbnail :doc="clip" :width="226" :height="34" :color="current ? '#35d3e6' : 'rgba(255,255,255,.35)'" />
          <span class="cb-line">
            <span class="cb-name" :title="clip.name">{{ clip.name }}</span>
            <span class="cb-length">{{ loading ? 'Loading…' : length }}</span>
          </span>
        </button>
        <div class="cb-actions">
          <button type="button" class="cb-btn" :disabled="!canPaste" @click="paste(clip.id)">Paste</button>
          <button type="button" class="cb-btn" @click="openAsFile(clip.id)">New file</button>
          <button
            type="button" class="cb-btn" :aria-pressed="clip.kept"
            title="Keep it when newer copies come in" @click="keep(clip.id)"
          >{{ clip.kept ? 'Kept' : 'Keep' }}</button>
          <button type="button" class="cb-btn" :aria-label="`Remove ${clip.name} from the clipboards`" @click="remove(clip.id)">Remove</button>
        </div>
      </div>

      <ApplyAction
        :met="hasSelection"
        message="Select audio to open it as a file"
        label="Selection to New File"
        @apply="copyToNew"
      />
    </div>
  </div>
</template>

<style scoped>
.cb-note { margin: 0; font: 500 11.5px/1.45 'Inter', sans-serif; color: rgba(255, 255, 255, .5); }
.cb-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid rgba(255, 255, 255, .07);
  border-radius: 12px;
  background: rgba(255, 255, 255, .03);
}
.cb-card.is-current { border-color: rgba(53, 211, 230, .5); background: rgba(53, 211, 230, .08); }
.cb-pick {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
}
.cb-line { display: flex; gap: 8px; align-items: baseline; width: 100%; }
.cb-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 600 11.5px/1.2 'Inter', sans-serif;
  color: #eaf6f8;
}
.cb-length { font: 600 10.5px/1 'JetBrains Mono', monospace; color: rgba(255, 255, 255, .55); }
.cb-actions { display: flex; gap: 4px; }
.cb-btn {
  flex: 1 0 auto;
  padding: 0 5px;
  height: 28px;
  border: 1px solid rgba(255, 255, 255, .09);
  border-radius: 8px;
  background: rgba(255, 255, 255, .03);
  font: 600 11px/1 'Inter', sans-serif;
  color: rgba(255, 255, 255, .75);
  cursor: pointer;
}
.cb-btn:hover:not(:disabled) { background: rgba(255, 255, 255, .08); }
.cb-btn:disabled { opacity: .4; cursor: default; }
.cb-btn[aria-pressed='true'] { border-color: rgba(53, 211, 230, .5); color: #7fe9f6; }
.cb-btn:focus-visible, .cb-pick:focus-visible { outline: 2px solid #35d3e6; outline-offset: 1px; }
</style>
