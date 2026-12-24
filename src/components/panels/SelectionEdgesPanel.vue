<script setup>
import { MARKER_SNAP_OPTIONS, SNAP_OPTIONS, useSelectionEdges } from '../../composables/useSelectionEdges.js'
import { OPERATIONS } from '../../ui/registry.js'

const { settings, hasSelection, times, moveBoth, stepEdge } = useSelectionEdges()
const EDGES = [{ id: 'start', label: 'Start' }, { id: 'end', label: 'End' }]

// Markers are release: 'dev', so the card about dragging one has nothing to
// describe in a production build. Read from the registry's own gated list
// rather than a second copy of the flag, so this follows whatever it says.
const showMarkerSnap = OPERATIONS.some(op => op.id === 'markers')
</script>

<template>
  <div class="font-['Inter']">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <section class="se-card" aria-labelledby="se-zero">
        <h3 id="se-zero" class="se-caption">Move to zero crossings</h3>
        <p v-if="!hasSelection" class="se-note">Make a selection first.</p>
        <template v-else>
          <div class="se-row">
            <button type="button" class="se-btn" @click="moveBoth('inward')">Inward</button>
            <button type="button" class="se-btn" @click="moveBoth('outward')">Outward</button>
          </div>
          <div v-for="e in EDGES" :key="e.id" class="se-row">
            <span class="se-edge">{{ e.label }}</span>
            <button type="button" class="se-btn se-step" :aria-label="`${e.label} edge to the previous zero crossing`" @click="stepEdge(e.id, 'left')">‹</button>
            <span class="se-time">{{ times[e.id] }}</span>
            <button type="button" class="se-btn se-step" :aria-label="`${e.label} edge to the next zero crossing`" @click="stepEdge(e.id, 'right')">›</button>
          </div>
        </template>
      </section>

      <section class="se-card" aria-labelledby="se-snap">
        <h3 id="se-snap" class="se-caption">Snap to, while selecting</h3>
        <label v-for="o in SNAP_OPTIONS" :key="o.id" class="se-check">
          <input v-model="settings[o.id]" type="checkbox">
          <span>{{ o.label }}<small>{{ o.desc }}</small></span>
        </label>
      </section>

      <section v-if="showMarkerSnap" class="se-card" aria-labelledby="se-marker-snap">
        <h3 id="se-marker-snap" class="se-caption">Snap to, while dragging a marker</h3>
        <label v-for="o in MARKER_SNAP_OPTIONS" :key="o.id" class="se-check">
          <input v-model="settings[o.id]" type="checkbox">
          <span>{{ o.label }}<small>{{ o.desc }}</small></span>
        </label>
      </section>

      <section class="se-card" aria-labelledby="se-join">
        <h3 id="se-join" class="se-caption">After a cut, paste or silence</h3>
        <label class="se-check">
          <input v-model="settings.smoothJoins" type="checkbox">
          <span>Smooth the join<small>A 5 ms crossfade, so it doesn’t click</small></span>
        </label>
      </section>
    </div>
  </div>
</template>

<style scoped>
.se-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid rgba(255, 255, 255, .07);
  border-radius: 12px;
  background: rgba(255, 255, 255, .03);
}
.se-caption { margin: 0; font: 600 11px/1.2 'Inter', sans-serif; color: rgba(255, 255, 255, .55); }
.se-note { margin: 0; font: 500 11.5px/1.45 'Inter', sans-serif; color: rgba(255, 255, 255, .45); }
.se-row { display: flex; align-items: center; gap: 6px; }
.se-edge { width: 36px; font: 600 11.5px/1 'Inter', sans-serif; color: rgba(255, 255, 255, .7); }
.se-time {
  flex: 1;
  text-align: center;
  font: 600 11.5px/1 'JetBrains Mono', monospace;
  color: #7fe9f6;
}
.se-btn {
  flex: 1;
  height: 32px;
  border: 1px solid rgba(255, 255, 255, .09);
  border-radius: 8px;
  background: rgba(255, 255, 255, .03);
  font: 600 11.5px/1 'Inter', sans-serif;
  color: rgba(255, 255, 255, .75);
  cursor: pointer;
}
.se-btn:hover { background: rgba(255, 255, 255, .08); }
.se-btn:focus-visible { outline: 2px solid #35d3e6; outline-offset: 1px; }
.se-step { flex: 0 0 36px; font-size: 15px; }
.se-check {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font: 600 12px/1.3 'Inter', sans-serif;
  color: #eaf6f8;
  cursor: pointer;
}
.se-check input { width: 16px; height: 16px; margin: 0; flex-shrink: 0; accent-color: #35d3e6; cursor: pointer; }
.se-check small { display: block; margin-top: 2px; font: 500 10.5px/1.35 'Inter', sans-serif; color: rgba(255, 255, 255, .45); }
</style>
