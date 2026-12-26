<script setup>
import { ref, watch } from 'vue'
import BaseButton from '../ui/BaseButton.vue'
import Icon from '../ui/Icon.vue'
import { useAutoCue } from '../../composables/useAutoCue.js'
import { formatSpan } from '../../utils/format.js'

/**
 * Remove Silences — its own rail tool, not a card in the Markers panel.
 *
 * ⚠ IT SAT IN MARKERS AND THAT WAS THE WRONG HOME (owner, December 2026). It
 * was there because it shares the phrase detector — a silence is the gap
 * between two phrases — and Mark phrases lives there. But this finds pauses
 * and DELETES them: an edit, reached from "tighten this read", not from
 * "annotate this file", and it leaves no marker behind unless asked. The Beat
 * Slicer moved out of Markers for the same reason.
 *
 * It shares the DETECTOR with Mark phrases but not its four settings: this
 * tool asks for a Threshold and a Maximum silence, and cuts the MIDDLE of
 * every longer silence down to that maximum (`audio/silenceTrim.js`).
 * The composable scans, steps and deletes; this only draws.
 */
const {
  hasFile, scanning, silenceScan,
  trim, trimLimits, isDefaultTrim, resetTrim, findThreshold, setMaxSilence,
  silences, silenceIndex, findSilences, stepSilence, deleteSilences, showOnWaveform,
} = useAutoCue()

// While this panel is open the waveform shades each found silence, so what
// Delete would take can be seen before it is taken.
showOnWaveform()

// "0.5s", "3s" — the maximum as the panel says it.
const seconds = v => `${Number((Number(v) || 0).toFixed(2))}s`

// The field's own text. It may be empty or half typed, and the setting never
// is: only a real number is passed on, and leaving the field puts the
// setting's value back.
const maxText = ref(String(trim.maxSilenceS))
watch(() => trim.maxSilenceS, (v) => { if (Number(maxText.value) !== v) maxText.value = String(v) })
function showMaxSetting() { maxText.value = String(trim.maxSilenceS) }
</script>

<template>
  <div class="font-['Inter'] pb-4">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <!-- Two questions a user can answer: how quiet is silence, and how
           long may a pause be. See audio/silenceTrim.js. -->
      <div class="rs-card">
        <!-- A slider, as the Beat Slicer's Sensitivity is: the shading
             follows it, so it is set by looking rather than by typing. -->
        <div class="rs-rule">
          <label class="rs-sub rs-sub--fixed" for="rs-thr" title="Anything quieter than this counts as silence">Threshold</label>
          <input
            id="rs-thr" v-model.number="trim.thresholdDb" type="range" class="rs-range"
            :min="trimLimits.thresholdDb.min" :max="trimLimits.thresholdDb.max" step="1"
          >
          <span class="rs-num">{{ trim.thresholdDb }} dB</span>
        </div>
        <div class="rs-rule">
          <label class="rs-sub" for="rs-max" title="Longer silences are cut down to this">Maximum silence</label>
          <input
            id="rs-max" v-model="maxText" type="number"
            @input="setMaxSilence(maxText)" @blur="showMaxSetting"
            :min="trimLimits.maxSilenceS.min" :max="trimLimits.maxSilenceS.max" step="0.1"
          >
          <span class="rs-unit">s</span>
        </div>
        <div class="rs-links">
          <button type="button" class="rs-link" :disabled="!hasFile || scanning"
            title="Measure this recording and set Threshold just above its noise" @click="findThreshold">
            Set threshold from audio
          </button>
          <button v-if="!isDefaultTrim" type="button" class="rs-link" @click="resetTrim">Reset</button>
        </div>
        <p class="rs-note">
          Trim silences to a maximum of {{ seconds(trim.maxSilenceS) }}
        </p>
      </div>

      <div class="rs-card">
        <!-- The primary button is the next step: Find, then Delete. -->
        <BaseButton :color="silences.length ? 'ghost' : 'primary'" :pill="false" block size="md"
          :disabled="!hasFile || scanning" @click="findSilences()">
          <Icon name="search" :size="13" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else-if="silenceScan">Find again</span>
          <span v-else>Find silences</span>
        </BaseButton>
        <!-- Keeps its height with or without a result, so the panel never jumps. -->
        <p v-if="hasFile" class="rs-found" aria-live="polite">
          <template v-if="silences.length">
            {{ silences.length }} silence{{ silences.length === 1 ? '' : 's' }} to trim,
            {{ formatSpan(silenceScan?.silentSeconds ?? 0) }} in all.
            <span v-if="silenceIndex >= 0">Playing {{ silenceIndex + 1 }} of {{ silences.length }}.</span>
          </template>
          <template v-else-if="silenceScan">
            No silence longer than {{ seconds(silenceScan.maxSilenceS) }}.
          </template>
        </p>
      </div>

      <div class="rs-card">
        <span class="rs-caption">Preview silence</span>
        <div class="rs-pair">
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!silences.length"
            title="Select the previous cut and play it" @click="stepSilence(-1)">‹ Hear</BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!silences.length"
            title="Select the next cut and play it" @click="stepSilence(1)">Hear ›</BaseButton>
        </div>
        <p class="rs-note">
          Plays the part that would be cut. If you hear a word, lower
          Threshold.
        </p>
      </div>

      <div class="rs-card">
        <span class="rs-caption">Remove</span>
        <!-- Coral text on the ordinary button, as every destructive action
             here is (markerButtonStyle.test.js) — never a filled one. -->
        <BaseButton color="ghost" :pill="false" block size="md" class="rs-warn"
          :disabled="!silences.length" @click="deleteSilences()">
          <Icon name="close" :size="12" :stroke-width="2.5" />
          <span v-if="silences.length">Trim {{ silences.length }} silence{{ silences.length === 1 ? '' : 's' }}</span>
          <span v-else>Trim silences</span>
        </BaseButton>
        <BaseButton color="ghost" :pill="false" block size="md" class="rs-warn" :disabled="!silences.length"
          title="Trim them and leave a marker at each cut" @click="deleteSilences({ mark: true })">
          <Icon name="markers" :size="13" :stroke-width="2" />
          Trim and mark the cuts
        </BaseButton>
        <p class="rs-note">
          <template v-if="silences.length">Cuts the shaded parts. One Undo puts them all back.</template>
          <template v-else>Find the silences first.</template>
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rs-card { display: flex; flex-direction: column; gap: 8px; }
.rs-caption {
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.rs-sub { font-size: 11px; color: rgba(255, 255, 255, .5); }
.rs-note { font-size: 10.5px; line-height: 1.45; color: rgba(255, 255, 255, .38); }
.rs-found {
  min-height: 2.9em; line-height: 1.45;
  font-family: 'JetBrains Mono', monospace; font-size: 10px;
  color: rgba(255, 180, 84, .75);
}
.rs-warn { --btn-fg: #ff8a80; color: #ff8a80; }
.rs-pair { display: flex; gap: 6px; }
.rs-pair > * { flex: 1; min-width: 0; }

.rs-link {
  padding: 0; background: none; border: none; cursor: pointer;
  font-size: 10.5px; font-weight: 600; color: rgba(255, 255, 255, .42);
}
.rs-link:hover { color: rgba(255, 255, 255, .75); }
.rs-link:disabled { opacity: .4; cursor: default; }
.rs-links { display: flex; justify-content: space-between; gap: 8px; }

.rs-rule { display: flex; align-items: center; gap: 5px; }
.rs-rule .rs-sub { flex: 1; min-width: 0; }
.rs-rule input {
  width: 58px; flex: none; padding: 5px 6px; border-radius: 7px;
  background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .09);
  color: #eaf6f8; font-family: 'JetBrains Mono', monospace; font-size: 11px;
  text-align: right;
}
.rs-rule input:focus { outline: none; border-color: rgba(255, 180, 84, .5); }
.rs-sub--fixed { flex: none !important; width: 62px; }
.rs-range { flex: 1; min-width: 0; accent-color: #ffb454; }
.rs-rule input.rs-range { width: auto; flex: 1; padding: 0; border: none; background: none; }
.rs-num {
  flex: none; min-width: 48px; text-align: right;
  font-family: 'JetBrains Mono', monospace; font-size: 11px; color: rgba(255, 255, 255, .6);
}
.rs-unit { font-size: 10px; color: rgba(255, 255, 255, .38); }
</style>
