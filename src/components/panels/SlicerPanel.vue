<script setup>
import BaseButton from '../ui/BaseButton.vue'
import { ref } from 'vue'

import { useSlicer } from '../../composables/useSlicer.js'
import { useMarkers } from '../../composables/useMarkers.js'
import { useTransientNav } from '../../composables/useTransientNav.js'
import Icon from '../ui/Icon.vue'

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
  preview, watchPreview, tempo,
} = useSlicer()

// While this panel is open the waveform shows, as dashed lines, where a slice
// would cut — so Sensitivity is set by looking, not by slicing and undoing.
// The composable scans and decides; the panel only prints the count.
watchPreview()

const { markers, sliceCount } = useMarkers()

// Stepping is NOT slicing — it marks nothing. The buttons exist so the keys
// are findable; the gesture is meant to be done from the keyboard.
const {
  finding, nextHit, prevHit, extendToNextHit, extendToPrevHit, playSlice,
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
        <BaseButton color="primary" :pill="false" block size="md" :disabled="!hasFile || scanning"
          @click="sliceAtTransients">
          <Icon name="split" :size="14" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else>Slice at hits</span>
        </BaseButton>
        <p class="sl-note">
          Finds each hit and makes the audio between them a range. Works where
          the level never drops — a kick under a bassline. Scans the selection,
          or the whole file when nothing is selected. Slicing again replaces
          the slices from last time.
        </p>
        <p v-if="hasFile" class="sl-last" aria-live="polite">
          <template v-if="preview.ready">
            {{ preview.hits.length }} hit{{ preview.hits.length === 1 ? '' : 's' }} found.
            The dashed lines show each cut.
            <span v-if="tempo" title="Estimated from how evenly the hits are spaced">About {{ tempo }} BPM.</span>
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
        <div class="sl-pair">
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Move the playhead to the previous hit" @click="prevHit">
            ‹ Prev <span class="sl-key">[</span>
          </BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Move the playhead to the next hit" @click="nextHit">
            Next › <span class="sl-key">]</span>
          </BaseButton>
        </div>
        <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
          title="Select from this hit to the next one and play it" @click="playSlice">
          ▶ Play this slice
        </BaseButton>

        <span class="sl-caption sl-caption--gap">Grow the selection</span>
        <div class="sl-pair">
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Extend the selection back to the previous hit" @click="extendToPrevHit">
            ‹ Extend <span class="sl-key">{</span>
          </BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || finding"
            title="Extend the selection to the next hit" @click="extendToNextHit">
            Extend › <span class="sl-key">}</span>
          </BaseButton>
        </div>
        <p class="sl-note">
          Step and play to check the hits before slicing. Marks nothing.
        </p>
      </div>

      <div v-if="markers.length" class="sl-card">
        <p class="sl-note">
          {{ sliceCount }} range{{ sliceCount === 1 ? '' : 's' }} marked.
          Double-click one on the waveform to select it, then Play to hear it.
          Open <strong>Markers</strong> to rename or export them.
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sl-card { display: flex; flex-direction: column; gap: 8px; }
.sl-caption {
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.sl-caption--gap { margin-top: 6px; }
.sl-pair { display: flex; gap: 6px; }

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
}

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
/* BaseButton does the look (see MarkersPanel). Only layout here. */
.sl-pair > * { flex: 1; min-width: 0; }
</style>
