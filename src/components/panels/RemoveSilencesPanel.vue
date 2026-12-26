<script setup>
import { ref } from 'vue'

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
 * What stays shared is the DETECTOR and its settings (`phraseSettings`), so
 * the phrases Markers marks and the silences this removes are one calibration.
 * The composable scans, steps and deletes; this only draws.
 */
const {
  hasFile, settings, limits, isDefaultSettings, resetSettings,
  scanning, lastScan, findLevels,
  silences, silenceIndex, findSilences, stepSilence, deleteSilences, showOnWaveform,
} = useAutoCue()

// While this panel is open the waveform shades each found silence, so what
// Delete would take can be seen before it is taken.
showOnWaveform()

// Collapsed by default, as the Beat Slicer's: the levels are a calibration,
// and "Set levels from audio" fills them from the recording.
const showSettings = ref(false)
</script>

<template>
  <div class="font-['Inter'] pb-4">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div class="rs-card">
        <!-- The primary button is the next step: Find, then Delete. -->
        <BaseButton :color="silences.length ? 'ghost' : 'primary'" :pill="false" block size="md"
          :disabled="!hasFile || scanning" @click="findSilences">
          <Icon name="search" :size="13" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else-if="silences.length">Find again</span>
          <span v-else>Find silences</span>
        </BaseButton>
        <p class="rs-note">
          Finds every pause in the selection, or in the whole file when
          nothing is selected, and shades each one on the waveform. Nothing
          is deleted until you say so.
        </p>
        <!-- Keeps its height with or without a result, so the panel never jumps. -->
        <p v-if="hasFile" class="rs-found" aria-live="polite">
          <template v-if="silences.length">
            {{ silences.length }} silence{{ silences.length === 1 ? '' : 's' }},
            {{ formatSpan(lastScan?.silentSeconds ?? 0) }} in all.
            <span v-if="silenceIndex >= 0">Playing {{ silenceIndex + 1 }} of {{ silences.length }}.</span>
          </template>
        </p>
      </div>

      <div class="rs-card">
        <button
          type="button" class="rs-disclose" :aria-expanded="showSettings"
          @click="showSettings = !showSettings"
        >
          <span class="rs-chev" :class="{ 'is-open': showSettings }">›</span>
          Settings
          <span v-if="!isDefaultSettings" class="rs-dot" title="Changed from the defaults"></span>
        </button>

        <template v-if="showSettings">
          <div class="rs-rule">
            <label class="rs-sub" for="rs-sil-db">Silence is below</label>
            <input
              id="rs-sil-db" v-model.number="settings.silenceDb" type="number"
              :min="limits.silenceDb.min" :max="limits.silenceDb.max" step="1"
            >
            <span class="rs-unit">dB for</span>
            <input
              id="rs-sil-ms" v-model.number="settings.silenceMs" type="number"
              :min="limits.silenceMs.min" :max="limits.silenceMs.max" step="10"
              aria-label="Silence lasts at least, milliseconds"
            >
            <span class="rs-unit">ms</span>
          </div>
          <div class="rs-rule">
            <label class="rs-sub" for="rs-val-db">Audio is above</label>
            <input
              id="rs-val-db" v-model.number="settings.validDb" type="number"
              :min="limits.validDb.min" :max="limits.validDb.max" step="1"
            >
            <span class="rs-unit">dB for</span>
            <input
              id="rs-val-ms" v-model.number="settings.validMs" type="number"
              :min="limits.validMs.min" :max="limits.validMs.max" step="5"
              aria-label="Audio lasts at least, milliseconds"
            >
            <span class="rs-unit">ms</span>
          </div>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || scanning"
            title="Measure this recording and fill both levels in" @click="findLevels">
            <Icon name="statistics" :size="13" :stroke-width="2" />
            Set levels from audio
          </BaseButton>
          <button
            v-if="!isDefaultSettings" type="button" class="rs-link" @click="resetSettings"
          >Reset to defaults</button>
          <p class="rs-note">
            Shared with Mark phrases in Markers. Change a level, then Find
            again.
          </p>
        </template>
      </div>

      <div class="rs-card">
        <span class="rs-caption">Check them</span>
        <div class="rs-pair">
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!silences.length"
            title="Select the previous silence and play it" @click="stepSilence(-1)">‹ Hear</BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" :disabled="!silences.length"
            title="Select the next silence and play it" @click="stepSilence(1)">Hear ›</BaseButton>
        </div>
        <p class="rs-note">
          Listen to a few before deleting. A level set too high eats the ends
          of words.
        </p>
      </div>

      <div class="rs-card">
        <span class="rs-caption">Remove</span>
        <!-- Coral text on the ordinary button, as every destructive action
             here is (markerButtonStyle.test.js) — never a filled one. -->
        <BaseButton color="ghost" :pill="false" block size="md" class="rs-warn"
          :disabled="!silences.length" @click="deleteSilences()">
          <Icon name="close" :size="12" :stroke-width="2.5" />
          <span v-if="silences.length">Delete {{ silences.length }} silence{{ silences.length === 1 ? '' : 's' }}</span>
          <span v-else>Delete silences</span>
        </BaseButton>
        <BaseButton color="ghost" :pill="false" block size="md" class="rs-warn" :disabled="!silences.length"
          title="Delete them and leave a marker at each cut" @click="deleteSilences({ mark: true })">
          <Icon name="markers" :size="13" :stroke-width="2" />
          Delete and mark the cuts
        </BaseButton>
        <p class="rs-note">
          <template v-if="silences.length">One Undo puts them all back.</template>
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

.rs-disclose {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 0; background: none; border: none; cursor: pointer;
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.rs-disclose:hover { color: rgba(255, 255, 255, .62); }
.rs-chev { display: inline-block; transition: transform .14s ease; font-size: 13px; line-height: 1; }
.rs-chev.is-open { transform: rotate(90deg); }
.rs-dot { width: 5px; height: 5px; border-radius: 50%; background: #ffb454; }
.rs-link {
  align-self: flex-start; padding: 0; background: none; border: none; cursor: pointer;
  font-size: 10.5px; font-weight: 600; color: rgba(255, 255, 255, .42);
}
.rs-link:hover { color: #ff8a80; }

.rs-rule { display: flex; align-items: center; gap: 5px; }
.rs-rule .rs-sub { flex: 1; min-width: 0; }
.rs-rule input {
  width: 46px; flex: none; padding: 5px 6px; border-radius: 7px;
  background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .09);
  color: #eaf6f8; font-family: 'JetBrains Mono', monospace; font-size: 11px;
  text-align: right;
}
.rs-rule input:focus { outline: none; border-color: rgba(255, 180, 84, .5); }
.rs-unit { font-size: 10px; color: rgba(255, 255, 255, .38); }
</style>
