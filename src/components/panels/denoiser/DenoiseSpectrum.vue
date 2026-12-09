<script setup>
/**
 * Spectral Denoise display, on the kernel's log display grid (40 Hz to
 * Nyquist) with dB and Hz labels:
 *   IN       a grey filled area — what comes in
 *   OUT      the accent line on top — what goes out
 *   REMOVED  the hatched gap between them
 *   the dashed line, labelled on the plot itself: the noise the kernel decides
 *   against with Sensitivity added — below it counts as noise.
 *   NOISE SPREAD (owner, December 2026: the dashed line's direction was not
 *   obvious) — the range one bin of the noise wobbles over, from its 5th to
 *   its 99th percentile (|X|² of noise is exponential about its mean, the
 *   line at 0 dB: −12.9 / +6.6 dB). The part ABOVE the dashed line is lit in
 *   the accent: noise loud enough to read as sound, so it LEAKS THROUGH. It
 *   needs nothing playing, so raising the line (the fader, the knob or a drag
 *   on the line itself) is seen to swallow the leak.
 *   The dashed line DRAGS (`threshold` + `update:threshold`): 1 dB of the
 *   plot's scale per dB of Sensitivity, so it follows the pointer.
 * ONE PICTURE AT A TIME (owner, December 2026: the live spectrum and the
 * spread together were too busy; Sensitivity is set while LISTENING): with
 * nothing playing the spread is drawn; playing, the live IN / OUT / REMOVED
 * view — until Sensitivity is touched (the line hovered or dragged, the
 * fader or knob hovered / focused via `adjusting`, or the value changing),
 * when the spread fades in over a dimmed OUT line and the hatch goes, held
 * `SPREAD_HOLD_MS` after the last touch. Emits `view` ('spread' | 'live') so
 * the legend shows only what is drawn.
 * ⚠ OUT WAS A FILLED AREA DRAWN OVER A THIN IN LINE, so wherever the voice
 * passed through the input could not be seen and the display needed its
 * legend explained. With nothing live a `message` says why. Draws only —
 * every curve is handed in.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  profileDb: { type: Object, default: null }, // Float32Array | null
  inDb: { type: Object, required: true },
  outDb: { type: Object, required: true },
  live: { type: Boolean, default: false },
  sampleRate: { type: Number, default: 44100 },
  height: { type: Number, default: 160 },
  accent: { type: String, default: '#e8a33d' },
  /** Shown over the plot while it has nothing live to draw. */
  message: { type: String, default: '' },
  /** Sensitivity, dB: `profileDb` already includes it; the spread is drawn about profileDb − threshold. */
  threshold: { type: Number, default: 0 },
  thresholdMin: { type: Number, default: -6 },
  thresholdMax: { type: Number, default: 12 },
  /** The dashed line can be dragged. */
  interactive: { type: Boolean, default: false },
  /** Sensitivity is being handled elsewhere (fader / knob hovered or focused): show the spread. */
  adjusting: { type: Boolean, default: false },
})
const emit = defineEmits(['update:threshold', 'view'])

/** How long the spread stays up after the last Sensitivity touch while playing, ms. */
const SPREAD_HOLD_MS = 1200
/** Cross-fade between the two pictures, ms. */
const SPREAD_FADE_MS = 160

/** Percentiles of one bin's noise power about its mean (exponential): 5th and 99th. */
const SPREAD_LO_DB = 10 * Math.log10(-Math.log(0.95))
const SPREAD_HI_DB = 10 * Math.log10(Math.log(100))

const MIN_DB = -120
const MAX_DB = -20
const MIN_HZ = 40

/** '#rrggbb' at alpha `a`, for the canvas (which need not parse color-mix). */
function withAlpha(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) return hex
  const n = parseInt(m[1], 16)
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
}

const wrap = ref(null)
const canvas = ref(null)
let ro = null
let raf = 0
let geom = null
/** The pointer is over the line, or dragging it: drawn brighter. */
let lineHot = false
const hover = ref(false)
const dragging = ref(false)
let dragStartY = 0
let dragStartT = 0
/** 1 = the spread, 0 = the live view; eased toward its target each frame. */
let mix = 1
let lastFrame = 0
let lastTouch = -Infinity
let view = null
let holdTimer = 0

function spreadWanted(now) {
  if (!props.live) return true
  return props.adjusting || lineHot || dragging.value || now - lastTouch < SPREAD_HOLD_MS
}

/** The line's y at a canvas x, px (null without a line). */
function lineYAt(x) {
  const line = props.profileDb
  if (!line || !geom) return null
  const n = line.length
  const f = Math.max(0, Math.min(n - 1, ((x - geom.GL) / geom.pw) * n - 0.5))
  const i = Math.floor(f)
  const a = line[i]
  const b = line[Math.min(n - 1, i + 1)]
  return geom.yOfDb(a + (b - a) * (f - i))
}
function local(e) {
  const r = wrap.value.getBoundingClientRect()
  return { x: e.clientX - r.left, y: e.clientY - r.top }
}
function nearLine(e) {
  if (!props.interactive || !props.profileDb) return false
  const { x, y } = local(e)
  if (geom && x < geom.GL - 8) return false
  const ly = lineYAt(x)
  return ly != null && Math.abs(y - ly) <= 8
}
function setHot(v) {
  if (lineHot !== v) { lineHot = v; if (!v) lastTouch = performance.now(); schedule() }
}
function onPointerDown(e) {
  if (e.button > 0 || !nearLine(e)) return
  e.preventDefault()
  dragging.value = true
  dragStartY = e.clientY
  dragStartT = props.threshold
  e.currentTarget.setPointerCapture?.(e.pointerId)
  setHot(true)
}
function onPointerMove(e) {
  if (dragging.value) {
    const pxPerDb = geom ? geom.ph / (MAX_DB - MIN_DB) : 1.3
    const t = Math.round(dragStartT + (dragStartY - e.clientY) / pxPerDb)
    const v = Math.max(props.thresholdMin, Math.min(props.thresholdMax, t))
    if (v !== props.threshold) emit('update:threshold', v)
    return
  }
  const on = nearLine(e)
  hover.value = on
  setHot(on)
}
function onPointerUp(e) {
  if (!dragging.value) return
  dragging.value = false
  try { e.currentTarget.releasePointerCapture?.(e.pointerId) } catch { /* not captured */ }
  const on = nearLine(e)
  hover.value = on
  setHot(on)
}
function onPointerLeave() {
  if (dragging.value) return
  hover.value = false
  setHot(false)
}

function draw(now = performance.now()) {
  raf = 0
  const want = spreadWanted(now)
  const target = want ? 1 : 0
  const dt = lastFrame ? Math.min(100, now - lastFrame) : 1000
  lastFrame = now
  mix = target > mix ? Math.min(target, mix + dt / SPREAD_FADE_MS) : Math.max(target, mix - dt / SPREAD_FADE_MS)
  const v = want ? 'spread' : 'live'
  if (v !== view) { view = v; emit('view', v) }
  // Keep animating while fading, and wake when the hold runs out.
  if (mix !== target) schedule()
  else if (want && props.live && !props.adjusting && !lineHot && !dragging.value) {
    clearTimeout(holdTimer)
    holdTimer = setTimeout(schedule, Math.max(16, SPREAD_HOLD_MS - (now - lastTouch) + 5))
  }
  if (mix === target && mix === 1 && !props.live) lastFrame = 0
  const el = canvas.value
  const box = wrap.value
  if (!el || !box) return
  const dpr = window.devicePixelRatio || 1
  const w = box.clientWidth
  const h = props.height
  if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
    el.width = Math.round(w * dpr)
    el.height = Math.round(h * dpr)
    el.style.width = `${w}px`
    el.style.height = `${h}px`
  }
  const g = el.getContext('2d')
  g.setTransform(dpr, 0, 0, dpr, 0, 0)
  g.clearRect(0, 0, w, h)

  // The plot sits right of the dB labels and above the Hz labels.
  const GL = 34, GR = 8, GT = 8, GB = 20
  const pw = Math.max(1, w - GL - GR)
  const ph = Math.max(1, h - GT - GB)
  const nyq = props.sampleRate / 2
  const xOfHz = hz => GL + (Math.log(hz / MIN_HZ) / Math.log(nyq / MIN_HZ)) * pw
  const yOfDb = db => GT + (1 - (Math.min(MAX_DB, Math.max(MIN_DB, db)) - MIN_DB) / (MAX_DB - MIN_DB)) * ph
  const base = GT + ph
  geom = { GL, pw, GT, ph, yOfDb }

  // Grid and labels
  g.strokeStyle = 'rgba(255,255,255,.06)'
  g.fillStyle = 'rgba(255,255,255,.5)'
  g.font = "600 9px 'JetBrains Mono', ui-monospace, monospace"
  g.lineWidth = 1
  g.textAlign = 'center'
  g.textBaseline = 'top'
  for (const [hz, t] of [[50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']]) {
    if (hz >= nyq || hz < MIN_HZ) continue
    const x = Math.round(xOfHz(hz)) + 0.5
    g.beginPath(); g.moveTo(x, GT); g.lineTo(x, base); g.stroke()
    g.fillText(t, x, base + 5)
  }
  g.textAlign = 'right'
  g.textBaseline = 'middle'
  for (const db of [-40, -60, -80, -100]) {
    const y = Math.round(yOfDb(db)) + 0.5
    g.beginPath(); g.moveTo(GL, y); g.lineTo(GL + pw, y); g.stroke()
    g.fillText(`${db}`, GL - 6, y)
  }

  // Band b spans [b, b+1)/n of the log axis; draw at its centre.
  const xOfBand = (b, n) => GL + ((b + 0.5) / n) * pw
  const trace = (arr, move = true) => {
    const n = arr.length
    for (let b = 0; b < n; b++) {
      const x = xOfBand(b, n)
      const y = yOfDb(arr[b])
      if (b === 0 && move) g.moveTo(x, y); else g.lineTo(x, y)
    }
  }
  const traceBack = (arr) => {
    const n = arr.length
    for (let b = n - 1; b >= 0; b--) g.lineTo(xOfBand(b, n), yOfDb(arr[b]))
  }

  const liveA = 1 - mix
  if (props.live && liveA > 0) {
    // Input, filled to the floor.
    g.beginPath(); trace(props.inDb)
    g.lineTo(xOfBand(props.inDb.length - 1, props.inDb.length), base)
    g.lineTo(xOfBand(0, props.inDb.length), base)
    g.closePath()
    g.fillStyle = `rgba(255,255,255,${0.09 * liveA})`
    g.fill()
    // What was removed: between the input and the output, hatched.
    g.beginPath(); trace(props.inDb); traceBack(props.outDb); g.closePath()
    g.save()
    g.clip()
    g.strokeStyle = withAlpha(props.accent, 0.6 * liveA)
    g.lineWidth = 1.2
    for (let x = GL - ph; x < GL + pw; x += 4) {
      g.beginPath(); g.moveTo(x, base); g.lineTo(x + ph, GT); g.stroke()
    }
    g.restore()
    // Input's edge
    g.beginPath(); trace(props.inDb)
    g.strokeStyle = `rgba(255,255,255,${0.32 * liveA})`
    g.lineWidth = 1
    g.lineJoin = 'round'
    g.stroke()
  }

  // The noise's spread, and the part of it above the line (leaks through).
  if (props.profileDb && mix > 0) {
    const line = props.profileDb
    const n = line.length
    const t = props.threshold
    g.beginPath()
    for (let b = 0; b < n; b++) { const y = yOfDb(Math.min(line[b], line[b] - t + SPREAD_HI_DB)); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
    for (let b = n - 1; b >= 0; b--) g.lineTo(xOfBand(b, n), yOfDb(line[b] - t + SPREAD_LO_DB))
    g.closePath()
    g.fillStyle = `rgba(255,255,255,${0.08 * mix})`
    g.fill()
    if (t < SPREAD_HI_DB) {
      g.beginPath()
      for (let b = 0; b < n; b++) { const y = yOfDb(line[b] - t + SPREAD_HI_DB); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
      for (let b = n - 1; b >= 0; b--) g.lineTo(xOfBand(b, n), yOfDb(line[b]))
      g.closePath()
      g.fillStyle = withAlpha(props.accent, 0.42 * mix)
      g.fill()
    }
  }

  // The noise the kernel decides against, with Sensitivity: below it is noise.
  // Labelled at its right end rather than in a legend.
  if (props.profileDb) {
    g.beginPath(); trace(props.profileDb)
    g.setLineDash([3, 2])
    g.strokeStyle = lineHot ? '#ffffff' : 'rgba(255,255,255,.8)'
    g.lineWidth = lineHot ? 2 : 1.2
    g.stroke()
    g.setLineDash([])
    const n = props.profileDb.length
    if (props.interactive) {
      // A grip at the line's left end: it moves.
      const gy = yOfDb(props.profileDb[0])
      g.beginPath(); g.arc(xOfBand(0, n), gy, lineHot ? 4.5 : 3.5, 0, Math.PI * 2)
      g.fillStyle = '#ffffff'
      g.fill()
    }
    const y = yOfDb(props.profileDb[n - 1])
    g.font = "600 9px 'JetBrains Mono', ui-monospace, monospace"
    g.textAlign = 'right'
    g.textBaseline = y < GT + 14 ? 'top' : 'bottom'
    g.fillStyle = 'rgba(255,255,255,.62)'
    g.fillText('BELOW = NOISE', GL + pw - 2, y + (y < GT + 14 ? 4 : -4))
  }

  if (props.live) {
    // Dimmed, not gone, while the spread is up: what is heard still shows.
    g.beginPath(); trace(props.outDb)
    g.strokeStyle = withAlpha(props.accent, 1 - 0.5 * mix)
    g.lineWidth = 2 - 0.6 * mix
    g.lineJoin = 'round'
    g.stroke()
  }
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(() => draw(performance.now()))
}

watch(() => [props.profileDb, props.inDb, props.outDb, props.live, props.sampleRate], schedule)
watch(() => props.adjusting, (on) => { if (!on) lastTouch = performance.now(); schedule() })
watch(() => props.threshold, () => { lastTouch = performance.now(); schedule() })

onMounted(() => {
  ro = new ResizeObserver(schedule)
  ro.observe(wrap.value)
  schedule()
})
onBeforeUnmount(() => {
  ro?.disconnect()
  if (raf) cancelAnimationFrame(raf)
  clearTimeout(holdTimer)
})
</script>

<template>
  <div
    ref="wrap" class="ds-wrap" :class="{ 'is-grab': hover || dragging }" :style="{ height: `${height}px` }"
    @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp"
    @pointercancel="onPointerUp" @pointerleave="onPointerLeave"
  >
    <canvas ref="canvas" class="ds-canvas" />
    <p v-if="!live && message" class="ds-message">{{ message }}</p>
  </div>
</template>

<style scoped>
.ds-wrap {
  position: relative;
  width: 100%;
  border-radius: 12px;
  overflow: hidden;
  background: linear-gradient(180deg, #0c0f13, #080a0d);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05), inset 0 2px 16px rgba(0, 0, 0, .7);
}
.ds-wrap.is-grab { cursor: ns-resize; }
.ds-canvas { display: block; touch-action: none; }
.ds-message {
  position: absolute; inset: 0 0 20px 34px; margin: 0;
  display: flex; align-items: center; justify-content: center; pointer-events: none;
  font: 500 11.5px var(--m-font-ui, system-ui); letter-spacing: .02em; color: rgba(255, 255, 255, .5);
}
</style>
