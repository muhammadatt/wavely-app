<script setup>
/**
 * The De-Esser's threshold control: an invisible layer over the detector's
 * band on the frequency strip. The LINE itself is drawn by DeEsserSpectrum,
 * on the spectrum's own scale, so the part of the spectrum that rises above
 * it - what is setting the detector off - can be drawn in colour. (A separate
 * band-level bar on its own axis came first; the owner wanted the threshold
 * read against the spectrum, December 2026.)
 *
 * Drag anywhere over the band, or use the arrow keys, to set Sensitivity. Up
 * raises the line, so fewer S's are cut. Double-click (or Delete) returns it
 * to AUTO. A drag is RELATIVE: the line follows the finger from wherever it
 * was, so a press never makes it jump.
 */
import { ref, watch } from 'vue'

const props = defineProps({
  /** The Sensitivity in effect, dB (0 while AUTO). */
  sensitivity: { type: Number, default: 0 },
  auto: { type: Boolean, default: true },
  range: { type: Number, default: 12 },
  disabled: { type: Boolean, default: false },
  /** The dB span of the spectrum drawn behind, top to bottom (the drag's scale). */
  dbSpan: { type: Number, default: 80 },
})

const emit = defineEmits(['update:sensitivity', 'auto', 'hot'])

const rootEl = ref(null)
const dragging = ref(null)
const focused = ref(false)
watch(() => Boolean(dragging.value) || focused.value, hot => emit('hot', hot))

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const fmt = db => (Math.abs(db) < 0.05 ? '0.0 dB' : `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} dB`)

function onDown(e) {
  if (props.disabled) return
  e.preventDefault()
  e.currentTarget.setPointerCapture(e.pointerId)
  e.currentTarget.focus({ preventScroll: true })
  const h = rootEl.value.clientHeight || 1
  dragging.value = { y0: e.clientY, sens0: props.sensitivity, pxPerDb: h / props.dbSpan }
}
function onMove(e) {
  const g = dragging.value
  if (!g) return
  const step = e.shiftKey ? 0.1 : 0.5
  const up = (g.y0 - e.clientY) / g.pxPerDb
  set(Math.round((g.sens0 - up) / step) * step)
}
function onUp(e) {
  if (!dragging.value) return
  try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* not captured */ }
  dragging.value = null
}
function set(sens) {
  const v = clamp(sens, -props.range, props.range)
  if (v !== props.sensitivity || props.auto) emit('update:sensitivity', v)
}
function onKey(e) {
  if (props.disabled) return
  const step = e.shiftKey ? 3 : 0.5
  const k = e.key
  if (k === 'ArrowUp' || k === 'ArrowRight') set(props.sensitivity - step)
  else if (k === 'ArrowDown' || k === 'ArrowLeft') set(props.sensitivity + step)
  else if (k === 'Home') set(props.range)
  else if (k === 'End') set(-props.range)
  else if (k === 'Delete' || k === 'Backspace') emit('auto')
  else return
  e.preventDefault()
}
</script>

<template>
  <div
    ref="rootEl"
    class="dto"
    :class="{ 'is-disabled': disabled, 'is-dragging': dragging }"
    role="slider" tabindex="0"
    aria-label="Threshold"
    :aria-valuemin="-range" :aria-valuemax="range" :aria-valuenow="-sensitivity"
    :aria-valuetext="auto ? 'AUTO' : fmt(-sensitivity)"
    title="Threshold. Where the spectrum rises above the line it turns coral: that is what sets the detector off. Drag up to cut fewer S's, down to cut more; double-click for AUTO"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp" @pointercancel="onUp"
    @keydown="onKey"
    @focus="focused = true" @blur="focused = false"
    @dblclick="!disabled && emit('auto')"
  ></div>
</template>

<style scoped>
.dto {
  position: absolute;
  top: 0;
  bottom: 0;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  outline: none;
}
.dto.is-disabled { cursor: default; }
.dto:focus-visible { box-shadow: inset 0 0 0 1px rgba(232, 163, 61, .55); }
</style>
