<script setup>
/**
 * Satin De-Esser — Modula, laid out after the SSL DeEss.
 *
 * The chain runs Duck → EQ → Air → [Reso] → Soften. Duck turns the whole "s"
 * down with its shape intact; EQ cuts the top of what the duck left (its
 * detector hears the ducked signal); Shape picks that cut; Air puts back a few
 * dB of top after it, on Air Boost's curve, on the vowels only (Air Mode is
 * PINNED to VOICED and off the panel); Soften turns the band above 500 Hz down
 * for a few ms on sudden onsets, out of the chain at 0. Reso is off the panel
 * at 0. Context, Rotator, Release and vowel release are pinned (see
 * useDeEsser.js).
 *
 * TOP: the frequency strip — the input's spectrum, the cut's RANGE (static:
 * the most the EQ may take, then the Air lift), and the two corners as
 * handles: CUT (Band, where the EQ cuts) hung from the top and
 * LISTEN (Detect, where the detector listens) standing on the bottom. Two
 * handles, not linked — see DeEsserBandStrip.
 * MIDDLE: the controls in four groups — DE-ESS (Duck, EQ, Shape), PROTECT
 * (Guard), AIR (HF Restore, AUTO) and SOFTEN (Transient Softener). The T/K/P
 * burst treatment that sat beside Soften moved to the Plosive Tamer.
 * BOTTOM: the reduction split into Duck · EQ · Soften, over the activity scope
 * (the waveform, shaded full height wherever it de-essed). That is where
 * "when" lives; the strip only says "where and how far".
 * DELTA sits in the header and never reaches the apply path.
 *
 * MODE (December 2026; shown as CLASSIC / NATURAL, NATURAL ships): DYNAMIC is the above. EVENT gives each "s" ONE gain,
 * decided with lookahead (dsp/eventDeEsser.js), so it keeps its shape and tone;
 * the Amount and Split then drive EVENT's own decision (Amount lowers its
 * threshold as DYNAMIC's does — no Threshold knob, owner), and the readout shows EVENT's cut. EVENT plays EVENT_LOOKAHEAD_MS late.
 * ADVANCED (December 2026): Sensitivity, dB on the threshold Amount sets in
 * either mode, acting only while AUTO is off (AUTO lit = ADVANCED off). It is
 * the amber handle on the THR meter beside the display, in 01 DETECT (DeEsserDetMeter, as
 * FabFilter Pro-DS puts its threshold beside the waveform), against the
 * detector's own reading; dragging it takes over from AUTO. It was a knob in
 * its own DETECT panel, a stem meter, a line on the spectrum, then a line over
 * a scrolling THRESHOLD view of the detector's level, which the REDUCTION
 * waveform replaced as the more familiar picture (owner, December 2026).
 */
import { computed, ref } from 'vue'
import { useDeEsser } from '../../composables/useDeEsser.js'
import {
  AIR_MAKEUP_MAX_DB,
  DETECT_HZ_MIN, DETECT_HZ_MAX, DETECT_HI_MIN, DETECT_HI_MAX, DETECT_MIN_RATIO,
} from '../../audio/deEsserProcessor.js'
import {
  DE_ESSER_DEFAULTS, DE_ESSER_AMOUNT_DEFAULT as AMOUNT_DEFAULT, DE_ESSER_SPLIT_DEFAULT as SPLIT_DEFAULT, SENSITIVITY_MAX_DB,
} from '../../audio/deEsserParams.js'
import { EVENT_LOOKAHEAD_MS } from '../../audio/dsp/eventDeEsser.js'
import ModulaSegmented from '../modula/ModulaSegmented.vue'
import ModulaKnob from '../modula/ModulaKnob.vue'
import ModulaFillSlider from '../modula/ModulaFillSlider.vue'
import LevelMeter from '../meters/LevelMeter.vue'
import DeEsserBandStrip from './DeEsserBandStrip.vue'
import DeviceField from '../knobs/DeviceField.vue'
import DeEsserDetMeter from '../meters/DeEsserDetMeter.vue'
import { HF_SCOPE_SECONDS } from '../../audio/deEsserScope.js'
import { deEsserSettings } from '../../composables/pluginSettings.js'
import { usePluginPresets } from '../../composables/usePluginPresets.js'
import { DE_ESSER_PRESET_PLUGIN } from '../../audio/pluginPresets/deEsser.js'
import FloatingWindow from './FloatingWindow.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'
import { useTimelineEnvelope, useScopeTransportHold, useHeldReadings } from '../../composables/useScopeFeeds.js'

defineProps({ z: { type: Number, default: 500 } })

const pluginApi = useDeEsser()
const {
  hfAmount, hfSplit, hfTotal, hfGuard, hfBand, hfSoften, hfSoftenCut, hfAir, hfAirLossDb, hfComp, hfDetect, hfDetectHigh, hfAudition, hfDuck, hfBroadband, hfDelta, hfPreview,
  hfLevelOffset, refreshLevel,
  hfReduction, hfInputLevels, hfOutputLevels, hfTotalReduction, hfSoftenDepthDb,
  togglePreview, scopeHearsFile, syncSoften, syncAir, syncComp, syncDetect, syncDetectHigh, scheduleAutoAir, syncTotal, syncSplit, syncGuard, applyParams, toggleDelta, toggleAudition,
  hfAirLamp, getScope, getDetector, holdScope, clearScope, getInputSpectrum,
  hfMode, hfEventAmount, hfEventSplit,
  syncMode, syncEventAmount, syncEventSplit,
  hfAdvanced, hfSensitivity, syncAdvanced, turnSensitivity,
  apply, teardown, closeModal,
} = pluginApi

const presets = usePluginPresets(DE_ESSER_PRESET_PLUGIN, deEsserSettings(pluginApi))
const D = DE_ESSER_DEFAULTS

// Engage on open, Preview = Play / Stop, close and apply-then-close: the
// shared plugin-window behaviour (usePluginWindow.js).
const { isPlaying, togglePlayback, close, applyAndClose } = usePluginWindow({
  engaged: hfPreview,
  toggle: togglePreview,
  apply,
  teardown,
  closeModal,
})

// The scope freezes while the transport is stopped and starts over if
// playback resumes elsewhere (useScopeFeeds.js).
useScopeTransportHold({ engaged: hfPreview, holdScope, clearScope })
/** The timeline's peak envelope around the playhead, for the REDUCTION view (useScopeFeeds.js). */
const envelope = useTimelineEnvelope()

// The kit's amber. LISTEN takes the kit's second hue (a "where", not an amount).
const ACCENT = '#e8a33d'
const LISTEN_COLOR = '#3fd0de'
// 778 px (owner, December 2026: keep the width). 01 DETECT is the whole top
// row — the display, then THR (the threshold handle, AUTO under it) and GR
// beside it — and the controls row is 02 REDUCE and 03 RESTORE, split 7 : 3,
// then IN / OUT (moved down so the display has the width).
const WINDOW_W = 778
const SIDE_KNOB = 84
// Amount is the largest knob on purpose, but 150 px made the controls row
// ~65 px taller than DETECT (owner, December 2026: shrink it, even the rows).
const AMOUNT_KNOB = 120
const FOCUS_W = 320
// REDUCE and RESTORE share the width 7 : 3, so a wider window widens both
// (owner, December 2026: they were about equal, then RESTORE was a fixed
// 220 px and REDUCE took every extra pixel). At 778 px this is 514 / 220.
const SECTION_COLUMNS = 'minmax(0, 7fr) minmax(0, 3fr) auto'
const STRIP_H = 200
// Resizable like the other display plugins: a wider window widens the display
// and REDUCE / RESTORE; extra height all goes to the display (THR and GR
// grow with it).
const heightDelta = ref(0)
const stripH = computed(() => STRIP_H + heightDelta.value)
// IN / OUT sit in the controls row, which does not grow with the window.
const LEVELS_H = 216
// The THR meter's readout, caption and AUTO pill (compact): its well is the strip's height less these.
const DET_METER_CHROME = 70
// The REDUCTION readout row under the display (its margin + height): THR and GR run beside it too.
const DETECT_HEAD_H = 32
// The DETECT header now sits in that column too (its 26 px + the 8 px gap).
const DETECT_TITLE_H = 34
// LEVEL (the waveform, shaded where it cut; id 'reduction') or FREQ (the band;
// id 'spectrum'); LEVEL first, on the left (owner, December 2026: was REDUCTION, on the right).
const detectView = ref('reduction')
const VIEW_OPTIONS = [
  { value: 'reduction', label: 'LEVEL', title: 'LEVEL - the waveform around the playhead, shaded wherever the de-esser cut' },
  { value: 'spectrum', label: 'FREQ', title: "FREQ - the input's spectrum and the detector's range: drag LOW and HIGH to set where it listens" },
]
// LIVE / MONITOR shows in FREQ only, so leaving FREQ goes back to LIVE: the
// audio is never left monitoring behind a hidden switch.
function setView(v) {
  if (v === 'reduction' && hfAudition.value) toggleAudition()
  detectView.value = v
}
// The GR bar: 0 dB at the top, full at 24 dB, falling from the top as the cut deepens.
const GR_FULL_DB = 24

// The Amount and its Split are a view over the two stages (useDeEsser): what
// each stage actually got, as a note under the knob.
const isEvent = computed(() => hfMode.value === 'event')
const MODE_OPTIONS = [
  // Shown as NATURAL / CLASSIC (owner, December 2026); the ids stay. NATURAL,
  // the default, comes first.
  { value: 'event', label: 'NATURAL', title: `Turns each whole S down by one steady amount, so it keeps its shape and tone. Preview plays ${EVENT_LOOKAHEAD_MS} ms late` },
  { value: 'dynamic', label: 'CLASSIC', title: 'A classic de-esser: the cut follows the S as it rises and falls. No delay' },
]
// The Amount knob and the Split slider drive whichever mode is on.
const amountValue = computed(() => (isEvent.value ? hfEventAmount.value : hfTotal.value))
const amountDefault = computed(() => (isEvent.value ? D.eventAmount : AMOUNT_DEFAULT))
const splitValue = computed(() => (isEvent.value ? hfEventSplit.value : hfSplit.value))
const splitDefault = computed(() => (isEvent.value ? D.eventSplit : SPLIT_DEFAULT))
function onAmount(v) { if (isEvent.value) syncEventAmount(v); else syncTotal(v) }
function onSplit(v) { if (isEvent.value) syncEventSplit(v); else syncSplit(v) }
const formatSplit = v => (v <= 0 ? 'ALL WIDE' : v >= 100 ? 'ALL SPLIT' : `${100 - Math.round(v)} / ${Math.round(v)}`)

// ── Detector strip ──────────────────────────────────────────────────────────
// The strip's axis starts at 500 Hz, not 100: the two handles live between
// 3 and 8 kHz, and the octaves below the voice's top end are what the space
// is spent on otherwise.
const CURVE_W = 800
const F_MIN = 500
const F_MAX = 20000
const GRID_FREQS = [1000, 2000, 3000, 5000, 8000, 12000, 16000]

/**
 * THE READOUT IS HELD, NOT LIVE. Read raw, each figure changed every frame —
 * an "s" is 30–40 ms, so a number was on screen for one or two frames before
 * the next one replaced it. Each figure now holds its peak for a second and
 * then falls at 6 dB/s, and the text refreshes at most 5 times a second, so
 * what is printed is "the most it took just now" and stays long enough to read.
 */
const shown = useHeldReadings({
  total: () => hfTotalReduction.value,
  duck: () => hfBroadband.value,
  eq: () => hfReduction.value,
  soft: () => hfSoftenCut.value,
}, { holdMs: 1000, fallPerSec: 6, everyMs: 200 })
// The GR bar's own fast hold: a 30 ms "s" lights it for a moment, then it falls.
/** The reduction right now (the GR meter's value), for the spectrum's cut shading. */
const reductionNow = () => hfTotalReduction.value
const grHeld = useHeldReadings({ gr: () => hfTotalReduction.value }, { holdMs: 150, fallPerSec: 30 })
const grPct = computed(() => Math.min(100, (grHeld.value.gr / GR_FULL_DB) * 100))
// The Air bars share one scale: twice HF Restore's top, since AUTO puts back half the loss.
const airPct = v => (v == null || v <= 0 ? 0 : Math.min(100, (v / (2 * AIR_MAKEUP_MAX_DB)) * 100))
const fmtHz = hz => `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`
// The band fields. Each edge stops short of the other by DETECT_MIN_RATIO, as the
// strip's handles do; HIGH at its top is OPEN (off), which leaves LOW its whole range.
const fmtHigh = hz => (hz >= DETECT_HI_MAX ? 'OPEN' : fmtHz(hz))
const lowMaxHz = computed(() => (hfDetectHigh.value >= DETECT_HI_MAX
  ? DETECT_HZ_MAX
  : Math.min(DETECT_HZ_MAX, hfDetectHigh.value / DETECT_MIN_RATIO)))
const highMinHz = computed(() => Math.max(DETECT_HI_MIN, hfDetect.value * DETECT_MIN_RATIO))
// "4.5", "4.5k", "4500" and "4500 hz" all read; a bare number under 100 is kHz.
function parseHz(text) {
  const n = parseFloat(String(text).replace(',', '.'))
  if (!Number.isFinite(n)) return NaN
  return /k/i.test(text) || (n < 100 && !/hz/i.test(text)) ? n * 1000 : n
}
const parseHigh = text => (/^\s*(open|off)/i.test(text) ? DETECT_HI_MAX : parseHz(text))

function fmtCut(v) {
  return v >= 0.05 ? `−${v.toFixed(1)} dB` : '0.0 dB'
}

function formatAir(v) {
  return v > 0 ? `+${Number(v).toFixed(1)} dB` : 'OFF'
}

function formatPct(v) {
  return `${Math.round(v)}%`
}

function formatGuard(v) {
  return v > 0 ? `${Math.round(v)}%` : 'OFF'
}
</script>

<template>
  <FloatingWindow
    window-id="de-esser"
    :z="z"
    :width="WINDOW_W"
    resizable
    @update:height-delta="heightDelta = $event"
    :accent="ACCENT"
    design="modula"
    brand-lead="SATIN"
    brand-tail="DE-ESSER"
    :presets="presets"
    :presets-disabled="!hfPreview"
    presets-disabled-hint="Turn Satin De-Esser on to use presets"
    :engaged="hfPreview"
    show-delta
    :delta="hfDelta"
    :delta-disabled="!hfPreview"
    delta-title="Hear only what is being removed — it should sound like sibilance and nothing else. Monitoring only; Apply always renders the processed audio."
    show-preview
    previewable
    :previewing="isPlaying"
    show-apply
    :apply-disabled="!hfPreview"
    apply-disabled-hint="Turn Satin De-Esser on to apply it"
    @toggle-engaged="togglePreview"
    @toggle-delta="toggleDelta"
    @toggle-preview="togglePlayback"
    @apply="applyAndClose"
    @close="close"
  >
    <!-- ── 01 DETECT: FREQ (the detector's band over the input spectrum) or
         THRESHOLD (its level in time against the threshold line — Sensitivity —
         with the cut shaded), then the reduction readout. ── -->
    <div class="de-display">
      <section class="de-sec de-detect">
        <div class="de-detect-body">
          <div class="de-detect-row">
          <!-- The display and its readout / key in one column, so THR and GR run the full height beside both. -->
          <div class="de-detect-main">
            <header class="de-sec-head">
              <span class="de-num">01</span>
              <h2 class="de-title">Detect</h2>
              <!-- The detector's band, kept with the rest of the detector (owner):
                   the same values the strip's handles show. -->
              <span class="de-band-fields" title="The range the detector listens to: drag or type the edges here, drag them in the strip, or turn on MONITOR to hear it">
                <DeviceField
                  :model-value="hfDetect" :min="DETECT_HZ_MIN" :max="lowMaxHz" :step="10" log
                  label="" aria-label="Detector range, low edge" unit="Hz" :format-value="fmtHz" :parse="parseHz"
                  :accent="LISTEN_COLOR" :width="72" :disabled="!hfPreview"
                  @update:model-value="syncDetect"
                />
                <span class="de-band-to" aria-hidden="true">TO</span>
                <DeviceField
                  :model-value="hfDetectHigh" :min="highMinHz" :max="DETECT_HI_MAX" :step="10" log
                  label="" aria-label="Detector range, high edge" unit="Hz" :format-value="fmtHigh" :parse="parseHigh"
                  :accent="LISTEN_COLOR" :width="72" :disabled="!hfPreview"
                  @update:model-value="syncDetectHigh"
                />
              </span>
              <!-- LEVEL / FREQ (owner, December 2026: out of the display, at its right edge). -->
              <div class="de-head-end" data-help="view">
                <ModulaSegmented
                  :model-value="detectView" :options="VIEW_OPTIONS" variant="flat"
                  aria-label="Display" :color="LISTEN_COLOR"
                  @update:model-value="setView"
                />
              </div>
            </header>
            <DeEsserBandStrip
                :detect="hfDetect" :detect-high="hfDetectHigh"
              :detect-min="DETECT_HZ_MIN" :detect-max="DETECT_HZ_MAX"
              :high-min="DETECT_HI_MIN" :high-max="DETECT_HI_MAX" :min-ratio="DETECT_MIN_RATIO"
              :detect-default="D.detect" :high-default="D.detectHigh"
              :min-hz="F_MIN" :max-hz="F_MAX" :height="stripH" :view-w="CURVE_W"
              :grid-freqs="GRID_FREQS" :tap-fn="getInputSpectrum" :trigger-fn="reductionNow"
              :listen-color="LISTEN_COLOR" :disabled="!hfPreview"
              :audition="hfAudition"
              :scope-fn="getScope" :envelope-fn="envelope" :hears-file="scopeHearsFile" :scope-seconds="HF_SCOPE_SECONDS * 2" :held="!isPlaying"
              :view="detectView" @request-play="togglePlayback"
              @update:detect="syncDetect" @update:detect-high="syncDetectHigh" @update:audition="toggleAudition"
            />
            <div class="de-timeline-head">
              <div class="de-total" data-help="reduction">
                <span class="m-caption de-total-cap" title="The deepest cut in the last second (held 1 s, then it falls). The GR meter beside THR shows the cut right now">Peak reduction</span>
                <span class="de-total-num">{{ fmtCut(shown.total) }}</span>
                <span class="de-well de-stage">
                  <!-- NATURAL has one stage, so its cut IS the peak figure: the
                       chip says only what the figure cannot, the latency. -->
                  <template v-if="isEvent">
                    <span :title="`NATURAL plays ${EVENT_LOOKAHEAD_MS} ms late: it decides each S before it is heard. Apply lines it back up`"><span class="de-dim">LATENCY</span> {{ EVENT_LOOKAHEAD_MS }} ms</span>
                  </template>
                  <template v-else>
                    <span class="de-cyan">DUCK {{ fmtCut(shown.duck) }}</span>
                    <span class="de-sep">·</span><span class="de-cyan">EQ {{ fmtCut(shown.eq) }}</span>
                  </template>
                  <!-- Soften is off the panel; its cut shows here only when a preset turns it on. -->
                  <template v-if="hfSoften > 0">
                    <span class="de-sep">·</span>
                    <span class="de-dim" title="Soften's deepest recent onset cut — a few milliseconds at a time, on top of the reduction">SOFT {{ fmtCut(shown.soft) }}</span>
                  </template>
                </span>
              </div>
              <div v-if="detectView === 'reduction'" class="de-legend" aria-hidden="true">
                <span class="de-key"><span class="de-key-sw is-cut"></span>De-essed</span>
                <span class="de-key"><span class="de-key-sw is-guarded"></span>Guarded</span>
              </div>
            </div>
          </div>
          <!-- THR: the detector against the threshold, the threshold its handle
               (Sensitivity) — part of DETECT, beside the display (owner), as
               tall as the strip. -->
          <DeEsserDetMeter
            compact
            :det-fn="getDetector" :held="!isPlaying" :height="stripH + DETECT_HEAD_H + DETECT_TITLE_H - DET_METER_CHROME" :reset-key="hfMode"
            :sensitivity="hfAdvanced ? hfSensitivity : 0" :auto="!hfAdvanced" :range="SENSITIVITY_MAX_DB"
            :disabled="!hfPreview"
            @update:sensitivity="turnSensitivity" @auto="syncAdvanced(false)"
          >
            <template #below>
              <button
                data-help="advanced"
                type="button" class="de-pill is-small" :class="{ 'is-on': !hfAdvanced }" :disabled="!hfPreview"
                role="switch" :aria-checked="!hfAdvanced" :style="{ '--pill': ACCENT }"
                title="AUTO: the threshold Amount sets. Drag the handle on the THR meter to take over; AUTO drops and keeps the handle where you left it"
                @click="syncAdvanced(!hfAdvanced)"
              ><span class="de-pill-dot"></span>AUTO</button>
            </template>
          </DeEsserDetMeter>
          <!-- GR beside THR (owner): the cut right next to the threshold that triggers it. -->
          <div class="de-gr is-compact" title="Gain reduction now: how far the de-esser is turning the audio down at this moment. Peak reduction, under the display, holds the deepest cut of the last second">
            <span class="de-gr-num">{{ grHeld.gr >= 0.05 ? `−${grHeld.gr.toFixed(1)}` : '0.0' }}</span>
            <div class="de-gr-well" :style="{ height: `${stripH + DETECT_HEAD_H + DETECT_TITLE_H - DET_METER_CHROME}px` }">
              <div class="de-gr-track">
                <div class="de-gr-fill" :style="{ height: `${grPct}%` }"></div>
                <div class="de-gr-rungs"></div>
              </div>
            </div>
            <span class="de-gr-cap">GR</span>
          </div>
          </div>
        </div>
      </section>
    </div>

    <!-- ── CONTROLS: Reduce → Restore ─────────────────────────────────────── -->
    <div class="de-sections" :style="{ gridTemplateColumns: SECTION_COLUMNS }">
      <!-- 02 REDUCE: how much, how, and where the floor is. -->
      <section class="de-sec">
        <header class="de-sec-head">
          <span class="de-num">02</span>
          <h2 class="de-title">Reduce</h2>
          <div class="de-head-end" data-help="mode">
            <ModulaSegmented
              :model-value="hfMode" :options="MODE_OPTIONS" variant="flat"
              aria-label="De-ess mode" :disabled="!hfPreview" :color="LISTEN_COLOR"
              @update:model-value="syncMode"
            />
          </div>
        </header>
        <!-- Amount and Lisp Guard on one row, Lisp Guard centred on the Amount
             knob; Band under them across the same width (owner, December 2026). -->
        <div class="de-reduce" :style="{ width: `${FOCUS_W}px` }">
          <div class="de-reduce-knobs">
            <div class="de-knob" data-help="amount">
              <ModulaKnob
                variant="ticks" :size="AMOUNT_KNOB"
                :model-value="amountValue" :min="0" :max="100" :step="1" :default-value="amountDefault"
                label="Amount" :color="ACCENT" :format-value="formatPct" :disabled="!hfPreview"
                :title="isEvent
                  ? 'How much de-essing. Like the CLASSIC Amount it lowers the threshold and takes more off each S as you turn it up, so both modes cut about the same at the same setting. One gain for the whole S. Double-click to reset'
                  : 'How much de-essing, shared between the two stages by Band: the wide band Duck (turns the whole S down, keeping its shape and tone) and the split band EQ (a dynamic cut of the top end, on whatever the Duck left hot). Double-click to reset'"
                @update:model-value="onAmount"
              />
            </div>
            <div class="de-knob" data-help="lisp-guard">
              <ModulaKnob
                variant="arc" :size="80" editable
                :model-value="hfGuard" :min="0" :max="100" :step="1" :default-value="D.guard"
                label="Lisp Guard" :color="ACCENT" :format-value="formatGuard" :disabled="!hfPreview"
                title="Lisp guard strength. No cut may take an S further below the voice than this floor, so it never ends up quieter than a normal S sits. Higher is stricter; 0 turns it off. Double-click to reset"
                @update:model-value="syncGuard"
              />
            </div>
          </div>
          <div class="de-focus" data-help="split">
            <div class="de-focus-head">
              <span class="m-caption">Band</span>
              <span class="de-focus-num">{{ formatSplit(splitValue) }}</span>
            </div>
            <ModulaFillSlider
              orientation="horizontal" :length="FOCUS_W"
              :model-value="splitValue" :min="0" :max="100" :step="1" :default-value="splitDefault"
              label="" :ends="['WIDE', 'SPLIT']" flat :format-value="formatSplit"
              :color="ACCENT" :disabled="!hfPreview"
              aria-label="Band: wide band or split band"
              :title="isEvent
                ? 'Left: the whole S is turned down. Right: only its top end, above 2.5 kHz, with the same one gain for the whole S. Double-click to reset'
                : 'Where the Amount goes. Left: all to the wide band Duck, which turns the whole S down and keeps its tone. Right: all to the split band EQ, which cuts only the top end. Double-click to reset'"
              @update:model-value="onSplit"
            />
          </div>
        </div>
      </section>

      <!-- 03 RESTORE: what goes back on top after the cut — on the vowels only. -->
      <section class="de-sec">
        <header class="de-sec-head">
          <span class="de-num">03</span>
          <h2 class="de-title">Restore</h2>
        </header>
        <div class="de-knob-row">
          <!-- AUTO sits under the knob it owns (owner, December 2026: it was in the header). -->
          <div class="de-knob" data-help="hf-restore">
            <ModulaKnob
              variant="arc" :size="SIDE_KNOB" :class="{ 'is-auto-owned': hfComp }"
              :model-value="hfAir" :min="0" :max="AIR_MAKEUP_MAX_DB" :step="0.1" :default-value="D.air"
              label="HF Restore" :color="ACCENT" :format-value="formatAir" :disabled="!hfPreview"
              title="Add top after the cut, on Air Boost's curve, on the vowels only. While AUTO is lit this is the measured amount; turn it to take over (AUTO drops and the value stays). Double-click to reset"
              @update:model-value="syncAir"
            />
            <button
              data-help="air-auto"
              type="button" class="de-pill is-small de-air-auto" :class="{ 'is-on': hfComp }" :disabled="!hfPreview"
              role="switch" :aria-checked="hfComp" :style="{ '--pill': ACCENT }"
              title="Set HF Restore automatically: half of the top end the cut is measured to take off the selection is put back on the vowels, and it follows the other controls. Turn the knob to take over; AUTO drops and keeps the value"
              @click="syncComp(!hfComp)"
            ><span class="de-pill-dot"></span>AUTO</button>
          </div>
        </div>
        <!-- Two bars stacked on one 12 dB scale (owner, December 2026: the one
             bar with BACK drawn over LOST was split): what the cut took off the
             top (cyan), then what HF Restore puts back (amber). -->
        <div class="de-air">
          <div class="de-air-row" title="HF Lost: the top end (above 5 kHz) the cut is measured to take off the selection">
            <div class="de-air-head">
              <span class="m-caption">HF Lost</span>
              <span class="de-air-num is-lost">{{ hfAirLossDb == null ? '—' : fmtCut(-hfAirLossDb) }}</span>
            </div>
            <div class="de-bar"><div class="de-bar-track">
              <div class="de-bar-fill is-lost" :style="{ width: `${airPct(hfAirLossDb == null ? null : -hfAirLossDb)}%` }"></div>
              <div class="de-bar-rungs"></div>
            </div></div>
          </div>
          <div class="de-air-row" title="HF Restore: what the knob puts back on top, on the vowels, on the same scale">
            <div class="de-air-head">
              <span class="m-caption">HF Restore</span>
              <span class="de-air-num is-added">{{ hfAir > 0 ? `+${hfAir.toFixed(1)} dB` : 'OFF' }}</span>
            </div>
            <div class="de-bar"><div class="de-bar-track">
              <div class="de-bar-fill is-added" :style="{ width: `${airPct(hfAir)}%` }"></div>
              <div class="de-bar-rungs"></div>
            </div></div>
          </div>
        </div>
      </section>
      <!-- IN / OUT after the sections (owner, December 2026), so the display row has the width. -->
      <div class="de-meters de-levels" data-help="out-meter">
        <LevelMeter variant="modula" scale-side="left" :levels="hfInputLevels" label="IN" :height="LEVELS_H" />
        <!-- While MONITOR plays the detector's band, OUT is not the processed output: say so. -->
        <LevelMeter
          variant="modula" scale-side="right" :levels="hfOutputLevels" :height="LEVELS_H"
          :label="hfAudition ? 'DET' : 'OUT'" :label-color="hfAudition ? LISTEN_COLOR : undefined"
          :title="hfAudition ? 'MONITOR is on: this meter shows what the detector hears, not the processed output' : undefined"
        />
      </div>
    </div>

  </FloatingWindow>
</template>

<style scoped>
/* Laid out after the De-Esser faceplate redesign (owner, December 2026):
   display row (with the reduction readout under it), then two numbered sections. */
.de-display {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.de-detect { padding: 10px 12px 12px; gap: 8px; }
.de-detect .de-sec-head { height: 26px; }
.de-detect-row > .dm, .de-detect-row > .de-gr { margin-top: 0; }
.de-detect-body { min-width: 0; }
.de-detect-row { display: flex; align-items: flex-start; gap: 10px; }
.de-detect-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.de-meters { display: flex; align-items: flex-start; gap: 6px; padding: 0 2px; }
.de-levels { align-self: center; }
.de-gr.is-compact .de-gr-well, .de-gr.is-compact .de-gr-cap { margin-top: 6px; }
/* GR between IN and OUT, built to their measure: a readout well on top (as
   LevelMeter's), the bar from the clip lamp's row to the ladder's foot, the
   caption under it — so the three read as one bank. */
.de-gr { display: flex; flex-direction: column; align-items: center; }
.de-gr-num {
  box-sizing: content-box; width: 5ch; padding: 4px; border-radius: 5px; text-align: center;
  font: 500 11px/1 var(--m-font-mono); font-variant-numeric: tabular-nums; color: #7fe9f6;
  background: #1a1c20; box-shadow: inset 0 2px 5px rgba(0, 0, 0, .8), 0 1px 0 rgba(255, 255, 255, .05);
}
.de-gr-cap { margin-top: 14px; font: 600 9px/1 var(--m-font-ui); letter-spacing: .14em; color: #7fe9f6; }
.de-gr-well {
  margin-top: 14px;
  width: 22px; box-sizing: border-box; padding: 3px; border-radius: 6px;
  background: #0b0e13; box-shadow: inset 0 0 0 1px #1c222c;
}
.de-gr-track { position: relative; height: 100%; border-radius: 3px; background: #2a313b; overflow: hidden; }
.de-gr-fill {
  position: absolute; left: 0; right: 0; top: 0;
  background: #3fd0de; box-shadow: 0 0 6px #3fd0de;
}
.de-gr-rungs { position: absolute; inset: 0; background: repeating-linear-gradient(180deg, transparent 0 4px, #0b0e13 4px 6px); }

.de-sections {
  margin-top: 12px;
  display: grid;
  gap: 16px;
}
.de-sec {
  min-width: 0;
  box-sizing: border-box;
  padding: 14px 16px 16px;
  border-radius: 12px;
  background: rgba(0, 0, 0, .14);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .5), inset 0 2px 5px rgba(0, 0, 0, .3), 0 1px 0 rgba(255, 255, 255, .06);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.de-sec-head { display: flex; align-items: center; gap: 8px; height: 34px; }
.de-num { font: 500 10px/1 var(--m-font-mono); color: #7fe9f6; }
.de-title {
  margin: 0;
  font: 700 10px/1 var(--m-font-ui);
  letter-spacing: .14em;
  text-transform: uppercase;
  color: #c9d0d6;
}
.de-head-end { margin-left: auto; }

.de-knob-row { display: flex; align-items: flex-start; justify-content: center; gap: 24px; }
.de-knob { display: flex; flex-direction: column; align-items: center; }
.de-air-auto { margin-top: 10px; }
/* While AUTO owns HF Restore the knob is dimmed (it shows AUTO's value, the
   HF RESTORE bar's figure); hover brightens it, since turning it takes over. */
.is-auto-owned { opacity: .5; transition: opacity .15s ease; }
.is-auto-owned:hover, .is-auto-owned:focus-within { opacity: .85; }


.de-pill {
  display: inline-flex; align-items: center; gap: 9px;
  padding: 9px 16px; border: 0; border-radius: 999px; cursor: pointer;
  background: transparent;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .08), 0 0 0 1px rgba(0, 0, 0, .6), 0 6px 12px -6px rgba(0, 0, 0, .9);
  font: 700 10px/1 var(--m-font-ui); letter-spacing: .14em; color: rgba(255, 255, 255, .5);
}
.de-pill:hover:not(:disabled) { filter: brightness(1.08); color: rgba(255, 255, 255, .7); }
.de-pill:disabled { opacity: .4; cursor: default; }
.de-pill:focus-visible { outline: 2px solid #7fe9f6; outline-offset: 2px; }
.de-pill-dot { width: 7px; height: 7px; border-radius: 50%; background: #3a3d43; box-shadow: inset 0 1px 1px rgba(0, 0, 0, .7); }
.de-pill.is-small { gap: 6px; padding: 6px 10px; font-size: 9px; }
.de-pill.is-small .de-pill-dot { width: 6px; height: 6px; }
.de-pill.is-on { color: #eaf6f8; }
.de-pill.is-on .de-pill-dot { background: var(--pill); box-shadow: 0 0 6px var(--pill); }

.de-well {
  border-radius: 5px;
  background: #1a1c20;
  box-shadow: inset 0 2px 5px rgba(0, 0, 0, .8), 0 1px 0 rgba(255, 255, 255, .05);
  font: 500 11px/1 var(--m-font-mono);
  font-variant-numeric: tabular-nums;
  color: #eaf6f8;
}
.de-band-fields {
  margin-left: 10px;
  display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
}
.de-band-to { font: 600 9px/1 var(--m-font-ui); letter-spacing: .14em; color: #5d6670; }

.de-reduce { align-self: center; flex: 1; display: flex; flex-direction: column; justify-content: space-between; gap: 14px; }
.de-reduce-knobs { display: flex; justify-content: space-between; align-items: center; padding: 0 8px; }
.de-reduce-side {
  flex: none; min-width: 0; align-self: stretch;
  display: flex; flex-direction: column; justify-content: space-between; align-items: center;
  gap: 12px;
}
.de-focus { width: 100%; display: flex; flex-direction: column; gap: 8px; }
.de-focus-head { display: flex; justify-content: space-between; align-items: baseline; }
.de-focus-num { font: 500 11px/1 var(--m-font-mono); color: #eaf6f8; font-variant-numeric: tabular-nums; }

.de-air { margin-top: auto; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.de-air-row { display: flex; flex-direction: column; gap: 6px; }
.de-air-head { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; white-space: nowrap; }
.de-air-num { font: 500 10.5px/1 var(--m-font-mono); font-variant-numeric: tabular-nums; }
.de-air-num.is-lost { color: #7fe9f6; }
.de-air-num.is-added { color: #f2ba62; }
.de-bar { padding: 2px; border-radius: 6px; background: #0a0806; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05); }
.de-bar-track { position: relative; height: 8px; border-radius: 4px; background: rgba(0, 0, 0, .5); overflow: hidden; }
.de-bar-fill { position: absolute; left: 0; top: 0; bottom: 0; transition: width .2s ease; }
.de-bar-fill.is-lost { background: linear-gradient(90deg, #9fe6ee, #3fd0de); }
.de-bar-fill.is-added { background: linear-gradient(90deg, #f5d29e, #e8a33d); }
.de-bar-rungs { position: absolute; inset: 0; background: repeating-linear-gradient(90deg, transparent 0 9px, rgba(10, 8, 6, .85) 9px 11px); }

.de-timeline-head {
  margin: 8px 2px 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  min-height: 24px;
}
.de-total { display: flex; align-items: center; gap: 10px; white-space: nowrap; min-width: 0; }
.de-total-cap { color: #c9d0d6; }
.de-total-num {
  min-width: 74px;
  font: 700 16px/1 var(--m-font-mono);
  font-variant-numeric: tabular-nums;
  color: #8ce3eb;
  text-shadow: 0 0 8px rgba(63, 208, 222, .55);
}
.de-stage { display: inline-flex; align-items: center; gap: 6px; height: 22px; box-sizing: border-box; padding: 0 8px; font-size: 10px; white-space: nowrap; }
.de-cyan { color: #7fe9f6; }
.de-sep { color: #5d6670; }
.de-dim { color: #a0a8b0; }
.de-legend { display: flex; align-items: center; gap: 10px; white-space: nowrap; flex: none; }
.de-key {
  display: flex; align-items: center; gap: 6px;
  font: 600 8.5px/1 var(--m-font-ui); letter-spacing: .1em; text-transform: uppercase; color: #b6bdc4;
}
.de-key-sw { width: 9px; height: 9px; border-radius: 2px; }
.de-key-sw.is-cut { background: rgba(63, 208, 222, .55); }
.de-key-sw.is-guarded { background: rgba(234, 246, 248, .85); height: 3px; border-radius: 1px; }
</style>
