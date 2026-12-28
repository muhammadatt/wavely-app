<script setup>
import { useStatistics } from '../../../composables/useStatistics.js'
import { COMPARE_OPTIONS } from '../../../audio/statisticsCompare.js'
import FloatingWindow from '../FloatingWindow.vue'
import MonoAsStereoSwitch from './MonoAsStereoSwitch.vue'
import StatisticsCard from './StatisticsCard.vue'
import StatisticsGoTo from './StatisticsGoTo.vue'

/**
 * The Statistics window: what the selection, or the whole file, measures.
 *
 * An instrument like the Spectrum Analyzer, so no ON/BYPASS and no Apply. The
 * measurement and everything said about it are useStatistics'; the window
 * draws them. While a new reading is on its way the old figures stay, dimmed.
 */
defineProps({ z: { type: Number, default: 500 } })

const {
  whole, measurement, measuring, isMono,
  compareWith, setCompareWith, compareNote,
  headline, rows, channels, clipped, silenceNote, goTo, copyText,
} = useStatistics()
</script>

<template>
  <FloatingWindow
    window-id="statistics"
    :z="z"
    :width="700"
    accent="#3fd0de"
    design="modula"
    brand-lead="STATISTICS"
    :show-engage="false"
  >
    <div class="st-face">
      <div class="st-head">
        <span class="m-caption">{{ whole ? 'Whole file' : 'Selection' }}</span>
        <span class="st-status" role="status">{{ measuring ? 'Measuring…' : !measurement ? 'No audio to measure' : '' }}</span>
        <MonoAsStereoSwitch v-if="isMono" color="var(--m-second)" />
        <!-- Secondary on purpose: the window measures, whoever it is for. -->
        <label class="st-compare" data-help="compare" title="Set the figures beside a delivery target">
          <span>Compare with</span>
          <select
            class="st-select" :class="{ 'is-on': compareWith !== 'off' }"
            :value="compareWith" @change="setCompareWith($event.target.value)"
          >
            <option v-for="o in COMPARE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </label>
        <button
          type="button" class="st-copy" data-help="copy" title="Copy these figures as plain text"
          :disabled="!measurement || measuring" @click="copyText"
        >Copy as text</button>
      </div>

      <div class="st-cards" :class="{ 'is-stale': measuring }">
        <StatisticsCard v-bind="headline.lufs" data-help="lufs" />
        <StatisticsCard v-bind="headline.peak" data-help="peak" :busy="measuring" @go-to="goTo" />
        <StatisticsCard v-bind="headline.noise" data-help="noise" :busy="measuring" @go-to="goTo" />
        <StatisticsCard v-bind="headline.average" data-help="average" />
      </div>

      <p v-if="compareNote" class="st-note">{{ compareNote }}</p>

      <div v-if="measurement" class="st-well" :class="{ 'is-stale': measuring }" data-help="channels">
        <table class="st-table">
          <thead>
            <tr>
              <th scope="col"><span class="st-sr">Measurement</span></th>
              <th v-for="name in channels" :key="name" scope="col">{{ name }}</th>
              <th scope="col"><span class="st-sr">Unit</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.label">
              <th scope="row">{{ r.label }}</th>
              <td v-for="(cell, i) in r.cells" :key="i">{{ cell }}</td>
              <td class="st-cell-unit">{{ r.unit }}</td>
            </tr>
            <tr v-if="clipped" data-help="clipped" :class="{ 'is-clipped': clipped.any }">
              <th scope="row">Possibly clipped samples</th>
              <td v-for="(cell, i) in clipped.cells" :key="i">{{ cell }}</td>
              <td class="st-cell-unit">
                <StatisticsGoTo
                  v-if="clipped.any"
                  :disabled="measuring"
                  label="Go to the first possibly clipped sample"
                  @click="goTo(clipped.atS)"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="silenceNote" class="st-note">{{ silenceNote }}</p>
    </div>
  </FloatingWindow>
</template>

<style scoped>
.st-face {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.st-head {
  display: flex;
  align-items: center;
  gap: 12px;
}
.st-status {
  margin-right: auto;
  font: 600 10px/1 var(--m-font-ui);
  color: var(--m-ink-3);
}
.st-compare {
  display: flex;
  align-items: center;
  gap: 6px;
  font: 500 10.5px/1 var(--m-font-ui);
  color: var(--m-ink-4);
}
.st-select {
  height: 24px;
  padding: 0 22px 0 8px;
  border: 0;
  border-radius: 6px;
  appearance: none;
  background: rgba(0, 0, 0, .22)
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 5'%3E%3Cpath d='M1 1l3 3 3-3' fill='none' stroke='%23a0a8b0' stroke-width='1.3'/%3E%3C/svg%3E")
    no-repeat right 8px center / 8px 5px;
  font: 600 10.5px/1 var(--m-font-ui);
  color: var(--m-ink-3);
  cursor: pointer;
}
.st-select:hover { color: var(--m-ink); }
.st-select.is-on { color: var(--m-second); }
.st-select:focus-visible { outline: 2px solid var(--m-second); outline-offset: 1px; }
.st-select option { background: #1a1c20; color: #eaf6f8; }
.st-copy {
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: rgba(255, 255, 255, .07);
  font: 600 10.5px/1 var(--m-font-ui);
  color: var(--m-ink-2);
  white-space: nowrap;
  cursor: pointer;
}
.st-copy:hover:not(:disabled) { background: rgba(255, 255, 255, .13); }
.st-copy:focus-visible { outline: 2px solid var(--m-second); outline-offset: 1px; }
.st-copy:disabled { cursor: default; opacity: .5; }
.is-stale { opacity: .5; }

/* ── The four headline figures ── */
.st-cards {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
}
/* ── Per channel ── */
.st-well {
  padding: 6px 14px 8px;
  border-radius: 10px;
  background: var(--m-well);
  box-shadow: var(--m-shadow-well);
}
.st-table {
  width: 100%;
  border-collapse: collapse;
}
.st-table th,
.st-table td {
  height: 26px;
  padding: 0;
  text-align: right;
}
.st-table thead th {
  font: 600 10px/1 var(--m-font-ui);
  color: var(--m-ink-4);
}
.st-table tbody tr { border-top: 1px solid rgba(255, 255, 255, .05); }
.st-table tbody th {
  text-align: left;
  font: 500 11.5px/1 var(--m-font-ui);
  color: var(--m-ink-2);
}
.st-table td {
  width: 96px;
  font: 600 12px/1 var(--m-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--m-ink);
}
.st-table .st-cell-unit {
  width: 58px;
  font: 500 10px/1 var(--m-font-ui);
  color: var(--m-ink-4);
}
.st-table .is-clipped th,
.st-table .is-clipped td { color: #ffb094; }

.st-note {
  margin: 0;
  text-align: center;
  font: 500 10.5px/1.4 var(--m-font-ui);
  color: var(--m-ink-3);
}
.st-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
