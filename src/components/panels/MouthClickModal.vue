<script setup>
/**
 * ClickTame Mouth De-click (display name; files and ids keep mouth-click).
 *
 * Laid out as the job is done (owner, December 2026: the first face named the
 * kernel's parameters and read as opaque):
 *   DETECT  SENSITIVITY — how faint a click is still caught (OBVIOUS … FAINT).
 *   REPAIR  DEPTH — how much of each click is rebuilt (GENTLE … DEEP): the
 *           repair split turned round, its Hz under the knob; the stored
 *           setting stays `frequency` in Hz (depthOfFrequency /
 *           frequencyOfDepth). CLICK TYPE — TICKS / SMACKS (the `length`
 *           setting, SHORT / LONG).
 * A one-line how-to sits under them. The scope runs the full width: repaired
 * clicks shaded, NEAR MISSES (clicks a higher Sensitivity would catch) as
 * dashed outlines. LISTEN TO REMOVED beside it is DELTA, the same switch as
 * the header's. No IN / OUT meters: removing clicks barely moves the level.
 */
import { computed } from 'vue'
import { useMouthClick } from '../../composables/useMouthClick.js'
import {
  MOUTH_CLICK_DEFAULTS, depthOfFrequency, frequencyOfDepth,
} from '../../audio/mouthClickParams.js'
import { HF_SCOPE_SECONDS } from '../../audio/deEsserScope.js'
import ModulaKnob from '../modula/ModulaKnob.vue'
import ModulaSegmented from '../modula/ModulaSegmented.vue'
import DeEsserScope from '../meters/DeEsserScope.vue'
import FloatingWindow from './FloatingWindow.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'
import { useTimelineEnvelope, useScopeTransportHold, useHeldReadings } from '../../composables/useScopeFeeds.js'

defineProps({ z: { type: Number, default: 500 } })

const {
  mcParams, mcPreview, mcDelta, mcClicks, mcRemovedDb,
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
const KNOB = 64

/** The timeline's peak envelope around the playhead, for the scope (useScopeFeeds.js). */
const envelope = useTimelineEnvelope()

// The lamp is HELD: a click is a millisecond, and read raw it flickered past
// unseen. Peak for 0.5 s, then 20 dB/s.
const held = useHeldReadings({
  removed: () => (Number.isFinite(mcRemovedDb.value) ? Math.max(0, mcRemovedDb.value + 60) : 0),
}, { holdMs: 500, fallPerSec: 20 })
const lampOn = computed(() => Math.min(1, held.value.removed / 30))

const lampStyle = computed(() => ({
  background: lampOn.value > 0.05 ? ACCENT : 'rgba(255,255,255,.16)',
  opacity: lampOn.value > 0.05 ? 0.45 + 0.55 * lampOn.value : 1,
  boxShadow: lampOn.value > 0.05 ? `0 0 ${Math.round(3 + 5 * lampOn.value)}px ${ACCENT}` : 'none',
}))

const CLICK_TYPES = [
  { value: 'short', label: 'TICKS', title: 'Dry ticks and short clicks' },
  { value: 'long', label: 'SMACKS', title: 'Wet lip smacks with a tail: reaches further past each click' },
]

const depth = computed(() => depthOfFrequency(mcParams.frequency))
const fmtHz = hz => (hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`)
const fmtDepth = d => `above ${fmtHz(frequencyOfDepth(d))}`
const fmtSens = v => `${Math.round(v)}`
/** Typed entry on the Depth knob is a frequency: "2.5k" or "2500". */
function parseDepth(t) {
  const m = String(t).trim().match(/^(-?\d*\.?\d+)\s*(k)?/i)
  if (!m) return NaN
  return depthOfFrequency(parseFloat(m[1]) * (m[2] ? 1000 : 1))
}
</script>

<template>
  <FloatingWindow
    window-id="mouth-click"
    :z="z"
    :width="600"
    :accent="ACCENT"
    design="modula"
    brand-lead="CLICKTAME"
    brand-tail="MOUTH DE-CLICK"
    :engaged="mcPreview"
    show-delta
    :delta="mcDelta"
    :delta-disabled="!mcPreview"
    delta-title="Hear only what is being removed"
    show-preview
    previewable
    :previewing="isPlaying"
    show-apply
    :apply-disabled="!mcPreview"
    apply-disabled-hint="Turn ClickTame Mouth De-click on to apply it"
    @toggle-engaged="togglePreview"
    @toggle-delta="toggleDelta"
    @toggle-preview="togglePlayback"
    @apply="applyAndClose"
    @close="close"
  >
    <div class="mc-display">
      <div class="mc-scope" data-help="scope">
        <DeEsserScope
          :data-fn="getScope"
          :envelope-fn="envelope"
          :window-seconds="HF_SCOPE_SECONDS * 2"
          :accent="ACCENT"
          :plosive-color="ACCENT"
          :legend="{ treated: null, plosive: 'REMOVED', guard: null }"
          near-miss="MISSED"
          :held="!isPlaying"
          :height="170"
          title="Shaded: clicks removed. Dashed: clicks a higher Sensitivity would catch. Playhead at the centre."
          @request-play="togglePlayback"
        />
      </div>
      <div class="mc-counts">
        <span class="mc-count" data-help="clicks-count" title="Clicks removed since RESET">
          <span class="mc-lamp" :style="lampStyle" aria-hidden="true"></span>
          CLICKS REMOVED <span class="mc-count-num">{{ mcClicks }}</span>
        </span>
        <button
          data-help="reset"
          type="button" class="mc-btn m-focusable" :disabled="!mcPreview"
          title="Zero the counter"
          @click="resetCount"
        >RESET</button>
        <button
          data-help="listen"
          type="button" class="mc-btn mc-listen m-focusable" :class="{ 'is-on': mcDelta }"
          :disabled="!mcPreview" :aria-pressed="mcDelta"
          title="Hear only what is being removed: short ticks, never words"
          @click="toggleDelta"
        ><span class="mc-listen-lamp" aria-hidden="true"></span>LISTEN TO REMOVED</button>
      </div>
    </div>

    <div class="mc-panel">
      <section class="mc-group">
        <h3 class="mc-head">Detect</h3>
        <div class="mc-group-body">
          <div class="mc-knob" data-help="sensitivity">
            <ModulaKnob
              variant="small" :size="KNOB" show-value editable
              :model-value="mcParams.sensitivity" :min="0" :max="100" :step="1"
              :default-value="D.sensitivity" label="Sensitivity" :color="ACCENT" :format-value="fmtSens" :disabled="!mcPreview"
              title="How faint a click is still caught. Double-click to reset"
              @update:model-value="v => syncParam('sensitivity', v)"
            />
            <span class="mc-end mc-end--lo" aria-hidden="true">OBVIOUS</span>
            <span class="mc-end mc-end--hi" aria-hidden="true">FAINT</span>
          </div>
        </div>
      </section>

      <div class="mc-rule" aria-hidden="true"></div>

      <section class="mc-group">
        <h3 class="mc-head">Repair</h3>
        <div class="mc-group-body">
          <div class="mc-knob" data-help="depth">
            <ModulaKnob
              variant="small" :size="KNOB" show-value editable :parse-value="parseDepth"
              :model-value="depth" :min="0" :max="100" :step="1"
              :default-value="depthOfFrequency(D.frequency)" label="Depth" :color="ACCENT" :format-value="fmtDepth" :disabled="!mcPreview"
              title="How much of each click is rebuilt. Double-click to reset"
              @update:model-value="v => syncParam('frequency', frequencyOfDepth(v))"
            />
            <span class="mc-end mc-end--lo" aria-hidden="true">GENTLE</span>
            <span class="mc-end mc-end--hi" aria-hidden="true">DEEP</span>
          </div>
          <div class="mc-type" data-help="click-type">
            <ModulaSegmented
              :model-value="mcParams.length" :options="CLICK_TYPES"
              aria-label="Click type" :color="ACCENT" :disabled="!mcPreview"
              @update:model-value="v => syncParam('length', v)"
            />
            <span class="m-caption">Click type</span>
          </div>
        </div>
      </section>

      <p class="mc-howto">
        Raise <b>Sensitivity</b> until every click is shaded ·
        <b>Listen to removed</b>: only ticks
      </p>
    </div>
  </FloatingWindow>
</template>

<style scoped>
.mc-display {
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
  gap: 10px;
  font: 600 10px/1 var(--m-font-mono);
  letter-spacing: .08em;
  color: var(--m-ink-3);
}
.mc-count { display: inline-flex; align-items: center; gap: 7px; margin-right: auto; }
.mc-count-num {
  min-width: 28px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  color: var(--m-ink, #e6eaee);
}
.mc-lamp {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}
.mc-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  border: 0;
  border-radius: 7px;
  cursor: pointer;
  background: linear-gradient(180deg, #34383e, #25282d);
  box-shadow: 0 2px 4px rgba(0, 0, 0, .55), inset 0 1px 0 rgba(255, 255, 255, .1), 0 0 0 1px rgba(0, 0, 0, .5);
  font: 600 10px/1 var(--m-font-mono);
  letter-spacing: .08em;
  color: var(--m-ink-3, #8a929a);
}
.mc-btn:hover:not(:disabled) { color: var(--m-ink-2, #c3c9cf); }
.mc-btn:disabled { opacity: .4; cursor: default; }
.mc-listen-lamp {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: rgba(255, 255, 255, .16);
}
.mc-listen.is-on { color: var(--m-ink, #e6eaee); }
.mc-listen.is-on .mc-listen-lamp { background: #6fd3c1; box-shadow: 0 0 6px #6fd3c1; }

.mc-panel {
  margin-top: 12px;
  display: grid;
  grid-template-columns: auto 1px 1fr;
  column-gap: 22px;
  row-gap: 12px;
  padding: 12px 20px 14px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.mc-group { display: flex; flex-direction: column; align-items: center; gap: 10px; }
.mc-head {
  margin: 0;
  font: 700 10px/1 var(--m-font-mono);
  letter-spacing: .22em;
  text-transform: uppercase;
  color: var(--m-ink-2, #c3c9cf);
}
.mc-group-body { display: flex; align-items: flex-start; gap: 24px; }
.mc-rule { background: rgba(255, 255, 255, .08); }
/* A knob with words at the two ends of its travel, as hardware engraves them. */
.mc-knob {
  position: relative;
  width: 160px;
  display: flex;
  justify-content: center;
}
.mc-end {
  position: absolute;
  top: 48px;
  width: 46px;
  font: 600 8.5px/1 var(--m-font-mono);
  letter-spacing: .08em;
  color: var(--m-ink-3, #8a929a);
  pointer-events: none;
}
.mc-end--lo { left: 0; text-align: right; }
.mc-end--hi { right: 0; text-align: left; }
.mc-type {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding-top: 18px;
}
.mc-howto {
  grid-column: 1 / -1;
  margin: 0;
  padding-top: 10px;
  border-top: 1px solid rgba(255, 255, 255, .06);
  text-align: center;
  font: 500 10.5px/1.5 var(--m-font-mono);
  color: var(--m-ink-3, #8a929a);
}
.mc-howto b { font-weight: 600; color: var(--m-ink-2, #c3c9cf); }
</style>
