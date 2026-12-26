<script setup>
/**
 * A long file being opened (docs/disk-backed-audio-stage-2.md, step 5): it is
 * decoded a chunk at a time, straight to disk, which takes a while. Shown over
 * either layout, whichever door the file came in by. Cancel keeps nothing.
 */
import { computed } from 'vue'
import { useFileImport } from '../composables/useFileImport.js'

const { streamingImport, cancelStreamingImport } = useFileImport()
const percent = computed(() => Math.round((streamingImport.value?.fraction ?? 0) * 100))
</script>

<template>
  <div v-if="streamingImport" class="imp" role="status" data-testid="import-notice">
    <div class="imp-eyebrow">Opening a long file</div>
    <div class="imp-name" :title="streamingImport.name">{{ streamingImport.name }}</div>
    <div class="imp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="percent">
      <div class="imp-fill" :style="{ width: `${percent}%` }" />
    </div>
    <div class="imp-row">
      <span class="imp-pct">{{ percent }}%</span>
      <button type="button" class="imp-cancel" @click="cancelStreamingImport">Cancel</button>
    </div>
  </div>
</template>

<style scoped>
.imp {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 46;
  width: min(340px, calc(100vw - 32px));
  padding: 14px 16px;
  border-radius: 14px;
  background: #161b22;
  border: 1px solid rgba(255,255,255,.1);
  box-shadow: 0 12px 32px rgba(0,0,0,.45);
  font-family: 'Inter', sans-serif;
}
.imp-eyebrow {
  font: 600 10.5px 'JetBrains Mono', ui-monospace, monospace;
  letter-spacing: .1em;
  text-transform: uppercase;
  color: #35d3e6;
}
.imp-name {
  margin-top: 4px;
  font-size: 14px;
  font-weight: 700;
  color: #eaf6f8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.imp-bar {
  margin-top: 10px;
  height: 4px;
  border-radius: 2px;
  background: rgba(255,255,255,.1);
  overflow: hidden;
}
.imp-fill {
  height: 100%;
  background: #35d3e6;
  transition: width .2s linear;
}
@media (prefers-reduced-motion: reduce) { .imp-fill { transition: none; } }
.imp-row {
  margin-top: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.imp-pct {
  font: 500 12px 'JetBrains Mono', ui-monospace, monospace;
  color: rgba(255,255,255,.62);
}
.imp-cancel {
  background: none;
  border: 0;
  padding: 4px 0;
  font: 600 12.5px 'Inter', sans-serif;
  color: rgba(255,255,255,.7);
  cursor: pointer;
}
.imp-cancel:hover { color: #fff; }
.imp-cancel:focus-visible { outline: 2px solid #35d3e6; outline-offset: 3px; border-radius: 4px; }
</style>
