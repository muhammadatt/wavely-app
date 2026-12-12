<script setup>
/**
 * The De-Esser's "S over threshold" meter (owner, December 2026): every recent
 * S as a stem from the threshold line to how far it went past it, newest on
 * the right. The line IS the Sensitivity control: drag it down to catch
 * quieter S's, up to leave borderline ones alone.
 *
 * WHY NOT A LINE ON THE SPECTRUM: a level line drawn over the band's spectrum
 * would claim the detector compares that picture with it, and it does not —
 * the threshold follows the file's level (and, in CLASSIC, the voice), and the
 * spectrum is an average. Here the axis is the one the decision is made on:
 * dB over the threshold Amount sets, as each kernel reports it (`takeS`). An S
 * is plotted where it was; moving the line never moves the dots, only which
 * side of it they fall, and a stem above the line is an S that would be cut.
 *
 * Draws only: the panel hands it the events and the Sensitivity, and gets
 * back `update:sensitivity` (dB, ±max) and `auto` (double-click).
 */
import { computed, ref } from 'vue'

const props = defineProps({
  /** Recent S's, oldest first: { over, cut, held } in dB. */
  events: { type: Array, default: () => [] },
  /** Sensitivity in effect, dB (0 while AUTO). */
  sensitivity: { type: Number, default: 0 },
  auto: { type: Boolean, default: true },
  max: { type: Number, default: 12 },
  disabled: { type: Boolean, default: false },
  width: { type: Number, default: 150 },
  height: { type: Number, default: 160 },
  slots: { type: Number, default: 24 },
})
const emit = defineEmits(['update:sensitivity', 'auto'])

// The axis: dB over the Amount threshold. Measured on two narration clips the
// S's reach ~+26 dB in CLASSIC and ~+20 in SMOOTH, the misses −12; the line
// travels ±max (−sensitivity) inside it.
const TOP_DB = 25
const BOTTOM_DB = -15
const PAD_T = 8
const PAD_B = 8
const AXIS_W = 22
const GRID = [20, 10, 0, -10]

const plotH = computed(() => props.height - PAD_T - PAD_B)
const plotW = computed(() => props.width - AXIS_W - 6)
const yOf = db => PAD_T + ((TOP_DB - Math.max(BOTTOM_DB, Math.min(TOP_DB, db))) / (TOP_DB - BOTTOM_DB)) * plotH.value
const dbOf = y => TOP_DB - ((y - PAD_T) / plotH.value) * (TOP_DB - BOTTOM_DB)

/** Where the line sits: an S above it is cut. */
const lineDb = computed(() => -props.sensitivity)
const lineY = computed(() => yOf(lineDb.value))

const stems = computed(() => {
  const list = props.events.slice(-props.slots)
  const step = plotW.value / props.slots
  const n = list.length
  return list.map((e, i) => {
    const age = n - 1 - i
    const x = AXIS_W + plotW.value - step * (age + 0.5)
    const passed = e.over > lineDb.value
    return {
      key: `${i}`,
      x,
      y: yOf(e.over),
      passed,
      guarded: e.held >= 1,
      opacity: 0.35 + 0.65 * (1 - age / props.slots),
    }
  })
})

const fmt = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} dB`
const readout = computed(() => (props.auto ? 'AUTO' : fmt(props.sensitivity)))

// ── Dragging the line ────────────────────────────────────────────────────
const svg = ref(null)
const dragging = ref(false)
function sensAt(clientY) {
  const r = svg.value.getBoundingClientRect()
  const y = ((clientY - r.top) / r.height) * props.height
  const s = Math.round(-dbOf(y) * 2) / 2
  return Math.max(-props.max, Math.min(props.max, s))
}
function onDown(e) {
  if (props.disabled || e.button > 0) return
  e.preventDefault()
  dragging.value = true
  e.currentTarget.setPointerCapture?.(e.pointerId)
  emit('update:sensitivity', sensAt(e.clientY))
}
function onMove(e) {
  if (!dragging.value) return
  emit('update:sensitivity', sensAt(e.clientY))
}
function onUp() { dragging.value = false }
function onKey(e) {
  if (props.disabled) return
  const step = e.shiftKey ? 3 : 0.5
  let s = props.sensitivity
  // The line moves the way the key points: Up raises it (less sensitive).
  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') s -= step
  else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') s += step
  else if (e.key === 'Home') s = -props.max
  else if (e.key === 'End') s = props.max
  else return
  e.preventDefault()
  emit('update:sensitivity', Math.max(-props.max, Math.min(props.max, s)))
}
</script>

<template>
  <div class="sm" :class="{ 'is-disabled': disabled }">
    <svg
      ref="svg"
      class="sm-plot" :class="{ 'is-dragging': dragging }"
      :viewBox="`0 0 ${width} ${height}`" :width="width" :height="height"
      role="slider" :tabindex="disabled ? -1 : 0"
      aria-label="Sensitivity: the threshold line"
      :aria-valuemin="-max" :aria-valuemax="max" :aria-valuenow="sensitivity" :aria-valuetext="readout"
      :aria-disabled="disabled"
      @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp"
      @dblclick="!disabled && emit('auto')" @keydown="onKey"
    >
      <!-- grid: dB over the threshold Amount sets -->
      <g class="sm-grid">
        <template v-for="g in GRID" :key="g">
          <line :x1="AXIS_W" :x2="width - 4" :y1="yOf(g)" :y2="yOf(g)" :class="{ 'is-zero': g === 0 }" />
          <text :x="AXIS_W - 4" :y="yOf(g) + 3">{{ g > 0 ? `+${g}` : g }}</text>
        </template>
      </g>
      <!-- the cut side of the line -->
      <rect class="sm-zone" :x="AXIS_W" :y="PAD_T" :width="width - 4 - AXIS_W" :height="Math.max(0, lineY - PAD_T)" />
      <!-- the S's: a stem from the line to where each one reached -->
      <g v-for="s in stems" :key="s.key" :opacity="s.opacity">
        <line class="sm-stem" :class="{ 'is-passed': s.passed }" :x1="s.x" :x2="s.x" :y1="lineY" :y2="s.y" />
        <circle class="sm-dot" :class="{ 'is-passed': s.passed, 'is-guarded': s.guarded }" :cx="s.x" :cy="s.y" r="3" />
      </g>
      <!-- the line: Sensitivity -->
      <line class="sm-line" :x1="AXIS_W - 2" :x2="width - 4" :y1="lineY" :y2="lineY" />
      <path class="sm-handle" :d="`M ${width - 4} ${lineY} l -7 -5 v 10 z`" />
    </svg>
  </div>
</template>

<style scoped>
.sm { position: relative; }
.sm-plot {
  display: block; border-radius: 8px; cursor: ns-resize; touch-action: none;
  background: #0b0e13; box-shadow: inset 0 0 0 1px #1c222c, inset 0 2px 8px rgba(0, 0, 0, .85);
}
.sm-plot:focus-visible { outline: 2px solid #7fe9f6; outline-offset: 2px; }
.is-disabled .sm-plot { cursor: default; opacity: .45; }
.sm-grid line { stroke: rgba(255, 255, 255, .06); stroke-width: 1; }
.sm-grid line.is-zero { stroke: rgba(255, 255, 255, .14); stroke-dasharray: 2 3; }
.sm-grid text { fill: #6b747e; font: 500 8px var(--m-font-mono); text-anchor: end; }
.sm-zone { fill: rgba(63, 208, 222, .06); }
.sm-stem { stroke: rgba(255, 255, 255, .22); stroke-width: 2; }
.sm-stem.is-passed { stroke: rgba(63, 208, 222, .7); }
.sm-dot { fill: #59616b; }
.sm-dot.is-passed { fill: #7fe9f6; }
.sm-dot.is-guarded { stroke: #eaf6f8; stroke-width: 1.5; }
.sm-line { stroke: #e8a33d; stroke-width: 1.5; }
.sm-handle { fill: #e8a33d; }
.sm-plot.is-dragging .sm-line, .sm-plot:hover .sm-line { stroke-width: 2.5; }
</style>
