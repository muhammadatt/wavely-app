<script setup>
/**
 * The De-Esser's THR meter (owner, December 2026; captioned THR, not DET,
 * because OUT already reads DET while MONITOR plays): the detector's level right
 * now against the threshold, with the threshold as a handle on it — where
 * Sensitivity is set. It sits in 01 DETECT beside the display (owner), a
 * readout on top, the bar, a caption under it; `compact` tightens the margins.
 *
 *   bar      — the detector's reading, dB re the threshold AUTO uses
 *              (deEsserDetMeter.js); coral above the handle. In NATURAL a
 *              reading the detector did not call an S is drawn dim and never
 *              coral, since NATURAL cuts nothing else
 *   tick     — LAST S, held 1.5 s; the readout shows how far over (+) or
 *              under (−) the line it was
 *   handle   — the amber threshold: drag it (relative, so a press never
 *              jumps), arrows, double-click / Delete for AUTO
 *              (DeEsserThresholdOverlay takes the input)
 * Frozen while the transport is stopped, so the handle can be set against the
 * last S.
 */
import { computed, ref, watch } from 'vue'
import { useMeterFrame } from './ballistics.js'
import { createDetMeter, DET_METER_FLOOR_DB, DET_METER_TOP_DB } from '../../audio/deEsserDetMeter.js'
import DeEsserThresholdOverlay from '../panels/DeEsserThresholdOverlay.vue'

const props = defineProps({
  /** Returns the detector's last post `{ lvl, thr, sib }`, or null. */
  detFn: { type: Function, required: true },
  /** The Sensitivity in effect, dB (0 while AUTO). */
  sensitivity: { type: Number, default: 0 },
  auto: { type: Boolean, default: true },
  range: { type: Number, default: 12 },
  disabled: { type: Boolean, default: false },
  /** The transport is stopped: hold the reading. */
  held: { type: Boolean, default: false },
  /** The well's height, px (the GR well's). */
  height: { type: Number, default: 155 },
  /** Tight margins, so readout, well and caption fit beside the band strip (its height + 40 px). */
  compact: { type: Boolean, default: false },
  /** Changing it (the mode) clears the meter: the two modes' levels are not comparable. */
  resetKey: { type: [String, Number], default: null },
  overColor: { type: String, default: '#ff6b57' },
  lineColor: { type: String, default: '#e8a33d' },
})

const emit = defineEmits(['update:sensitivity', 'auto'])

const SPAN = DET_METER_TOP_DB - DET_METER_FLOOR_DB
/** The track's padding inside the well, px (as the GR well's). */
const PAD = 3

const canvasEl = ref(null)
const hot = ref(false)
const meter = createDetMeter()
const lastS = ref(null)

watch(() => [props.detFn, props.resetKey], () => { meter.clear(); lastS.value = null })

const unit = db => Math.min(1, Math.max(0, (db - DET_METER_FLOOR_DB) / SPAN))
/** The handle, % from the top of the track. */
const handlePct = computed(() => (1 - unit(-props.sensitivity)) * 100)
const zeroPct = (1 - unit(0)) * 100

useMeterFrame((dtMs) => {
  meter.step(props.detFn?.() ?? null, props.sensitivity, dtMs, props.held)
  const over = meter.peak == null ? null : Math.round((meter.peak + props.sensitivity) * 10) / 10
  if (over !== lastS.value) lastS.value = over
  draw()
})

function draw() {
  const canvas = canvasEl.value
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (w === 0 || h === 0) return
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr
    canvas.height = h * dpr
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = '#2a313b'
  ctx.fillRect(0, 0, w, h)

  const yOf = db => (1 - unit(db)) * h
  const yLine = yOf(-props.sensitivity)
  if (meter.level > -Infinity) {
    const y = yOf(meter.level)
    if (!meter.sib) {
      ctx.fillStyle = 'rgba(160,168,176,.45)'
      ctx.fillRect(0, y, w, h - y)
    } else {
      ctx.fillStyle = '#c9d0d6'
      ctx.fillRect(0, Math.max(y, yLine), w, h - Math.max(y, yLine))
      if (y < yLine) {
        ctx.fillStyle = props.overColor
        ctx.fillRect(0, y, w, yLine - y)
      }
    }
  }
  // Rungs, as the GR bar's.
  ctx.fillStyle = '#0b0e13'
  for (let y = 4; y < h; y += 6) ctx.fillRect(0, y, w, 2)
  // LAST S.
  if (meter.peak != null) {
    const y = Math.round(yOf(meter.peak))
    ctx.fillStyle = meter.peak > -props.sensitivity ? props.overColor : '#eaf6f8'
    ctx.fillRect(0, y - 1, w, 2)
  }
}

const fmtOver = v => (v == null ? '—' : Math.abs(v) < 0.05 ? '0.0' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`)
</script>

<template>
  <div class="dm" :class="{ 'is-disabled': disabled, 'is-compact': compact }">
    <span
      class="dm-num" :class="{ 'is-over': lastS != null && lastS > 0 }"
      title="LAST S: how far over (+) or under (−) the threshold the last S was"
    >{{ fmtOver(lastS) }}</span>
    <!-- data-help on the well, not the drag layer: the layer paints nothing, so
         the help screenshots could not measure it (the meter is the control). -->
    <div class="dm-well" data-help="sensitivity" :style="{ height: `${height}px`, padding: `${PAD}px` }">
      <div class="dm-track">
        <canvas ref="canvasEl" class="dm-canvas" aria-hidden="true"></canvas>
        <!-- The threshold AUTO uses: faint, so an offset reads against it. -->
        <div class="dm-zero" :style="{ top: `${zeroPct}%` }"></div>
      </div>
      <div class="dm-handle" :class="{ 'is-hot': hot, 'is-auto': auto }" :style="{ top: `calc(${PAD}px + (100% - ${2 * PAD}px) * ${handlePct / 100})`, '--c': lineColor }">
        <span class="dm-grip dm-grip--l"></span>
        <span class="dm-grip dm-grip--r"></span>
      </div>
      <DeEsserThresholdOverlay
        class="dm-input"
        :sensitivity="sensitivity"
        :auto="auto"
        :range="range"
        :disabled="disabled"
        :db-span="SPAN"
        @hot="hot = $event"
        @update:sensitivity="emit('update:sensitivity', $event)"
        @auto="emit('auto')"
      />
    </div>
    <span class="dm-cap">THR</span>
    <!-- The meter's own AUTO (the parent's pill), so it reads as this control's. -->
    <div v-if="$slots.below" class="dm-below"><slot name="below" /></div>
  </div>
</template>

<style scoped>
.dm { display: flex; flex-direction: column; align-items: center; }
.dm.is-disabled { opacity: .55; }
.dm-num {
  box-sizing: content-box; width: 5ch; padding: 4px; border-radius: 5px; text-align: center;
  font: 500 11px/1 var(--m-font-mono); font-variant-numeric: tabular-nums; color: #eaf6f8;
  background: #1a1c20; box-shadow: inset 0 2px 5px rgba(0, 0, 0, .8), 0 1px 0 rgba(255, 255, 255, .05);
}
.dm-num.is-over { color: #ff8a7a; }
.dm-cap { margin-top: 14px; font: 600 9px/1 var(--m-font-ui); letter-spacing: .14em; color: #f2ba62; }
.dm-well {
  position: relative;
  margin-top: 14px;
  width: 30px; box-sizing: border-box; border-radius: 6px;
  background: #0b0e13; box-shadow: inset 0 0 0 1px #1c222c;
}
.dm.is-compact .dm-well, .dm.is-compact .dm-cap { margin-top: 6px; }
.dm-below { margin-top: 6px; }
.dm-track { position: relative; height: 100%; border-radius: 3px; overflow: hidden; }
.dm-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.dm-zero {
  position: absolute; left: 0; right: 0; height: 0;
  border-top: 1px dashed rgba(255, 255, 255, .28);
  pointer-events: none;
}
/* The handle: a line across the well with a grip either side, standing out
   past it so it can be found and grabbed. */
.dm-handle {
  position: absolute; left: -5px; right: -5px; height: 2px; margin-top: -1px;
  background: var(--c);
  box-shadow: 0 0 6px color-mix(in srgb, var(--c) 60%, transparent);
  pointer-events: none;
}
.dm-handle.is-hot { height: 3px; margin-top: -1.5px; }
.dm-grip {
  position: absolute; top: 50%; width: 0; height: 0;
  border-top: 5px solid transparent; border-bottom: 5px solid transparent;
  transform: translateY(-50%);
}
.dm-grip--l { left: -4px; border-left: 6px solid var(--c); }
.dm-grip--r { right: -4px; border-right: 6px solid var(--c); }
.dm-input { left: -10px; right: -10px; }
.dm-input:focus-visible { box-shadow: inset 0 0 0 1px rgba(232, 163, 61, .55); border-radius: 6px; }
</style>
