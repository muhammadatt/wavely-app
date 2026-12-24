<script setup>
import BaseButton from '../ui/BaseButton.vue'
import { onMounted, onUnmounted, watch } from 'vue'

import { useMarkers } from '../../composables/useMarkers.js'
import { formatTimecode, formatSpan } from '../../utils/format.js'
import Icon from '../ui/Icon.vue'

/**
 * The files an export is about to write, before it writes them.
 *
 * ⚠ THE EXPORT WAS BLIND AND THAT WAS THE PROBLEM (owner, December 2026): you
 * pressed a button and got a zip, so one mis-sliced range in forty meant
 * exporting all forty and deleting by hand. TwistedWave puts the same list in
 * front of the same operation — the names "correspond to the names of the
 * markers, prepended by the number of the track. You can also manually edit
 * these names, or uncheck them if you don't want to save a specific track"
 * (manual §11.4).
 *
 * It draws; `useMarkers` decides. Every edit goes back through `setRowName` /
 * `setRowIncluded`, which mark the row so re-planning does not discard it.
 */
const {
  exportRows, closeExport, exportRanges, isExporting, exportProgress,
  setRowName, setRowIncluded, setAllIncluded, includedCount, duplicateNames,
  prefix, seqStart, planExport,
} = useMarkers()

/**
 * ⚠ NAMING LIVES HERE, NOT IN THE RAIL (owner, December 2026: a name field
 * and a counter in the sidebar did not look like they belonged there). They
 * describe the files in this list, so they sit above it and re-plan it as
 * they are typed — you see the names you are choosing, not a preview you
 * have to imagine. `planExport` carries edited rows across by marker id, so
 * changing the prefix after renaming two rows does not throw those two away.
 */
watch([prefix, seqStart], () => planExport())

function onKey(e) {
  if (e.key === 'Escape' && !isExporting.value) { e.stopPropagation(); closeExport() }
}
onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => window.removeEventListener('keydown', onKey, true))

const isDuplicate = row => row.include && duplicateNames.value.has(row.name.trim().toLowerCase())
</script>

<template>
  <div class="xr-scrim" @click.self="isExporting || closeExport()">
    <div class="xr-dialog" role="dialog" aria-modal="true" aria-labelledby="xr-title">
      <header class="xr-head">
        <h2 id="xr-title">Export ranges</h2>
        <button
          type="button" class="xr-x" aria-label="Close"
          :disabled="isExporting" @click="closeExport"
        ><Icon name="close" :size="12" :stroke-width="2.5" /></button>
      </header>

      <div class="xr-naming">
        <label class="xr-field">
          <span>Name</span>
          <input v-model="prefix" type="text" spellcheck="false" :disabled="isExporting">
        </label>
        <label class="xr-field xr-field--num">
          <span>Start at</span>
          <input v-model.number="seqStart" type="number" min="0" step="1" :disabled="isExporting">
        </label>
      </div>

      <div class="xr-bar">
        <span class="xr-count">
          {{ includedCount }} of {{ exportRows.length }} file{{ exportRows.length === 1 ? '' : 's' }}
        </span>
        <button type="button" class="xr-link" @click="setAllIncluded(true)">All</button>
        <button type="button" class="xr-link" @click="setAllIncluded(false)">None</button>
      </div>

      <ul class="xr-list">
        <li v-for="row in exportRows" :key="row.id" class="xr-row" :class="{ 'is-off': !row.include }">
          <input
            :id="`xr-${row.id}`" type="checkbox" :checked="row.include"
            :aria-label="`Export ${row.name}`"
            @change="setRowIncluded(row.id, $event.target.checked)"
          >
          <input
            class="xr-name" :class="{ 'is-dup': isDuplicate(row) }"
            :value="row.name" spellcheck="false"
            :title="isDuplicate(row) ? 'Another file has this name' : row.name"
            :aria-label="`Name for the range at ${formatTimecode(row.start)}`"
            @input="setRowName(row.id, $event.target.value)"
          >
          <span class="xr-time">{{ formatTimecode(row.start) }}</span>
          <span class="xr-len">{{ formatSpan(row.end - row.start) }}</span>
        </li>
      </ul>

      <p v-if="duplicateNames.size" class="xr-warn">
        Two files share a name — the later one would replace the earlier in the
        archive.
      </p>

      <footer class="xr-foot">
        <BaseButton color="ghost" :pill="false" size="sm" :disabled="isExporting" @click="closeExport">Cancel</BaseButton>
        <BaseButton color="primary" :pill="false" size="sm" :disabled="isExporting || includedCount === 0"
          @click="exportRanges">
          <span v-if="isExporting">
            Rendering {{ Math.min(exportProgress.done + 1, exportProgress.total) }}
            of {{ exportProgress.total }}…
          </span>
          <span v-else-if="includedCount">Export {{ includedCount }} file{{ includedCount === 1 ? '' : 's' }}</span>
          <span v-else>Nothing ticked</span>
        </BaseButton>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.xr-scrim {
  position: fixed; inset: 0; z-index: 640;
  display: flex; align-items: center; justify-content: center;
  background: rgba(3, 5, 7, .62); backdrop-filter: blur(3px);
  font-family: 'Inter', sans-serif;
}
.xr-dialog {
  display: flex; flex-direction: column; gap: 12px;
  width: min(520px, calc(100vw - 32px)); max-height: min(640px, calc(100vh - 64px));
  padding: 16px; border-radius: 14px;
  background: #11161b; border: 1px solid rgba(255, 255, 255, .11);
  box-shadow: 0 18px 48px rgba(0, 0, 0, .55);
}
.xr-head { display: flex; align-items: center; justify-content: space-between; }
.xr-head h2 { margin: 0; font-size: 13.5px; font-weight: 700; color: #eaf6f8; }
.xr-x {
  display: flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; border-radius: 6px;
  background: rgba(255, 255, 255, .05); border: none; cursor: pointer;
  color: rgba(255, 255, 255, .5);
}
.xr-x:hover:not(:disabled) { background: rgba(255, 138, 128, .2); color: #ff8a80; }

.xr-bar { display: flex; align-items: baseline; gap: 10px; }
.xr-count {
  flex: 1; font-size: 11px; font-weight: 700; letter-spacing: .05em;
  text-transform: uppercase; color: rgba(255, 255, 255, .42);
}
.xr-link {
  padding: 0; background: none; border: none; cursor: pointer;
  font-size: 11px; font-weight: 600; color: rgba(255, 255, 255, .45);
}
.xr-link:hover { color: #ffb454; }

.xr-list {
  display: flex; flex-direction: column; gap: 3px;
  min-height: 0; overflow-y: auto; margin: 0 -4px; padding: 0 4px;
}
.xr-row {
  display: flex; align-items: center; gap: 8px;
  padding: 5px 7px; border-radius: 8px;
}
.xr-row:hover { background: rgba(255, 255, 255, .04); }
.xr-row.is-off .xr-name, .xr-row.is-off .xr-time, .xr-row.is-off .xr-len { opacity: .4; }
.xr-row input[type="checkbox"] { flex: none; accent-color: #5df0b0; }
.xr-name {
  flex: 1; min-width: 0; padding: 4px 7px; border-radius: 6px;
  background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .08);
  color: #eaf6f8; font-size: 11.5px;
}
.xr-name:focus { outline: none; border-color: rgba(255, 180, 84, .55); }
.xr-name.is-dup { border-color: rgba(255, 138, 128, .7); }
.xr-time {
  flex: none; font-family: 'JetBrains Mono', monospace; font-size: 10px;
  color: rgba(255, 180, 84, .75);
}
.xr-len {
  flex: none; min-width: 52px; text-align: right;
  font-family: 'JetBrains Mono', monospace; font-size: 9.5px;
  color: rgba(255, 255, 255, .38);
}
.xr-warn { margin: 0; font-size: 10.5px; line-height: 1.45; color: #ff8a80; }

.xr-foot { display: flex; justify-content: flex-end; gap: 8px; }


.xr-naming { display: flex; gap: 10px; align-items: flex-end; }
.xr-field { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
.xr-field--num { flex: 0 0 84px; }
.xr-field > span {
  font: 600 9px/1 'JetBrains Mono', monospace; letter-spacing: .14em;
  text-transform: uppercase; color: rgba(255, 255, 255, .4);
}
.xr-field input {
  width: 100%; padding: 7px 9px; border-radius: 7px;
  background: rgba(0, 0, 0, .25); border: 1px solid rgba(255, 255, 255, .1);
  color: #eaf6f8; font-size: 12px;
}
.xr-field input:focus { outline: none; border-color: rgba(53, 211, 230, .55); }
.xr-field input:disabled { opacity: .5; }
</style>
