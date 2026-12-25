<script setup>
import BaseButton from '../ui/BaseButton.vue'
import { ref } from 'vue'

import { useMarkers } from '../../composables/useMarkers.js'
import { useAutoCue } from '../../composables/useAutoCue.js'
import { formatTimecode, formatSpan } from '../../utils/format.js'
import Icon from '../ui/Icon.vue'
import ExportRangesDialog from './ExportRangesDialog.vue'

/**
 * The markers rail panel — Cool Edit Pro's Cue List, at 280 px.
 *
 * No header: as a rail operation, ContextPanel draws the title block and the
 * back chevron from the registry entry.
 *
 * ⚠ WHAT COOL EDIT'S WINDOW HAS THAT THIS DOES NOT, and why: its list is a
 * dockable window with four sortable columns and six buttons (manual
 * pp. 89–90). Merge and Auto-Play are worth having and are not here — Merge
 * needs multi-select, Auto-Play needs a transport hook — and a four-column
 * sortable table does not fit this rail. `mergeMarkerIds` exists in the
 * editor state and is tested; only the control is missing.
 */
const {
  hasFile, hasSelection, markers, sliceCount, tooManySlices,
  isRange, markerEnd, markerLength,
  addPoint, addRange,
  deleteMarker, clearMarkers, convertToRange, convertToPoint,
  auditionRange, goToMarker, currentMarkerId,
  editingId, draftName, setNameInput, startRename, commitRename, cancelRename,
  exportOpen, openExport, isExporting,
  fileInput, exportLabels, importLabels,
} = useMarkers()

// Auto-Cue is its own composable: the detector it drives is shared with Delete
// Silence, so it does not belong to the marker list.
const {
  settings: phrase, limits: phraseLimits, isDefaultSettings, resetSettings,
  scanning, lastScan, findPhrasesAndMark, trimSelectionToPhrase, findLevels,
  silences, silenceIndex, findSilences, stepSilence, deleteSilences,
} = useAutoCue()

// Collapsed by default (owner, December 2026). The two rules are a detector's
// calibration, not the thing you came here to do, and "Set levels from audio"
// already fills them from the recording — TwistedWave's silence detector does
// the same, analysing on open and keeping its parameters behind an "Expert
// mode" (manual §4.7.1).
const showPhraseSettings = ref(false)

// Auditioning a range is useMarkers().auditionRange — the panel only draws.

</script>

<template>
  <div class="font-['Inter'] pb-4">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div class="mk-card">
        <span class="mk-caption">Add</span>
        <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile" @click="addPoint">
          <Icon name="markers" :size="13" :stroke-width="2" />
          Marker at playhead
          <span class="mk-key">M</span>
        </BaseButton>
        <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasSelection"
          :title="hasSelection ? '' : 'Select some audio first'"
          @click="addRange">
          <Icon name="selectAll" :size="13" :stroke-width="2" />
          Range from selection
        </BaseButton>
        <p class="mk-note">
          A marker names a place. A range names a piece of audio — only ranges
          become files.
        </p>
      </div>

      <!-- The list -->
      <div class="mk-card">
        <div class="flex items-baseline justify-between">
          <span class="mk-caption">
            {{ markers.length }} marker{{ markers.length === 1 ? '' : 's' }}
            <template v-if="sliceCount">· {{ sliceCount }} range{{ sliceCount === 1 ? '' : 's' }}</template>
          </span>
          <button
            v-if="markers.length" type="button" class="mk-link" @click="clearMarkers"
          >Clear all</button>
        </div>

        <p v-if="!markers.length" class="mk-note">
          Nothing marked yet. Drop a marker to note a place, select audio and
          make a range, or find the phrases below.
        </p>

        <ul v-else class="mk-list">
          <!-- ⚠ TWO LINES A ROW. On one line the name shared 280 px with the
               time, the length and three buttons and got 56 px of it — every
               range read "Unna…" or "Chapt…". The name now has the row's
               width less the buttons; time and length sit under it. -->
          <li
            v-for="m in markers" :key="m.id" class="mk-row"
            :class="{ 'is-range': isRange(m), 'is-current': m.id === currentMarkerId }"
            :aria-current="m.id === currentMarkerId ? 'true' : undefined"
          >
            <div class="mk-main">
              <input
                v-if="editingId === m.id"
                :ref="setNameInput"
                v-model="draftName"
                class="mk-name-input" placeholder="Name"
                @blur="commitRename"
                @keydown.enter.prevent="commitRename"
                @keydown.esc.prevent="cancelRename"
              >
              <button
                v-else type="button" class="mk-name" :class="{ 'is-unnamed': !m.name }"
                :title="m.name ? `Rename “${m.name}”` : 'Name this marker'"
                @click="startRename(m)"
              >{{ m.name || 'Unnamed' }}</button>

              <div class="mk-meta">
                <button
                  type="button" class="mk-time"
                  :title="isRange(m) ? 'Select this range' : 'Move the playhead here'"
                  @click="goToMarker(m)"
                >{{ formatTimecode(m.start) }}</button>
                <span v-if="isRange(m)" class="mk-len" :title="`Ends at ${formatTimecode(markerEnd(m))}`">
                  {{ formatSpan(markerLength(m)) }}
                </span>
                <!-- In words. It was a bare ↦ / ↔ glyph, which said nothing
                     until you hovered it. -->
                <button
                  type="button" class="mk-convert"
                  :title="isRange(m) ? 'Keeps the start, drops the end' : 'Runs to the next marker'"
                  @click="isRange(m) ? convertToPoint(m.id) : convertToRange(m.id)"
                >{{ isRange(m) ? 'Make point' : 'Make range' }}</button>
              </div>
            </div>

            <button
              v-if="isRange(m)" type="button" class="mk-play"
              title="Select this range and play it"
              @click="auditionRange(m)"
            >▶</button>

            <button type="button" class="mk-del" title="Delete" @click="deleteMarker(m.id)">
              <Icon name="close" :size="10" :stroke-width="2.5" />
            </button>
          </li>
        </ul>
      </div>

      <div class="mk-card">
        <span class="mk-caption">Export ranges</span>
        <BaseButton color="primary" :pill="false" block size="md" :disabled="sliceCount === 0 || isExporting || tooManySlices"
          :title="tooManySlices ? 'Too many ranges' : ''"
          @click="openExport">
          <Icon name="export" :size="13" :stroke-width="2" />
          <span v-if="sliceCount">Export {{ sliceCount }} range{{ sliceCount === 1 ? '' : 's' }}…</span>
          <span v-else>No ranges to export</span>
        </BaseButton>
        <p class="mk-note">
          One WAV per range, zipped. Names, numbering and which ranges to
          write are all in the list.
        </p>
      </div>

      <!-- ⚠ THE LIST AND ITS EXPORT COME BEFORE THE DETECTORS (December 2026
           review). The panel is taller than the rail, and with Find phrases
           and Silences above it the list — the thing you come back to — was
           a scroll away every time. The detectors are ways of filling it. -->
      <!-- Auto-Cue (manual p. 76), less Find Beats: this product is for voice -->
      <div class="mk-card">
        <div class="flex items-baseline justify-between">
          <span class="mk-caption">Find phrases</span>
          <button
            v-if="!isDefaultSettings" type="button" class="mk-link"
            title="Back to the starting levels"
            @click="resetSettings"
          >Reset</button>
        </div>

        <button
          type="button" class="mk-disclose" :aria-expanded="showPhraseSettings"
          @click="showPhraseSettings = !showPhraseSettings"
        >
          <span class="mk-chev" :class="{ 'is-open': showPhraseSettings }">›</span>
          Settings
          <span v-if="!isDefaultSettings" class="mk-dot" title="Changed from the defaults"></span>
        </button>

        <!-- Cool Edit states each rule as a sentence; so do these two rows. -->
        <template v-if="showPhraseSettings">
        <div class="mk-rule">
          <label class="mk-sub" :for="'mk-sil-db'">Silence is below</label>
          <input
            id="mk-sil-db" v-model.number="phrase.silenceDb" type="number"
            :min="phraseLimits.silenceDb.min" :max="phraseLimits.silenceDb.max" step="1"
          >
          <span class="mk-unit">dB for</span>
          <input
            id="mk-sil-ms" v-model.number="phrase.silenceMs" type="number"
            :min="phraseLimits.silenceMs.min" :max="phraseLimits.silenceMs.max" step="10"
            aria-label="Silence lasts at least, milliseconds"
          >
          <span class="mk-unit">ms</span>
        </div>
        <div class="mk-rule">
          <label class="mk-sub" :for="'mk-val-db'">Audio is above</label>
          <input
            id="mk-val-db" v-model.number="phrase.validDb" type="number"
            :min="phraseLimits.validDb.min" :max="phraseLimits.validDb.max" step="1"
          >
          <span class="mk-unit">dB for</span>
          <input
            id="mk-val-ms" v-model.number="phrase.validMs" type="number"
            :min="phraseLimits.validMs.min" :max="phraseLimits.validMs.max" step="5"
            aria-label="Audio lasts at least, milliseconds"
          >
          <span class="mk-unit">ms</span>
        </div>

        <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || scanning"
          title="Measure this recording and fill both levels in"
          @click="findLevels">
          <Icon name="statistics" :size="13" :stroke-width="2" />
          Set levels from audio
        </BaseButton>
        </template>
        <BaseButton color="primary" :pill="false" block size="md" :disabled="!hasFile || scanning"
          @click="findPhrasesAndMark">
          <Icon name="markers" :size="13" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else>Mark phrases</span>
        </BaseButton>
        <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasSelection || scanning"
          :title="hasSelection ? 'Move the edges in past the silence' : 'Select some audio first'"
          @click="trimSelectionToPhrase">
          <Icon name="selectAll" :size="13" :stroke-width="2" />
          Shrink selection to audio
        </BaseButton>
        <p class="mk-note">
          Marks each run of audio as a range — phrases in a read, hits in a
          loop. Scans the selection, or the whole file when nothing is
          selected.
        </p>
      </div>

      <!-- The silences between those phrases: look before you delete.
           TwistedWave auto-selects what its detector found (manual 4.7); our
           selection is one range, so they are stepped through instead. -->
      <div class="mk-card">
        <span class="mk-caption">Silences</span>
        <BaseButton color="ghost" :pill="false" block size="md" :disabled="!hasFile || scanning"
          @click="findSilences">
          <Icon name="statistics" :size="13" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else>Find silences</span>
        </BaseButton>

        <template v-if="silences.length">
          <p class="mk-found">
            {{ silences.length }} silence{{ silences.length === 1 ? '' : 's' }},
            {{ formatSpan(lastScan?.silentSeconds ?? 0) }} in all
          </p>
          <div class="mk-pair">
            <BaseButton color="ghost" :pill="false" block size="md" @click="stepSilence(-1)">‹ Hear</BaseButton>
            <BaseButton color="ghost" :pill="false" block size="md" @click="stepSilence(1)">Hear ›</BaseButton>
          </div>
          <p v-if="silenceIndex >= 0" class="mk-found">
            Silence {{ silenceIndex + 1 }} of {{ silences.length }}
          </p>
          <BaseButton color="ghost" :pill="false" block size="md" class="mk-warn" @click="deleteSilences()">
            <Icon name="close" :size="12" :stroke-width="2.5" />
            Delete them
          </BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" class="mk-warn" @click="deleteSilences({ mark: true })">
            <Icon name="markers" :size="13" :stroke-width="2" />
            Delete and mark the cuts
          </BaseButton>
        </template>
        <p class="mk-note">
          Listen to a few before deleting — a level set too high eats the ends
          of words.
        </p>
      </div>

      <div class="mk-card">
        <span class="mk-caption">Label file</span>
        <div class="flex gap-2">
          <BaseButton color="ghost" :pill="false" block size="md" class="flex-1 justify-center" @click="fileInput.click()">
            Import
          </BaseButton>
          <BaseButton color="ghost" :pill="false" block size="md" class="flex-1 justify-center" :disabled="!markers.length" @click="exportLabels">Export</BaseButton>
        </div>
        <p class="mk-note">
          Audacity label format — readable by Audacity and most transcription
          tools. Import adds to the markers already here.
        </p>
        <input
          ref="fileInput" type="file" accept=".txt,.tsv,text/plain"
          class="hidden" @change="importLabels"
        >
      </div>
    </div>

    <ExportRangesDialog v-if="exportOpen" />
  </div>
</template>

<style scoped>
.mk-card { display: flex; flex-direction: column; gap: 8px; }
.mk-caption {
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.mk-sub { font-size: 11px; color: rgba(255, 255, 255, .5); }
.mk-note { font-size: 10.5px; line-height: 1.45; color: rgba(255, 255, 255, .38); }
.mk-link {
  padding: 0; background: none; border: none; cursor: pointer;
  font-size: 10.5px; font-weight: 600; color: rgba(255, 255, 255, .42);
}
.mk-link:hover { color: #ff8a80; }

 /* ⚠ THESE DID NOT READ AS BUTTONS (owner, December 2026). At a 3 % fill and
    a 7 % hairline on a dark panel they were tinted ROWS, and a column of them
    read as a list — the accent only arrived on hover, by which point you had
    already guessed. They are now raised: a gradient, a visible edge, a top
    highlight and a shadow, which is what the rest of the app's chrome buttons
    do, and they press. */

.mk-disclose {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 0; background: none; border: none; cursor: pointer;
  font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
  color: rgba(255, 255, 255, .42);
}
.mk-disclose:hover { color: rgba(255, 255, 255, .62); }
.mk-chev { display: inline-block; transition: transform .14s ease; font-size: 13px; line-height: 1; }
.mk-chev.is-open { transform: rotate(90deg); }
.mk-dot { width: 5px; height: 5px; border-radius: 50%; background: #ffb454; }

.mk-play {
  flex-shrink: 0; width: 24px; height: 24px; padding: 0; border-radius: 5px;
  background: rgba(255, 255, 255, .05); border: none; cursor: pointer;
  font-size: 8px; line-height: 1.2; color: rgba(255, 255, 255, .55);
}
.mk-play:hover { background: rgba(93, 240, 176, .22); color: #5df0b0; }
.mk-key {
  margin-left: auto; padding: 1px 5px; border-radius: 4px;
  background: rgba(255, 255, 255, .07);
  font-family: 'JetBrains Mono', monospace; font-size: 9.5px;
  color: rgba(255, 255, 255, .45);
}

.mk-pair { display: flex; gap: 6px; }

.mk-found {
  font-family: 'JetBrains Mono', monospace; font-size: 10px;
  color: rgba(255, 180, 84, .75);
}

.mk-field { display: flex; align-items: center; gap: 8px; }
/* The detector's rule, read as a sentence: label, number, unit, number, unit.
   The label takes the slack so both rows' fields line up. */
.mk-rule { display: flex; align-items: center; gap: 5px; }
.mk-rule .mk-sub { flex: 1; min-width: 0; }
.mk-rule input {
  width: 46px; flex: none; padding: 5px 6px; border-radius: 7px;
  background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .09);
  color: #eaf6f8; font-family: 'JetBrains Mono', monospace; font-size: 11px;
  text-align: right;
}
.mk-rule input:focus { outline: none; border-color: rgba(255, 180, 84, .5); }
.mk-unit { font-size: 10px; color: rgba(255, 255, 255, .38); }
.mk-num {
  min-width: 20px; text-align: right;
  font-family: 'JetBrains Mono', monospace; color: rgba(255, 255, 255, .6);
}
.mk-range { flex: 1; min-width: 0; accent-color: #ffb454; }
.mk-field input {
  flex: 1; min-width: 0; padding: 6px 8px; border-radius: 8px;
  background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .09);
  color: #eaf6f8; font-size: 11.5px;
}
.mk-field input:focus { outline: none; border-color: rgba(255, 180, 84, .5); }

.mk-list {
  display: flex; flex-direction: column; gap: 3px;
  max-height: 340px; overflow-y: auto; margin: 0 -4px; padding: 0 4px;
}
.mk-row {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 7px; border-radius: 8px; border: 1px solid transparent;
}
.mk-row:hover { background: rgba(255, 255, 255, .04); }
/* The marker the playhead is in: an amber bar down its left edge. */
.mk-row.is-current { box-shadow: inset 2px 0 0 #ffb454; }
.mk-row.is-current .mk-name:not(.is-unnamed) { color: #eaf6f8; }
/* A range is tinted, as its band on the waveform is — the two read as the
   same object seen twice. */
.mk-row.is-range {
  background: rgba(255, 180, 84, .06); border-color: rgba(255, 180, 84, .22);
}

.mk-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.mk-meta { display: flex; align-items: baseline; gap: 8px; padding: 0 4px; }
.mk-time {
  flex-shrink: 0; padding: 0; background: none; border: none; cursor: pointer;
  font-family: 'JetBrains Mono', monospace; font-size: 10.5px; color: #ffb454;
}
.mk-time:hover { text-decoration: underline; }

.mk-name, .mk-name-input {
  width: 100%; min-width: 0; text-align: left; padding: 2px 4px; border-radius: 5px;
  background: transparent; border: 1px solid transparent;
  font-family: inherit; font-size: 11.5px; color: #eaf6f8;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mk-name { cursor: text; }
.mk-name:hover { background: rgba(255, 255, 255, .05); }
.mk-row:not(:hover) .mk-name { color: rgba(234, 246, 248, .75); }
/* A placeholder, not a name: dimmer, so named rows stand out in a long list. */
.mk-name.is-unnamed, .mk-row:not(:hover) .mk-name.is-unnamed { color: rgba(234, 246, 248, .4); }
.mk-name-input { border-color: rgba(255, 180, 84, .5); outline: none; }

.mk-len {
  flex-shrink: 0; font-family: 'JetBrains Mono', monospace; font-size: 9.5px;
  color: rgba(255, 180, 84, .75);
}

.mk-convert {
  margin-left: auto; padding: 0; background: none; border: none; cursor: pointer;
  font-size: 9.5px; font-weight: 600; white-space: nowrap; color: rgba(255, 255, 255, .42);
}
.mk-convert:hover { color: #ffb454; text-decoration: underline; }

/* ⚠ IT USED TO BE opacity: 0 UNTIL THE ROW WAS HOVERED, which made deleting
   one marker a thing you had to already know about — and on a touch screen,
   where there is no hover, made it unreachable altogether. It is the only
   per-marker delete there is, so it is always drawn. */
.mk-del {
  flex-shrink: 0; display: flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; border-radius: 5px;
  background: rgba(255, 255, 255, .05); border: none; cursor: pointer;
  color: rgba(255, 255, 255, .45);
  transition: background-color .12s ease, color .12s ease;
}
.mk-del:hover { background: rgba(255, 138, 128, .22); color: #ff8a80; }
/* The app's own BaseButton does the look: ghost for the quiet rows, primary
   (its cyan fill) for the one that does the work in a card, and a destructive
   one is the ordinary button with coral TEXT, as "Discard for good" is
   (EmptyState's .try-own.danger). Only layout lives here. (owner, December
   2026: these were a hand-rolled gradient with a coloured outline, in three
   colours, a style used nowhere else — and a copied hex is how that drifts
   again, so the component is the source now.) */
.mk-warn { --btn-fg: #ff8a80; color: #ff8a80; }
.mk-pair > * { flex: 1; min-width: 0; }
</style>
