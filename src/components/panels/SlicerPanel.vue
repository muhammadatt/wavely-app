<script setup>
import BaseButton from '../ui/BaseButton.vue'
import { computed, ref, watch } from 'vue'

import { useSlicer } from '../../composables/useSlicer.js'
import { useMarkers } from '../../composables/useMarkers.js'
import { useTransientNav } from '../../composables/useTransientNav.js'
import Icon from '../ui/Icon.vue'
import ExportRangesDialog from './ExportRangesDialog.vue'

/**
 * The beat slicer — its own rail tool, not a card in the markers panel.
 *
 * ⚠ IT WAS INSIDE MARKERS AND THAT WAS WRONG (owner, December 2026): the
 * panel ended up holding two different detectors, a cue list, a splitter (since
 * removed), an
 * exporter and a label importer, and read as a settings screen rather than a
 * tool. Slicing a loop and annotating a read are different jobs reached from
 * different intentions; they only happen to leave the same object behind.
 *
 * What stays shared is the OUTPUT. The slices are ordinary ranges, so the
 * markers panel lists them and Export ranges writes them out — this panel is the way in, not a second model.
 */
const {
  hasFile, settings, limits, scanning,
  isDefaultSettings, resetSettings, sliceAtTransients,
  preview, watchPreview, tempo, sliceState, slicedCount, expectedCount,
} = useSlicer()

// While this panel is open the waveform shows, as dashed lines, where a slice
// would cut — so Sensitivity is set by looking, not by slicing and undoing.
// The composable scans and decides; the panel only prints the count.
watchPreview()

const {
  sliceCount, exportOpen, openExport, isExporting, tooManySlices,
} = useMarkers()

// Slices stand and the hits have not moved: Export is the next step. `edited`
// is the same slices after the user changed one by hand.
const settled = computed(() => sliceState.value === 'current' || sliceState.value === 'edited')

// What the count line shows: the last finished scan, kept while the next one
// runs so the line does not blank on every settings nudge.
const shown = ref(null)
watch(() => [preview.ready, preview.hits.length, tempo.value], () => {
  if (preview.ready) shown.value = { hits: preview.hits.length, tempo: tempo.value }
}, { immediate: true })
watch(hasFile, (has) => { if (!has) shown.value = null })

// Stepping is NOT slicing — it marks nothing. The buttons exist so the keys
// are findable; the gesture is meant to be done from the keyboard.
const {
  finding, nextHit, prevHit, playSlice,
} = useTransientNav()

// Collapsed by default. The detector is calibrated to its own material and the
// knobs are for when it guesses wrong, so they are not what you should meet
// first — TwistedWave keeps the same two kinds apart, a plain silence detector
// with an "Expert mode" behind it, and puts its transient threshold in the
// preferences window rather than on the panel at all (manual §4.7.1, §4.8).
const showSettings = ref(false)
</script>

<template>
  <div class="font-['Inter'] pb-4">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div class="sl-card">
        <!-- The primary button is the NEXT STEP: Slice until there are
             slices, Export once they match the hits (or the user has changed
             them by hand), Re-slice when the hits have moved away from them. -->
        <BaseButton :color="settled ? 'ghost' : 'primary'" :pill="false" block size="md"
          :disabled="!hasFile || scanning || sliceState === 'current'"
          :title="sliceState === 'current' ? 'The slices already match the hits'
            : sliceState === 'edited' ? 'Puts the slices back on the hits, undoing your changes to them' : ''"
          @click="sliceAtTransients">
          <Icon name="split" :size="14" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else-if="sliceState === 'none'">Slice at hits</span>
          <span v-else>Re-slice</span>
        </BaseButton>
        <p class="sl-note">
          Finds each hit and makes the audio between them a range. Works where
          the level never drops — a kick under a bassline. Scans the selection,
          or the whole file when nothing is selected. Slicing again replaces
          the slices from last time.
        </p>
        <!-- The last count stays up (dimmed) while a re-scan runs, and the
             line keeps its two-line height, so the panel never jumps. -->
        <p v-if="hasFile" class="sl-last" :class="{ 'is-stale': !preview.ready, 'is-done': settled, 'is-changed': sliceState === 'stale' }" aria-live="polite">
          <template v-if="sliceState === 'current'">
            <span class="sl-ok">✓</span> {{ slicedCount }} slice{{ slicedCount === 1 ? '' : 's' }} marked.
            <span v-if="shown?.tempo" title="Estimated from how evenly the hits are spaced">About {{ shown.tempo }} BPM.</span>
          </template>
          <template v-else-if="sliceState === 'edited'">
            <span class="sl-ok">✓</span> {{ slicedCount }} slice{{ slicedCount === 1 ? '' : 's' }} marked,
            with your changes. Re-slice puts them back on the hits.
          </template>
          <template v-else-if="sliceState === 'stale' && preview.failed">
            Couldn't check the hits. Re-slice to try again.
          </template>
          <template v-else-if="sliceState === 'stale'">
            The hits have changed: {{ expectedCount }} slice{{ expectedCount === 1 ? '' : 's' }} now,
            {{ slicedCount }} marked. Re-slice to update.
          </template>
          <template v-else-if="preview.ready || shown">
            {{ shown.hits }} hit{{ shown.hits === 1 ? '' : 's' }} found.
            The dashed lines show each cut.
            <span v-if="shown.tempo" title="Estimated from how evenly the hits are spaced">About {{ shown.tempo }} BPM.</span>
          </template>
          <template v-else>Looking for hits…</template>
        </p>
      </div>

      <div class="sl-card">
        <button
          type="button" class="sl-disclose" :aria-expanded="showSettings"
          @click="showSettings = !showSettings"
        >
          <span class="sl-chev" :class="{ 'is-open': showSettings }">›</span>
          Settings
          <span v-if="!isDefaultSettings" class="sl-dot" title="Changed from the defaults"></span>
        </button>

        <template v-if="showSettings">
          <div class="sl-rule">
            <label class="sl-sub" for="sl-sens">Sensitivity</label>
            <input
              id="sl-sens" v-model.number="settings.sensitivity" type="range"
              class="sl-range"
              :min="limits.sensitivity.min" :max="limits.sensitivity.max" step="1"
            >
            <span class="sl-num">{{ settings.sensitivity }}</span>
          </div>
          <div class="sl-rule">
            <label class="sl-sub" for="sl-min">Shortest slice</label>
            <input
              id="sl-min" v-model.number="settings.minSliceMs" type="number"
              :min="limits.minSliceMs.min" :max="limits.minSliceMs.max" step="10"
            >
            <span class="sl-unit">ms</span>
          </div>
          <button
            v-if="!isDefaultSettings" type="button" class="sl-link" @click="resetSettings"
          >Reset to defaults</button>
          <p class="sl-note">
            Raise Sensitivity to catch quieter hits, and watch the dashed
            lines move. Shortest slice keeps two hits close together from
            becoming one tiny file.
          </p>
        </template>
      </div>

      <div class="sl-card">
        <span class="sl-caption">Step through the hits</span>
        <div class="sl-step">
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Move the playhead to the previous hit ( [ ). { extends the selection back to it." @click="prevHit">
            ‹ Prev
          </BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Play the slice at the playhead. Press again to replay it." @click="playSlice">
            ▶ Play
          </BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Move the playhead to the next hit ( ] ). } extends the selection to it." @click="nextHit">
            Next ›
          </BaseButton>
        </div>

        <p class="sl-note">
          Step and play to check the hits before slicing. Marks nothing.
          <span class="sl-key">{</span> and <span class="sl-key">}</span> grow the selection one hit at a time.
        </p>
      </div>

      <div class="sl-card">
        <span class="sl-caption">Export</span>
        <BaseButton :color="settled ? 'primary' : 'ghost'" :pill="false" block size="md"
          :disabled="sliceCount === 0 || isExporting || tooManySlices"
          :title="tooManySlices ? 'Too many ranges' : 'Choose names and which ranges to write'"
          @click="openExport">
          <Icon name="export" :size="13" :stroke-width="2" />
          <span v-if="sliceCount">Export {{ sliceCount }} range{{ sliceCount === 1 ? '' : 's' }}…</span>
          <span v-else>Export ranges…</span>
        </BaseButton>
        <p class="sl-note">
          <template v-if="sliceCount">
            One WAV per range, zipped. Double-click a range on the waveform to
            select it. Rename ranges in <strong>Markers</strong>.
          </template>
          <template v-else>Slice first, then export one WAV per slice.</template>
        </p>
      </div>
    </div>
    <ExportRangesDialog v-if="exportOpen" />
  </div>
</template>

<style scoped>
.sl-card { display: flex; flex-direction: column; gap: 8px; }
.sl-caption {
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.sl-step { display: flex; gap: 6px; }
.sl-step > * { flex: 1; min-width: 0; }

.sl-key {
  padding: 1px 5px; border-radius: 4px; background: rgba(255, 255, 255, .09);
  font-family: 'JetBrains Mono', monospace; font-size: 9.5px;
  color: rgba(255, 255, 255, .5);
}
.sl-sub { font-size: 11px; color: rgba(255, 255, 255, .5); }
.sl-note { font-size: 10.5px; line-height: 1.45; color: rgba(255, 255, 255, .38); }
.sl-note strong { color: rgba(255, 255, 255, .6); font-weight: 600; }
.sl-last {
  font-family: 'JetBrains Mono', monospace; font-size: 10px;
  color: rgba(255, 180, 84, .7);
  min-height: 2.9em; line-height: 1.45; transition: opacity .12s ease;
}
.sl-last.is-stale { opacity: .45; }
.sl-last.is-done { color: rgba(140, 230, 170, .85); }
.sl-ok { font-weight: 700; }
.sl-last.is-changed { color: #ff8466; }

.sl-disclose {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 0; background: none; border: none; cursor: pointer;
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.sl-disclose:hover { color: rgba(255, 255, 255, .62); }
.sl-chev {
  display: inline-block; transition: transform .14s ease;
  font-size: 13px; line-height: 1;
}
.sl-chev.is-open { transform: rotate(90deg); }
.sl-dot {
  width: 5px; height: 5px; border-radius: 50%; background: #ffb454;
}
.sl-link {
  align-self: flex-start; padding: 0; background: none; border: none; cursor: pointer;
  font-size: 10.5px; font-weight: 600; color: rgba(255, 255, 255, .42);
}
.sl-link:hover { color: #ff8a80; }

.sl-rule { display: flex; align-items: center; gap: 7px; }
.sl-rule .sl-sub { flex: 1; min-width: 0; }
.sl-rule input[type="number"] {
  width: 56px; flex: none; padding: 5px 6px; border-radius: 7px;
  background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .09);
  color: #eaf6f8; font-family: 'JetBrains Mono', monospace; font-size: 11px;
  text-align: right;
}
.sl-rule input:focus { outline: none; border-color: rgba(255, 180, 84, .5); }
.sl-range { flex: 1; min-width: 0; accent-color: #ffb454; }
.sl-unit { font-size: 10px; color: rgba(255, 255, 255, .38); }
.sl-num {
  min-width: 22px; text-align: right;
  font-family: 'JetBrains Mono', monospace; font-size: 11px;
  color: rgba(255, 255, 255, .6);
}
</style>
