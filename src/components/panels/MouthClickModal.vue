<script setup>
/**
 * Mouth De-Click.
 *
 * Three live controls: SENSITIVITY (how far a top-band burst must stand over its
 * surroundings to be taken for a click), FREQUENCY (the repair's split — only
 * the band above it is rebuilt over a click) and LENGTH (SHORT / LONG, how far
 * past its peak a repair may reach). Read mouthClickProcessor.js
 * for the design.
 *
 * The scope is the De-Esser's: the waveform around the playhead, shaded
 * wherever a click was repaired. The counter is clicks repaired since RESET.
 * DELTA plays only what was removed — it should be a string of ticks, never
 * words — and never reaches the apply path.
 */
import { computed } from 'vue'
import { useMouthClick } from '../../composables/useMouthClick.js'
import {
  MOUTH_CLICK_DEFAULTS, FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ, MOUTH_CLICK_LATENCY_MS,
} from '../../audio/mouthClickParams.js'
import { HF_SCOPE_SECONDS } from '../../audio/deEsserScope.js'
import ModulaKnob from '../modula/ModulaKnob.vue'
import ModulaSegmented from '../modula/ModulaSegmented.vue'
import LevelMeter from '../meters/LevelMeter.vue'
import DeEsserScope from '../meters/DeEsserScope.vue'
import FloatingWindow from './FloatingWindow.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'
import { useTimelineEnvelope, useScopeTransportHold, useHeldReadings } from '../../composables/useScopeFeeds.js'

defineProps({ z: { type: Number, default: 500 } })

const {
  mcParams, mcPreview, mcDelta, mcClicks, mcRemovedDb, mcInputLevels, mcOutputLevels,
  togglePreview, syncParam, toggleDelta, getScope, holdScope, clearScope, resetCount,
  apply, teardown, closeModal,
} = useMouthClick()

const D = MOUTH_CLICK_DEFAULTS

// Engage on open, Preview = Play / Stop, close and apply-then-close: the
// shared plugin-window behaviour (usePluginWindow.js).
const { isPlaying, togglePlayback, close, applyAndClose } = usePluginWindow({
  engaged: mcPreview,
  toggle: togglePreview,
  apply,
  teardown,
  closeModal,
})

// The scope freezes while the transport is stopped and starts over if
// playback resumes elsewhere (useScopeFeeds.js, the De-Esser's rule).
useScopeTransportHold({ engaged: mcPreview, holdScope, clearScope })

const ACCENT = '#6fd3c1'
const METER_H = 168

/** The timeline's peak envelope around the playhead, for the scope (useScopeFeeds.js). */
const envelope = useTimelineEnvelope()

// The lamp and the REMOVED readout are HELD: a click is a millisecond, and
// read raw it flickered past unseen. Peak for 0.5 s, then 20 dB/s.
const held = useHeldReadings({
  removed: () => (Number.isFinite(mcRemovedDb.value) ? Math.max(0, mcRemovedDb.value + 60) : 0),
}, { holdMs: 500, fallPerSec: 20 })
const removedShown = computed(() => held.value.removed)
const lampOn = computed(() => Math.min(1, removedShown.value / 30))

const lampStyle = computed(() => ({
  background: lampOn.value > 0.05 ? ACCENT : 'rgba(255,255,255,.16)',
  opacity: lampOn.value > 0.05 ? 0.45 + 0.55 * lampOn.value : 1,
  boxShadow: lampOn.value > 0.05 ? `0 0 ${Math.round(3 + 5 * lampOn.value)}px ${ACCENT}` : 'none',
}))

const removedText = computed(() => (removedShown.value > 0.05 ? `${(removedShown.value - 60).toFixed(0)} dBFS` : '—'))

const LENGTH_OPTIONS = [
  { value: 'short', label: 'SHORT', title: 'Ticks and short clicks: a repair reaches at most 8 ms past the click' },
  { value: 'long', label: 'LONG', title: 'Wet lip smacks: a repair reaches up to 16 ms past the click, and can take a little of the sound after it' },
]

const fmtHz = v => (v >= 1000 ? `${(v / 1000).toFixed(2)}k Hz` : `${Math.round(v)} Hz`)
const fmtPct = v => `${Math.round(v)}`
/** Typed entry for a frequency: "2.5k" or "2500". */
function parseHz(t) {
  const m = String(t).trim().match(/^(-?\d*\.?\d+)\s*(k)?/i)
  if (!m) return NaN
  return parseFloat(m[1]) * (m[2] ? 1000 : 1)
}
</script>

<template>
  <FloatingWindow
    window-id="mouth-click"
    :z="z"
    :width="640"
    :accent="ACCENT"
    design="modula"
    brand-lead="MOUTH"
    brand-tail="DE-CLICK"
    :engaged="mcPreview"
    show-delta
    :delta="mcDelta"
    :delta-disabled="!mcPreview"
    delta-title="Hear only what is being removed — it should be a string of short ticks, never words. Monitoring only; Apply always renders the processed audio."
    show-preview
    previewable
    :previewing="isPlaying"
    show-apply
    :apply-disabled="!mcPreview"
    apply-disabled-hint="Turn Mouth De-Click on to apply it"
    @toggle-engaged="togglePreview"
    @toggle-delta="toggleDelta"
    @toggle-preview="togglePlayback"
    @apply="applyAndClose"
    @close="close"
  >
    <div class="mc-grid">
      <div class="mc-meter" data-help="in-meter">
        <LevelMeter variant="modula" scale-side="left" :levels="mcInputLevels" label="IN" :height="METER_H" />
      </div>

      <div class="mc-display">
        <div class="mc-scope" data-help="scope">
          <DeEsserScope
            :data-fn="getScope"
            :envelope-fn="envelope"
            :window-seconds="HF_SCOPE_SECONDS * 2"
            :accent="ACCENT"
            :plosive-color="ACCENT"
            :legend="{ treated: null, plosive: 'CLICK', guard: null }"
            :held="!isPlaying"
            :height="160"
            title="Mouth De-Click activity: the waveform, shaded wherever a click was repaired — playhead at the centre, played audio to its left, audio about to play to its right"
            @request-play="togglePlayback"
          />
        </div>
        <div class="mc-counts">
          <span class="mc-count" data-help="clicks-count">
            <span class="mc-lamp" :style="lampStyle" aria-hidden="true"></span>
            CLICKS <span class="mc-count-num">{{ mcClicks }}</span>
          </span>
          <span class="mc-count" data-help="removed" title="The largest change a repair made just now, held for half a second">
            REMOVED <span class="mc-count-num mc-wide">{{ removedText }}</span>
          </span>
          <button
            data-help="reset"
            type="button" class="mc-reset m-focusable" :disabled="!mcPreview"
            title="Zero the counter"
            @click="resetCount"
          >RESET</button>
        </div>
      </div>

      <div class="mc-meter" data-help="out-meter">
        <LevelMeter variant="modula" scale-side="right" :levels="mcOutputLevels" label="OUT" :height="METER_H" />
      </div>
    </div>

    <div class="mc-panel">
      <ModulaKnob
        data-help="sensitivity"
        variant="small" :size="60" show-value editable
        :model-value="mcParams.sensitivity" :min="0" :max="100" :step="1"
        :default-value="D.sensitivity" label="Sensitivity" :color="ACCENT" :format-value="fmtPct" :disabled="!mcPreview"
        title="How easily a click is caught: how far a top-end burst must stand over the sound around it. The voice's own pulses repeat every period and are left alone. Double-click to reset"
        @update:model-value="v => syncParam('sensitivity', v)"
      />
      <ModulaKnob
        data-help="frequency"
        variant="small" :size="60" show-value editable :parse-value="parseHz"
        :model-value="mcParams.frequency" :min="FREQUENCY_MIN_HZ" :max="FREQUENCY_MAX_HZ" :step="10" scale="log"
        :default-value="D.frequency" label="Frequency" :color="ACCENT" :format-value="fmtHz" :disabled="!mcPreview"
        title="Only the band above this is rebuilt over a click; everything below is left exactly as it was. Lower takes more of a click's body, higher leaves more of the voice untouched. Double-click to reset"
        @update:model-value="v => syncParam('frequency', v)"
      />
      <div class="mc-length" data-help="length">
        <ModulaSegmented
          :model-value="mcParams.length" :options="LENGTH_OPTIONS"
          aria-label="Click length" :color="ACCENT" :disabled="!mcPreview"
          @update:model-value="v => syncParam('length', v)"
        />
        <span class="m-caption">Length</span>
      </div>
      <p class="mc-note">Runs {{ MOUTH_CLICK_LATENCY_MS }} ms behind to look ahead at each click.</p>
    </div>
  </FloatingWindow>
</template>

<style scoped>
.mc-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 10px;
  align-items: start;
}
.mc-meter {
  display: flex;
  justify-content: center;
  padding: 12px 4px;
}
.mc-display {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.mc-scope {
  padding: 3px;
  border-radius: 9px;
  background: #0b0e13;
  box-shadow: var(--m-shadow-well), 0 0 0 1px #1c222c;
}
.mc-counts {
  display: flex;
  align-items: center;
  gap: 18px;
  font: 600 10px/1 var(--m-font-mono);
  letter-spacing: .08em;
  color: var(--m-ink-3);
}
.mc-count { display: inline-flex; align-items: center; gap: 7px; }
.mc-count-num {
  min-width: 28px;
  font-variant-numeric: tabular-nums;
  color: var(--m-ink-2, #c3c9cf);
}
.mc-wide { min-width: 64px; }
.mc-lamp {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}
.mc-reset {
  margin-left: auto;
  padding: 4px 9px;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  background: linear-gradient(180deg, #34383e, #25282d);
  box-shadow: 0 2px 4px rgba(0, 0, 0, .55), inset 0 1px 0 rgba(255, 255, 255, .1), 0 0 0 1px rgba(0, 0, 0, .5);
  font: 600 10px/1 var(--m-font-mono);
  letter-spacing: .08em;
  color: var(--m-ink-3, #8a929a);
}
.mc-reset:hover:not(:disabled) { color: var(--m-ink-2, #c3c9cf); }
.mc-reset:disabled { opacity: .4; cursor: default; }
.mc-panel {
  margin-top: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 36px;
  padding: 12px 16px 14px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.mc-length {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.mc-note {
  margin: 0;
  max-width: 150px;
  font: 500 10px/1.4 var(--m-font-mono);
  color: var(--m-ink-3, #8a929a);
}
</style>
