<script setup>
import { ref } from 'vue'

import { useMarkers } from '../../composables/useMarkers.js'
import { useAutoCue } from '../../composables/useAutoCue.js'
import { formatTimecode, formatSpan } from '../../utils/format.js'
import ApplyAction from '../ui/ApplyAction.vue'
import Icon from '../ui/Icon.vue'
import ExportRangesDialog from './ExportRangesDialog.vue'
import { requestTogglePlayback } from '../../ui/transportBus.js'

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
  prefix, seqStart,
  addPoint, addRange,
  deleteMarker, clearMarkers, convertToRange, convertToPoint,
  setPlayhead, setSelection,
  editingId, draftName, setNameInput, startRename, commitRename, cancelRename,
  splitAtMarkers,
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

/**
 * Select a range and play it.
 *
 * ⚠ NO NEW TRANSPORT PATH: Play already starts at the selection, so
 * auditioning is select-then-play and nothing here knows about playback.
 * TwistedWave's clip list has the same per-row play button (manual §4.12).
 */
function auditionRange(m) {
  if (!isRange(m)) return
  setSelection(m.start, m.end)
  requestTogglePlayback()
}

</script>

<template>
  <div class="font-['Inter'] pb-4">
    <!-- Header lives in ContextPanel, which renders it from the registry entry -->
    <div class="p-4 flex flex-col gap-4">
      <div class="mk-card">
        <span class="mk-caption">Add</span>
        <button type="button" class="mk-action" :disabled="!hasFile" @click="addPoint">
          <Icon name="markers" :size="13" :stroke-width="2" />
          Marker at playhead
          <span class="mk-key">M</span>
        </button>
        <button
          type="button" class="mk-action"
          :disabled="!hasSelection"
          :title="hasSelection ? '' : 'Select some audio first'"
          @click="addRange"
        >
          <Icon name="selectAll" :size="13" :stroke-width="2" />
          Range from selection
        </button>
        <p class="mk-note">
          A marker names a place. A range names a piece of audio — only ranges
          become files.
        </p>
      </div>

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

        <button
          type="button" class="mk-action" :disabled="!hasFile || scanning"
          title="Measure this recording and fill both levels in"
          @click="findLevels"
        >
          <Icon name="statistics" :size="13" :stroke-width="2" />
          Set levels from audio
        </button>
        </template>
        <button
          type="button" class="mk-action is-go" :disabled="!hasFile || scanning"
          @click="findPhrasesAndMark"
        >
          <Icon name="markers" :size="13" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else>Mark phrases</span>
        </button>
        <button
          type="button" class="mk-action"
          :disabled="!hasSelection || scanning"
          :title="hasSelection ? 'Move the edges in past the silence' : 'Select some audio first'"
          @click="trimSelectionToPhrase"
        >
          <Icon name="selectAll" :size="13" :stroke-width="2" />
          Shrink selection to audio
        </button>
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
        <button
          type="button" class="mk-action" :disabled="!hasFile || scanning"
          @click="findSilences"
        >
          <Icon name="statistics" :size="13" :stroke-width="2" />
          <span v-if="scanning">Scanning…</span>
          <span v-else>Find silences</span>
        </button>

        <template v-if="silences.length">
          <p class="mk-found">
            {{ silences.length }} silence{{ silences.length === 1 ? '' : 's' }},
            {{ formatSpan(lastScan?.silentSeconds ?? 0) }} in all
          </p>
          <div class="mk-pair">
            <button type="button" class="mk-action" @click="stepSilence(-1)">‹ Hear</button>
            <button type="button" class="mk-action" @click="stepSilence(1)">Hear ›</button>
          </div>
          <p v-if="silenceIndex >= 0" class="mk-found">
            Playing silence {{ silenceIndex + 1 }} of {{ silences.length }} — press Play
          </p>
          <button type="button" class="mk-action is-warn" @click="deleteSilences()">
            <Icon name="close" :size="12" :stroke-width="2.5" />
            Delete them
          </button>
          <button type="button" class="mk-action is-warn" @click="deleteSilences({ mark: true })">
            <Icon name="markers" :size="13" :stroke-width="2" />
            Delete and mark the cuts
          </button>
        </template>
        <p class="mk-note">
          Listen to a few before deleting — a level set too high eats the ends
          of words.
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
          Nothing marked yet. Drop a marker to note a place, or select audio
          and make a range to cut or export it later.
        </p>

        <ul v-else class="mk-list">
          <li v-for="m in markers" :key="m.id" class="mk-row" :class="{ 'is-range': isRange(m) }">
            <button
              type="button" class="mk-time" title="Move the playhead here"
              @click="setPlayhead(m.start)"
            >{{ formatTimecode(m.start) }}</button>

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
              v-else type="button" class="mk-name"
              :title="m.name ? 'Rename' : 'Name this marker'"
              @click="startRename(m)"
            >{{ m.name || 'Unnamed' }}</button>

            <span v-if="isRange(m)" class="mk-len" :title="`Ends at ${formatTimecode(markerEnd(m))}`">
              {{ formatSpan(markerLength(m)) }}
            </span>

            <button
              v-if="isRange(m)" type="button" class="mk-play"
              title="Select this range and play it"
              @click="auditionRange(m)"
            >▶</button>

            <button
              type="button" class="mk-convert"
              :title="isRange(m) ? 'Make Point — keeps the start' : 'Make Range — runs to the next marker'"
              @click="isRange(m) ? convertToPoint(m.id) : convertToRange(m.id)"
            >{{ isRange(m) ? '↦' : '↔' }}</button>

            <button type="button" class="mk-del" title="Delete" @click="deleteMarker(m.id)">
              <Icon name="close" :size="10" :stroke-width="2.5" />
            </button>
          </li>
        </ul>
      </div>

      <!-- Acting on them -->
      <div class="mk-card">
        <span class="mk-caption">Use them</span>
        <ApplyAction
          :met="markers.length > 0"
          message="Add a marker to split at"
          label="Split at markers"
          icon="split"
          @apply="splitAtMarkers"
        />
        <p class="mk-note">Cuts the timeline at every marker, without exporting.</p>
      </div>

      <div class="mk-card">
        <span class="mk-caption">Export ranges</span>
        <div class="mk-field">
          <label class="mk-sub" for="mk-prefix">Name</label>
          <input id="mk-prefix" v-model="prefix" type="text" spellcheck="false">
        </div>
        <div class="mk-field">
          <label class="mk-sub" for="mk-seq">Start at</label>
          <input id="mk-seq" v-model.number="seqStart" type="number" min="0" step="1">
        </div>
        <button
          type="button" class="mk-action is-go"
          :disabled="sliceCount === 0 || isExporting || tooManySlices"
          :title="tooManySlices ? 'Too many ranges' : ''"
          @click="openExport"
        >
          <Icon name="export" :size="13" :stroke-width="2" />
          <span v-if="sliceCount">Export {{ sliceCount }} range{{ sliceCount === 1 ? '' : 's' }}…</span>
          <span v-else>No ranges to export</span>
        </button>
        <p class="mk-note">
          One WAV per range, zipped, numbered from the name. You get the list
          to check and edit first.
        </p>
      </div>

      <div class="mk-card">
        <span class="mk-caption">Label file</span>
        <div class="flex gap-2">
          <button type="button" class="mk-action flex-1 justify-center" @click="fileInput.click()">
            Import
          </button>
          <button
            type="button" class="mk-action flex-1 justify-center"
            :disabled="!markers.length" @click="exportLabels"
          >Export</button>
        </div>
        <p class="mk-note">
          Audacity label format — readable by Audacity and most transcription
          tools.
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
.mk-action {
  display: flex; align-items: center; gap: 9px; width: 100%;
  padding: 10px 13px; border-radius: 10px;
  background: linear-gradient(rgba(255, 255, 255, .11), rgba(255, 255, 255, .055));
  border: 1px solid rgba(255, 255, 255, .17);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .09), 0 1px 2px rgba(0, 0, 0, .3);
  color: #f2fbfc; font-size: 12px; font-weight: 600; cursor: pointer;
  transition: background .15s ease, border-color .15s ease, transform .06s ease;
}
.mk-action:hover:not(:disabled) {
  background: linear-gradient(rgba(255, 180, 84, .22), rgba(255, 180, 84, .1));
  border-color: rgba(255, 180, 84, .55);
}
.mk-action:active:not(:disabled) { transform: translateY(1px); }
/* The one that does the work in each card is filled, so a card has an obvious
   primary rather than three equal rows. */
.mk-action.is-go {
  background: linear-gradient(rgba(93, 240, 176, .3), rgba(93, 240, 176, .17));
  border-color: rgba(93, 240, 176, .55);
  color: #eafff6;
}
.mk-action.is-go:hover:not(:disabled) {
  background: linear-gradient(rgba(93, 240, 176, .4), rgba(93, 240, 176, .24));
  border-color: rgba(93, 240, 176, .75);
}
.mk-action:disabled { opacity: .38; cursor: default; box-shadow: none; }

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
  flex-shrink: 0; width: 20px; padding: 1px 0; border-radius: 5px;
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
.mk-pair .mk-action { flex: 1; min-width: 0; justify-content: center; padding: 8px 6px; font-size: 11.5px; }
.mk-found {
  font-family: 'JetBrains Mono', monospace; font-size: 10px;
  color: rgba(255, 180, 84, .75);
}
.mk-action.is-warn {
  background: linear-gradient(rgba(255, 138, 128, .2), rgba(255, 138, 128, .1));
  border-color: rgba(255, 138, 128, .42);
  color: #ffe2de;
}
.mk-action.is-warn:hover:not(:disabled) {
  background: linear-gradient(rgba(255, 138, 128, .3), rgba(255, 138, 128, .16));
  border-color: rgba(255, 138, 128, .65);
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
  max-height: 240px; overflow-y: auto; margin: 0 -4px; padding: 0 4px;
}
.mk-row {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 7px; border-radius: 8px; border: 1px solid transparent;
}
.mk-row:hover { background: rgba(255, 255, 255, .04); }
/* A range is tinted, as its band on the waveform is — the two read as the
   same object seen twice. */
.mk-row.is-range {
  background: rgba(255, 180, 84, .06); border-color: rgba(255, 180, 84, .22);
}

.mk-time {
  flex-shrink: 0; padding: 0; background: none; border: none; cursor: pointer;
  font-family: 'JetBrains Mono', monospace; font-size: 10.5px; color: #ffb454;
}
.mk-time:hover { text-decoration: underline; }

.mk-name, .mk-name-input {
  flex: 1; min-width: 0; text-align: left; padding: 2px 4px; border-radius: 5px;
  background: transparent; border: 1px solid transparent;
  font-family: inherit; font-size: 11.5px; color: #eaf6f8;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mk-name { cursor: text; }
.mk-name:hover { background: rgba(255, 255, 255, .05); }
.mk-row:not(:hover) .mk-name { color: rgba(234, 246, 248, .75); }
.mk-name-input { border-color: rgba(255, 180, 84, .5); outline: none; }

.mk-len {
  flex-shrink: 0; font-family: 'JetBrains Mono', monospace; font-size: 9.5px;
  color: rgba(255, 180, 84, .75);
}

.mk-convert {
  flex-shrink: 0; width: 20px; padding: 1px 0; border-radius: 5px;
  background: rgba(255, 255, 255, .05); border: none; cursor: pointer;
  font-size: 11px; line-height: 1.2; color: rgba(255, 255, 255, .55);
}
.mk-convert:hover { background: rgba(255, 180, 84, .2); color: #ffb454; }

/* ⚠ IT USED TO BE opacity: 0 UNTIL THE ROW WAS HOVERED, which made deleting
   one marker a thing you had to already know about — and on a touch screen,
   where there is no hover, made it unreachable altogether. It is the only
   per-marker delete there is, so it is always drawn. */
.mk-del {
  flex-shrink: 0; display: flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; border-radius: 5px;
  background: rgba(255, 255, 255, .05); border: none; cursor: pointer;
  color: rgba(255, 255, 255, .45);
  transition: background-color .12s ease, color .12s ease;
}
.mk-del:hover { background: rgba(255, 138, 128, .22); color: #ff8a80; }
</style>
