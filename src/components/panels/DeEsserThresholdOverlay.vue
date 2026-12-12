<script setup>
/**
 * The De-Esser's threshold, drawn OVER the detector's band on the frequency
 * strip (Weiss DeEss and the Oxford SuprEsser put it there): one display holds
 * where the detector listens and how loud it hears.
 *
 * - The BAND LEVEL bar is the detector's own reading - the reading the cut
 *   decision compares - peak-held. It turns cyan when it crosses the line on
 *   an S. In SMOOTH, a vowel that does not count as an S stays grey however loud.
 * - The THRESHOLD line is the live threshold. It moves when Sensitivity moves,
 *   and in CLASSIC also with the voice (the adaptive lift). Drag it, or use the
 *   arrow keys, to set Sensitivity. Up raises it, so fewer S's are cut.
 *   Double-click returns it to AUTO.
 * - The TICKS are the recent S's (newest right), each at the level it reached:
 *   cyan where it was cut, grey where it stayed under, and ringed where the lisp
 *   guard held the cut back.
 *
 * Axis: dB relative to the threshold Amount sets, Sensitivity not counted. So
 * moving the line never moves the bar or the ticks. Both kernels report on it
 * (`det` / `takeS`); the ticks and bar hold still while the transport is
 * stopped (the scope's `holdScope`).
 */
import { ref } from 'vue'
import { useMeterFrame } from '../meters/ballistics.js'

const props = defineProps({
  /** Returns the detector's last reading `{ lvl, thr, sib }` or null. */
  detFn: { type: Function, default: null },
  /** The recent S's, oldest first: `{ over, cut, held, lvl }`. */
  sEvents: { type: Array, default: () => [] },
  /** The Sensitivity in effect, dB (0 while AUTO); the line sits at minus this when nothing plays. */
  sensitivity: { type: Number, default: 0 },
  auto: { type: Boolean, default: true },
  range: { type: Number, default: 12 },
  color: { type: String, default: '#35d3e6' },
  disabled: { type: Boolean, default: false },
  /** The axis, dB re the Amount threshold, and the room the strip's tabs and labels need. */
  topDb: { type: Number, default: 30 },
  floorDb: { type: Number, default: -36 },
  padTop: { type: Number, default: 24 },
  padBottom: { type: Number, default: 46 },
})

const emit = defineEmits(['update:sensitivity', 'auto'])

const AMBER = '#e8a33d'
const HOLD_MS = 160
const FALL_DB_PER_S = 40
const LINE_TAU_MS = 60
const TICKS = 24

const rootEl = ref(null)
const canvasEl = ref(null)
const dragging = ref(null)

let lastDet = null
let barDb = -Infinity
let barHold = 0
let barHot = false
let barSib = false
let lineDb = null
let focusOn = false
const onFocus = () => { focusOn = true }
const onBlur = () => { focusOn = false }

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const geom = (h) => {
  const top = props.padTop
  const bottom = Math.max(top + 10, h - props.padBottom)
  const pxPerDb = (bottom - top) / (props.topDb - props.floorDb)
  return { top, bottom, pxPerDb, y: db => clamp(top + (props.topDb - db) * pxPerDb, top, bottom) }
}

useMeterFrame(dt => draw(Math.min(dt, 100)))

function draw(dt) {
  const canvas = canvasEl.value
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (w === 0 || h === 0) return
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  const { top, bottom, y } = geom(h)

  // The detector: a fresh post replaces a lower held reading; otherwise hold, then fall.
  const d = props.detFn?.() ?? null
  if (d && d !== lastDet) {
    lastDet = d
    if (d.lvl >= barDb || barHold <= 0) {
      barDb = d.lvl
      barHold = HOLD_MS
      barHot = !!d.sib && d.lvl > d.thr
      barSib = !!d.sib
    }
  } else if (barHold > 0) {
    barHold -= dt
  } else if (barDb > -Infinity) {
    barDb -= FALL_DB_PER_S * dt / 1000
    if (barDb < props.floorDb - 1) barDb = -Infinity
    barHot = false
  }
  if (!d) lastDet = null
  const target = d && !dragging.value ? d.thr : -props.sensitivity
  lineDb = lineDb == null || dragging.value ? target : lineDb + (target - lineDb) * (1 - Math.exp(-dt / LINE_TAU_MS))

  const x0 = 6
  const x1 = w - 6
  if (x1 - x0 < 8) return

  // Scale: a faint mark every 12 dB.
  for (let db = 24; db >= props.floorDb; db -= 12) {
    const yy = Math.round(y(db)) + 0.5
    if (yy <= top + 1 || yy >= bottom - 1) continue
    ctx.fillStyle = 'rgba(255,255,255,.06)'
    ctx.fillRect(x0, yy, x1 - x0, 1)
  }

  // The band level, from the floor of the plot up to the reading.
  if (barDb > props.floorDb) {
    const yb = y(barDb)
    ctx.fillStyle = barHot ? withAlpha(props.color, 0.3) : `rgba(160,170,180,${barSib ? 0.16 : 0.09})`
    ctx.fillRect(x0, yb, x1 - x0, bottom - yb)
    ctx.fillStyle = barHot ? props.color : `rgba(190,198,206,${barSib ? 0.6 : 0.35})`
    ctx.fillRect(x0, yb, x1 - x0, 2)
  }

  // The recent S's, newest right.
  const evs = props.sEvents
  const n = Math.min(evs.length, TICKS)
  if (n) {
    const slot = (x1 - x0) / TICKS
    const dw = Math.max(3, Math.min(10, slot * 0.6))
    for (let i = 0; i < n; i++) {
      const e = evs[evs.length - n + i]
      if (!Number.isFinite(e.lvl)) continue
      const age = n - 1 - i
      const a = 0.85 - 0.6 * (age / TICKS)
      const cx = x1 - slot * (age + 0.5)
      const ty = Math.round(y(e.lvl))
      const cut = e.cut > 0.3
      ctx.fillStyle = cut ? withAlpha(props.color, a) : `rgba(175,184,194,${a * 0.8})`
      ctx.fillRect(cx - dw / 2, ty - 1, dw, 2)
      if (e.held >= 1) {
        ctx.strokeStyle = `rgba(255,255,255,${a})`
        ctx.lineWidth = 1
        ctx.strokeRect(cx - dw / 2 - 1.5, ty - 3.5, dw + 3, 7)
      }
    }
  }

  // The threshold.
  const yl = Math.round(y(lineDb)) + 0.5
  const hot = dragging.value || focusOn
  ctx.strokeStyle = AMBER
  ctx.globalAlpha = props.disabled ? 0.5 : 1
  ctx.lineWidth = hot ? 2 : 1.5
  ctx.beginPath()
  ctx.moveTo(x0, yl)
  ctx.lineTo(x1, yl)
  ctx.stroke()
  // A grip at the right end says it moves.
  ctx.fillStyle = AMBER
  ctx.beginPath()
  ctx.roundRect?.(x1 - 16, yl - 3.5, 16, 7, 3.5)
  ctx.fill()
  ctx.fillStyle = 'rgba(11,14,19,.85)'
  for (const gx of [x1 - 11, x1 - 8, x1 - 5]) ctx.fillRect(gx, yl - 2, 1, 4)
  ctx.globalAlpha = 1

  ctx.textBaseline = 'alphabetic'
  ctx.font = '700 9px var(--m-font-ui, sans-serif)'
  ctx.fillStyle = AMBER
  const label = dragging.value ? `THRESHOLD ${fmt(-props.sensitivity)}` : 'THRESHOLD'
  ctx.fillText(label, x0 + 2, yl - 4 < top + 8 ? yl + 12 : yl - 4)
}

function withAlpha(hex, a) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) return hex
  const v = parseInt(m[1], 16)
  return `rgba(${v >> 16},${(v >> 8) & 255},${v & 255},${a})`
}

const fmt = db => (Math.abs(db) < 0.05 ? '0.0 dB' : `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} dB`)

// A drag is RELATIVE: the line follows the finger from wherever it was, so a
// press anywhere over the band never makes it jump.
function onDown(e) {
  if (props.disabled) return
  e.preventDefault()
  e.currentTarget.setPointerCapture(e.pointerId)
  e.currentTarget.focus({ preventScroll: true })
  const h = rootEl.value.clientHeight
  dragging.value = { y0: e.clientY, sens0: props.sensitivity, pxPerDb: geom(h).pxPerDb }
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
    title="Threshold. The bar is the level the detector hears in its band, and it turns cyan when an S crosses the line and is cut. The ticks are the recent S's. Drag the line up to cut fewer S's, down to cut more; double-click for AUTO"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp" @pointercancel="onUp"
    @keydown="onKey"
    @focus="onFocus" @blur="onBlur"
    @dblclick="!disabled && emit('auto')"
  >
    <canvas ref="canvasEl"></canvas>
  </div>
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
.dto canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.dto:focus-visible { box-shadow: inset 0 0 0 1px rgba(232, 163, 61, .55); }
</style>
