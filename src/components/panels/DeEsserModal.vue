<script setup>
/**
 * De-Esser — Modula, laid out after the SSL DeEss.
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
 * MODE (December 2026; shown as CLASSIC / SMOOTH, SMOOTH ships): DYNAMIC is the above. EVENT gives each "s" ONE gain,
 * decided with lookahead (dsp/eventDeEsser.js), so it keeps its shape and tone;
 * the Amount and Split then drive EVENT's own decision (Amount lowers its
 * threshold as DYNAMIC's does — no Threshold knob, owner), and the readout shows EVENT's cut. EVENT plays EVENT_LOOKAHEAD_MS late.
 * ADVANCED (December 2026): a Sensitivity knob, dB on the threshold Amount sets
 * in either mode, acting only while the ADVANCED pill is lit.
 */
import { computed } from 'vue'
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
import { SOFTEN_MAX } from '../../audio/deEsserSoftenStage.js'
import ModulaKnob from '../modula/ModulaKnob.vue'
import ModulaFillSlider from '../modula/ModulaFillSlider.vue'
import LevelMeter from '../meters/LevelMeter.vue'
import DeEsserScope from '../meters/DeEsserScope.vue'
import DeEsserBandStrip from './DeEsserBandStrip.vue'
import { deEsserSettings } from '../../composables/pluginSettings.js'
import { usePluginPresets } from '../../composables/usePluginPresets.js'
import { DE_ESSER_PRESET_PLUGIN } from '../../audio/pluginPresets/deEsser.js'
import { HF_SCOPE_SECONDS } from '../../audio/deEsserScope.js'
import FloatingWindow from './FloatingWindow.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'
import { useTimelineEnvelope, useScopeTransportHold, useHeldReadings } from '../../composables/useScopeFeeds.js'

defineProps({ z: { type: Number, default: 500 } })

const pluginApi = useDeEsser()
const {
  hfAmount, hfSplit, hfTotal, hfGuard, hfBand, hfSoften, hfSoftenCut, hfAir, hfAirLossDb, hfComp, hfDetect, hfDetectHigh, hfAudition, hfDuck, hfBroadband, hfDelta, hfPreview,
  hfLevelOffset, refreshLevel,
  hfReduction, hfOutputLevels, hfTotalReduction, hfSoftenDepthDb,
  togglePreview, syncSoften, syncAir, syncComp, syncDetect, syncDetectHigh, scheduleAutoAir, syncTotal, syncSplit, syncGuard, applyParams, toggleDelta, toggleAudition,
  hfAirLamp, getScope, holdScope, clearScope, getInputSpectrum,
  hfMode, hfEventAmount, hfEventSplit, hfEventCut,
  syncMode, syncEventAmount, syncEventSplit,
  hfAdvanced, hfSensitivity, syncAdvanced, syncSensitivity,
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

// The kit's amber. LISTEN takes the kit's second hue (a "where", not an amount).
const ACCENT = '#e8a33d'
const LISTEN_COLOR = '#3fd0de'
const METER_H = 150
const AIR_LAMP_COLOR = '#9fd3c7'

/** A lamp: dark at 0, lit and glowing at 1. */
function lampStyle(level, colour) {
  const on = Math.min(1, Math.max(0, level))
  return {
    background: on > 0.05 ? colour : 'rgba(255,255,255,.16)',
    opacity: on > 0.05 ? 0.45 + 0.55 * on : 1,
    boxShadow: on > 0.05 ? `0 0 ${Math.round(3 + 5 * on)}px ${colour}` : 'none',
  }
}

/** The timeline's peak envelope around the playhead, for the scope (useScopeFeeds.js). */
const envelope = useTimelineEnvelope()

// The Amount and its Split are a view over the two stages (useDeEsser): what
// each stage actually got, as a note under the knob.
const stageNote = computed(() => `WIDE ${Math.round(hfDuck.value)} · SPLIT ${Math.round(hfAmount.value)}`)
const isEvent = computed(() => hfMode.value === 'event')
const MODE_OPTIONS = [
  // Shown as SMOOTH / CLASSIC (owner, December 2026); the ids stay.
  { value: 'event', label: 'SMOOTH', title: `Turns each whole S down by one steady amount, so it keeps its shape and tone. Preview plays ${EVENT_LOOKAHEAD_MS} ms late` },
  { value: 'dynamic', label: 'CLASSIC', title: 'A classic de-esser: the cut follows the S as it rises and falls. No delay' },
]
// The Amount knob and the Split slider drive whichever mode is on.
const amountValue = computed(() => (isEvent.value ? hfEventAmount.value : hfTotal.value))
const amountDefault = computed(() => (isEvent.value ? D.eventAmount : AMOUNT_DEFAULT))
const splitValue = computed(() => (isEvent.value ? hfEventSplit.value : hfSplit.value))
const splitDefault = computed(() => (isEvent.value ? D.eventSplit : SPLIT_DEFAULT))
function onAmount(v) { if (isEvent.value) syncEventAmount(v); else syncTotal(v) }
function onSplit(v) { if (isEvent.value) syncEventSplit(v); else syncSplit(v) }
// ADVANCED: Sensitivity, dB on the threshold Amount sets (either mode). The knob
// is dimmed and does nothing until ADVANCED is lit (sensitivityDbOf).
const formatSensitivity = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} dB`
const formatSplit = v => (v <= 0 ? 'ALL WIDE' : v >= 100 ? 'ALL SPLIT' : `${100 - Math.round(v)} / ${Math.round(v)}`)

// ── Detector strip ──────────────────────────────────────────────────────────
// The strip's axis starts at 500 Hz, not 100: the two handles live between
// 3 and 8 kHz, and the octaves below the voice's top end are what the space
// is spent on otherwise.
const CURVE_W = 400
// The well fills the row: the OUT meter sets the row's height (211 px with its
// readout and caption), less the strip's 14 px axis.
const CURVE_H = 197
const F_MIN = 500
const F_MAX = 20000
const GRID_FREQS = [1000, 2000, 3000, 4000, 6000, 8000, 12000, 16000]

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
  event: () => hfEventCut.value,
}, { holdMs: 1000, fallPerSec: 6, everyMs: 200 })
// The de-ess lamp: lit by either stage's cut, held a moment so a 30 ms "s" is seen
// (the cut itself reads once or twice a frame). Full at 3 dB.
const lampHeld = useHeldReadings({
  cut: () => Math.max(hfBroadband.value, hfReduction.value, isEvent.value ? hfEventCut.value : 0),
}, { holdMs: 120, fallPerSec: 20 })
const deessLamp = computed(() => Math.round(Math.min(1, lampHeld.value.cut / 3) * 20) / 20)
const formatSoften = v => (v <= 0 ? 'OFF' : v.toFixed(1))
// AUTO: the knob is the measurement, so say what it measured; manual says so.
const airCaption = computed(() => (hfComp.value
  ? (hfAirLossDb.value == null ? 'auto' : `auto · ${hfAirLossDb.value.toFixed(1)} dB`)
  : 'manual'))
// What the Soften knob currently allows on one attack.
const softenCaption = computed(() => {
  const d = hfSoftenDepthDb.value
  return d > 0 ? `onsets · up to −${Math.round(d)} dB` : 'off'
})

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
    :width="820"
    :accent="ACCENT"
    design="modula"
    brand-lead="DE-ESSER"
    :presets="presets"
    :presets-disabled="!hfPreview"
    presets-disabled-hint="Turn De-Esser on to use presets"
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
    apply-disabled-hint="Turn De-Esser on to apply it"
    @toggle-engaged="togglePreview"
    @toggle-delta="toggleDelta"
    @toggle-preview="togglePlayback"
    @apply="applyAndClose"
    @close="close"
  >
    <!-- ── Frequency strip, beside the output meter ──────────────────────── -->
    <div class="hs-top">
      <DeEsserBandStrip
        :detect="hfDetect" :detect-high="hfDetectHigh"
        :detect-min="DETECT_HZ_MIN" :detect-max="DETECT_HZ_MAX"
        :high-min="DETECT_HI_MIN" :high-max="DETECT_HI_MAX" :min-ratio="DETECT_MIN_RATIO"
        :detect-default="D.detect" :high-default="D.detectHigh"
        :min-hz="F_MIN" :max-hz="F_MAX" :height="CURVE_H" :view-w="CURVE_W"
        :grid-freqs="GRID_FREQS" :tap-fn="getInputSpectrum"
        :listen-color="LISTEN_COLOR" :disabled="!hfPreview"
        :audition="hfAudition"
        @update:detect="syncDetect" @update:detect-high="syncDetectHigh" @update:audition="toggleAudition"
      />
      <div class="hs-meter" data-help="out-meter">
        <LevelMeter variant="modula" scale-side="right" :levels="hfOutputLevels" label="OUT" :height="METER_H" />
      </div>
    </div>

    <!-- ── The controls, grouped by what they do ─────────────────────────── -->
    <div class="hs-panel">
      <!-- DE-ESS: one Amount, split between the two cutting stages. -->
      <div class="hs-group">
        <span class="m-caption hs-caption" data-help="deess-lamp">
          De-ess
          <span
            class="hs-lamp" :style="lampStyle(deessLamp, ACCENT)"
            title="Lit while the de-esser is cutting"
          ></span>
        </span>
        <div data-help="mode">
          <ModulaSegmented
            :model-value="hfMode" :options="MODE_OPTIONS"
            aria-label="De-ess mode" :disabled="!hfPreview"
            @update:model-value="syncMode"
          />
        </div>
        <div class="hs-knobs">
          <div class="hs-knob" data-help="amount">
            <ModulaKnob
              variant="arc" :size="100" editable
              :model-value="amountValue" :min="0" :max="100" :step="1" :default-value="amountDefault"
              label="Amount" :color="ACCENT" :format-value="formatPct" :disabled="!hfPreview"
              :title="isEvent
                ? 'How much de-essing. Like the CLASSIC Amount it lowers the threshold and takes more off each S as you turn it up, so both modes cut about the same at the same setting. One gain for the whole S. Double-click to reset'
                : 'How much de-essing, shared between the two stages by the Split below: the wide band Duck (turns the whole S down, keeping its shape and tone) and the split band EQ (a dynamic cut of the top end, on whatever the Duck left hot). Double-click to reset'"
              @update:model-value="onAmount"
            />
          </div>
        </div>
        <ModulaFillSlider
          data-help="split"
          orientation="horizontal" :length="200"
          :model-value="splitValue" :min="0" :max="100" :step="1" :default-value="splitDefault"
          label="" :ends="['WIDE BAND', 'SPLIT BAND']" flat :format-value="formatSplit"
          color="var(--m-accent)" :disabled="!hfPreview"
          aria-label="Split between wide band and split band"
          :title="isEvent
            ? 'Left: the whole S is turned down. Right: only its top end, above 2.5 kHz, with the same one gain for the whole S. Double-click to reset'
            : 'Where the Amount goes. Left: all to the wide band Duck, which turns the whole S down and keeps its tone. Right: all to the split band EQ, which cuts only the top end. Double-click to reset'"
          @update:model-value="onSplit"
        />
      </div>

      <span class="hs-rule" aria-hidden="true"></span>

      <!-- AIR: what goes back on top after the cut — on the vowels only. -->
      <div class="hs-group">
        <span class="m-caption hs-caption hs-caption-blank" aria-hidden="true">&nbsp;</span>
        <div class="hs-knob" data-help="hf-restore">
          <ModulaKnob
            variant="arc" :size="80" show-value editable
            :model-value="hfAir" :min="0" :max="AIR_MAKEUP_MAX_DB" :step="0.1" :default-value="D.air"
            label="HF Restore" :color="ACCENT" :format-value="formatAir" :disabled="!hfPreview"
            title="Add top after the cut, on Air Boost's curve, on the vowels only. While AUTO is lit this is the measured amount; turn it to take over (AUTO drops and the value stays). Double-click to reset"
            @update:model-value="syncAir"
          />
        </div>
        <button
          data-help="air-auto"
          type="button" class="hs-auto" :class="{ 'is-on': hfComp }" :disabled="!hfPreview"
          role="switch" :aria-checked="hfComp" :style="{ '--hs-auto': ACCENT }"
          title="Set HF Restore automatically: half of the top end the cut is measured to take off the selection is put back on the vowels, and it follows the other controls. Turn the knob to take over; AUTO drops and keeps the value"
          @click="syncComp(!hfComp)"
        ><span class="hs-auto-dot"></span>AUTO</button>
      </div>

      <span class="hs-rule" aria-hidden="true"></span>

      <!-- PROTECT: what the cut is not allowed to do. -->
      <div class="hs-group">
        <span class="m-caption hs-caption hs-caption-blank" aria-hidden="true">&nbsp;</span>
        <div class="hs-knob" data-help="lisp-guard">
          <ModulaKnob
            variant="arc" :size="80" show-value editable
            :model-value="hfGuard" :min="0" :max="100" :step="1" :default-value="D.guard"
            label="Lisp Guard" :color="ACCENT" :format-value="formatGuard" :disabled="!hfPreview"
            title="Lisp guard strength. No cut may take an S further below the voice than this floor, so it never ends up quieter than a normal S sits. Higher is stricter; 0 turns it off. Double-click to reset"
            @update:model-value="syncGuard"
          />
        </div>
      </div>

      <span class="hs-rule" aria-hidden="true"></span>

      <!-- ADVANCED: a manual offset on the threshold Amount sets, both modes. -->
      <div class="hs-group">
        <span class="m-caption hs-caption hs-caption-blank" aria-hidden="true">&nbsp;</span>
        <div class="hs-knob" data-help="sensitivity" :class="{ 'is-dim': !hfAdvanced }">
          <ModulaKnob
            variant="arc" :size="80" show-value editable bipolar
            :model-value="hfSensitivity" :min="-SENSITIVITY_MAX_DB" :max="SENSITIVITY_MAX_DB" :step="0.5" :default-value="D.sensitivity"
            label="Sensitivity" :color="ACCENT" :format-value="formatSensitivity" :disabled="!hfPreview || !hfAdvanced"
            title="Moves the threshold Amount sets, in either mode. Up catches quieter S sounds, down leaves borderline ones alone. Only acts while ADVANCED is lit. Double-click to reset"
            @update:model-value="syncSensitivity"
          />
        </div>
        <button
          data-help="advanced"
          type="button" class="hs-auto" :class="{ 'is-on': hfAdvanced }" :disabled="!hfPreview"
          role="switch" :aria-checked="hfAdvanced" :style="{ '--hs-auto': ACCENT }"
          title="Set the threshold by hand with Sensitivity. Off, the De-Esser uses Amount's threshold alone"
          @click="syncAdvanced(!hfAdvanced)"
        ><span class="hs-auto-dot"></span>ADVANCED</button>
      </div>

      <span class="hs-rule" aria-hidden="true"></span>

      <!-- SOFTEN: onsets, not sibilance — last in the chain. -->
      <div class="hs-group" style="display:none">
        <span class="m-caption"></span>
        <div class="hs-knob">
          <ModulaKnob
            variant="small" :size="40" show-value editable
            :model-value="hfSoften" :min="0" :max="SOFTEN_MAX" :step="0.1" :default-value="D.soften"
            label="Soften Transients" :color="ACCENT" :format-value="formatSoften" :disabled="!hfPreview"
            title="Softens sudden attacks: when the band above 500 Hz rises suddenly — a click, a lip smack, a hard T or K — it is turned down for a few milliseconds. It reacts to how suddenly the voice rises, not how loud it is. 0 is off. Double-click to reset"
            @update:model-value="syncSoften"
          />
          <span class="m-note">{{ softenCaption }}</span>
        </div>
      </div>
    </div>

    <!-- ── What it took, and where ───────────────────────────────────────── -->
    <div class="hs-readout" data-help="reduction">
      <span class="hs-total">
        <span class="m-caption">Reduction</span>
        <span class="hs-total-num">{{ fmtCut(shown.total) }}</span>
      </span>
      <span class="hs-split">
        <template v-if="isEvent">
          <span :title="`SMOOTH plays ${EVENT_LOOKAHEAD_MS} ms late: it decides each S before it is heard`">SMOOTH {{ fmtCut(shown.event) }} · +{{ EVENT_LOOKAHEAD_MS }} ms</span>
        </template>
        <template v-else>
          <span>DUCK {{ fmtCut(shown.duck) }}</span>
          <span>EQ {{ fmtCut(shown.eq) }}</span>
        </template>
        <span title="Soften's deepest recent onset cut — a few milliseconds at a time, on top of the reduction. Held for a second so it can be read">SOFT <template v-if="hfSoften > 0">{{ fmtCut(shown.soft) }}</template><span v-else class="hs-off">OFF</span></span>
      </span>
    </div>
    <div class="hs-scope" data-help="scope">
      <DeEsserScope
        :data-fn="getScope"
        :envelope-fn="envelope"
        :window-seconds="HF_SCOPE_SECONDS * 2"
        :accent="ACCENT"
        :held="!isPlaying"
        :height="124"
        title="De-Esser activity: the waveform, shaded wherever it de-essed — playhead at the centre, played audio to its left, audio about to play to its right"
        @request-play="togglePlayback"
      />
    </div>
  </FloatingWindow>
</template>

<style scoped>
.hs-top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: start;
}
.hs-meter {
  display: flex;
  justify-content: center;
  padding: 0 4px;
}
.hs-panel {
  margin-top: 12px;
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 18px 14px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.hs-group {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.hs-caption { display: flex; align-items: center; gap: 6px; }
.hs-knobs { display: flex; gap: 16px; }
.hs-knob {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
}
.hs-knob.is-dim { opacity: .45; }
.hs-rule {
  align-self: stretch;
  width: 1px;
  background: rgba(0, 0, 0, .35);
  box-shadow: 1px 0 0 rgba(255, 255, 255, .04);
}
.hs-auto {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 9px; border: 0; border-radius: 6px; cursor: pointer;
  background: linear-gradient(180deg, #34383e, #25282d);
  box-shadow: 0 2px 4px rgba(0, 0, 0, .55), inset 0 1px 0 rgba(255, 255, 255, .1), 0 0 0 1px rgba(0, 0, 0, .5);
  font: 600 10px/1 var(--m-font-mono); letter-spacing: .08em; color: var(--m-ink-3, #8a929a);
  transition: color .12s ease, background .12s ease;
}
.hs-auto:hover:not(:disabled) { color: var(--m-ink-2, #c3c9cf); background: linear-gradient(180deg, #3b4047, #2a2e33); }
.hs-auto:active:not(:disabled) { box-shadow: inset 0 1px 3px rgba(0, 0, 0, .7), 0 0 0 1px rgba(0, 0, 0, .5); }
.hs-auto:disabled { opacity: .4; cursor: default; }
.hs-auto-dot { width: 6px; height: 6px; border-radius: 50%; background: rgba(0, 0, 0, .5); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .18); }
.hs-auto.is-on { color: var(--hs-auto); box-shadow: inset 0 1px 3px rgba(0, 0, 0, .6), 0 0 0 1px color-mix(in oklab, var(--hs-auto) 45%, #000); }
.hs-auto.is-on .hs-auto-dot { background: var(--hs-auto); box-shadow: 0 0 6px var(--hs-auto); }
.hs-lamp {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}
.hs-readout {
  margin: 14px 2px 8px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.hs-total { display: flex; align-items: baseline; gap: 12px; }
.hs-total-num {
  min-width: 92px;
  font: 700 19px/1 var(--m-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--m-accent);
}
.hs-split {
  display: flex;
  gap: 18px;
  font: 600 10px/1 var(--m-font-mono);
  letter-spacing: .08em;
  font-variant-numeric: tabular-nums;
  color: var(--m-ink-3);
}
.hs-off { color: var(--m-ink-4); }
.hs-scope {
  padding: 3px;
  border-radius: 9px;
  background: #0b0e13;
  box-shadow: var(--m-shadow-well), 0 0 0 1px #1c222c;
}
</style>
