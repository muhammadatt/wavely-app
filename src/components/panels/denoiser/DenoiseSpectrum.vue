<script setup>
/**
 * Spectral Denoise display, on the kernel's log display grid (40 Hz to
 * Nyquist) with dB and Hz labels:
 *   IN       a grey filled area — what comes in
 *   OUT      the accent line on top — what goes out
 *   REMOVED  the hatched gap between them
 *   the dashed line, labelled on the plot itself: the noise the kernel decides
 *   against with Sensitivity added — below it counts as noise.
 *   NOISE REMAINING / NOISE REMOVED (owner, December 2026: the noise's
 *   percentile spread split at the dashed line was accurate and unreadable —
 *   grey stayed at Reduction 0, labelled as removed): the noise level before
 *   (the profile without Sensitivity) and after (less the MEASURED drop,
 *   `noiseDropDb`, the RESULT figure). Remaining is the accent area up from
 *   the floor to the level after; removed is the hatched gap above it, which
 *   closes at Reduction 0.
 *   The dashed line DRAGS (`threshold` + `update:threshold`): 1 dB of the
 *   plot's scale per dB of Sensitivity, so it follows the pointer.
 * VOICE LOST (owner, December 2026: what sets Sensitivity is the trade-off —
 * noise left in against voice eaten into — and a live IN / OUT / REMOVED view
 * showed neither, so it was removed): a strip of its OWN above the plot
 * (LANE_BOX, the canvas grows by it), on the plot's frequency axis, a bar per
 * display band hanging from its top, as deep as the settings' mean cut on the
 * voice there (`voiceLossDb`, measured offline by denoiserVoiceLoss.js; 0 to
 * VOICE_LANE_MAX_DB over the strip) and stronger in colour the deeper it goes
 * (full at VOICE_LANE_FULL_DB). Inside the plot it shared the dB scale and read
 * as measured by it. Raising the line shrinks the amber and grows the red. The
 * strip is drawn, empty, before there is a measurement, so nothing moves when
 * one lands. While playing, the OUT line is drawn faint over the plot.
 * With nothing to draw a `message` says why. Draws only — every curve is
 * handed in.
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
  /** Shown over the plot when the chosen view has nothing to draw. */
  message: { type: String, default: '' },
  /** Sensitivity, dB: `profileDb` already includes it; the spread is drawn about profileDb − threshold. */
  threshold: { type: Number, default: 0 },
  thresholdMin: { type: Number, default: -6 },
  thresholdMax: { type: Number, default: 12 },
  /** The dashed line can be dragged. */
  interactive: { type: Boolean, default: false },
  /** Mean cut on the voice per display band, dB (NaN = too little voice to say), or null. */
  voiceLossDb: { type: Object, default: null },
  /** A newer voice measurement is running: the lane is drawn faded. */
  voiceBusy: { type: Boolean, default: false },
  /** How far these settings measurably lower the noise, dB (RESULT's figure), or null. */
  noiseDropDb: { type: Number, default: null },
})
const emit = defineEmits(['update:threshold'])

/** The voice-lost lane: this deep (px) at this cut (dB) and over. */
/** The voice-lost strip above the plot: its box (px, added to `height`), and the bars' reach. */
const LANE_BOX = 30
const LANE_PAD = 4
const VOICE_LANE_MAX_DB = 12
/** A bar's colour is at full strength from this cut (dB), faint below it. */
const VOICE_LANE_FULL_DB = 6
const VOICE_RED = '#ff5f57'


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
  if (lineHot !== v) { lineHot = v; schedule() }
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
  const el = canvas.value
  const box = wrap.value
  if (!el || !box) return
  const dpr = window.devicePixelRatio || 1
  const w = box.clientWidth
  const h = props.height + LANE_BOX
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
  const GL = 34, GR = 8, GT = LANE_BOX + 8, GB = 20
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

  // NOISE REMAINING and NOISE REMOVED: the noise's level (the profile, without
  // Sensitivity) and where these settings MEASURABLY put it (noiseDropDb, the
  // RESULT figure). Remaining is filled up from the floor to the level after;
  // removed is the hatched gap from there to the level before, so it closes at
  // Reduction 0 and the two read the same as RESULT.
  if (props.profileDb) {
    const line = props.profileDb
    const n = line.length
    const t = props.threshold
    const drop = Math.max(0, props.noiseDropDb ?? 0)
    const before = b => line[b] - t
    const after = b => line[b] - t - drop
    const path = (top, bottom) => {
      g.beginPath()
      for (let b = 0; b < n; b++) { const y = yOfDb(top(b)); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
      for (let b = n - 1; b >= 0; b--) g.lineTo(xOfBand(b, n), bottom(b))
      g.closePath()
    }
    path(after, () => base)
    g.fillStyle = withAlpha(props.accent, 0.38)
    g.fill()
    g.beginPath(); for (let b = 0; b < n; b++) { const y = yOfDb(after(b)); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
    g.strokeStyle = withAlpha(props.accent, 0.9)
    g.lineWidth = 1.2
    g.stroke()
    if (drop > 0.3) {
      path(before, b => yOfDb(after(b)))
      g.fillStyle = 'rgba(255,255,255,.07)'
      g.fill()
      g.save()
      g.clip()
      g.strokeStyle = 'rgba(255,255,255,.22)'
      g.lineWidth = 1
      g.beginPath()
      for (let x = GL - ph; x < GL + pw; x += 5) { g.moveTo(x, base); g.lineTo(x + ph, GT) }
      g.stroke()
      g.restore()
      g.beginPath(); for (let b = 0; b < n; b++) { const y = yOfDb(before(b)); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
      g.strokeStyle = 'rgba(255,255,255,.4)'
      g.lineWidth = 1
      g.stroke()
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
    // Faint: what is heard, while it plays.
    g.beginPath(); trace(props.outDb)
    g.strokeStyle = withAlpha(props.accent, 0.5)
    g.lineWidth = 1.4
    g.lineJoin = 'round'
    g.stroke()
  }

  // VOICE LOST: its own strip above the plot, on the plot's frequency axis.
  {
    const top = LANE_PAD
    const laneH = LANE_BOX - LANE_PAD * 2
    g.fillStyle = 'rgba(255,255,255,.025)'
    g.fillRect(GL, top, pw, laneH)
    g.strokeStyle = 'rgba(255,255,255,.07)'
    g.lineWidth = 1
    g.strokeRect(GL + 0.5, top + 0.5, pw - 1, laneH - 1)
    g.font = "600 8.5px 'JetBrains Mono', ui-monospace, monospace"
    g.textAlign = 'right'
    g.textBaseline = 'middle'
    g.fillStyle = 'rgba(255,255,255,.45)'
    g.fillText('VOICE', GL - 5, top + laneH / 2)
    const loss = props.voiceLossDb
    if (loss) {
      const n = loss.length
      const a = props.voiceBusy ? 0.5 : 1
      for (let k = 0; k < n; k++) {
        const d = loss[k]
        if (!(d === d) || d <= 0.05) continue
        const x0 = xOfBand(k - 0.5, n)
        const x1 = xOfBand(k + 0.5, n)
        const hgt = Math.max(1.5, (Math.min(VOICE_LANE_MAX_DB, d) / VOICE_LANE_MAX_DB) * laneH)
        const strength = Math.min(1, d / VOICE_LANE_FULL_DB)
        g.fillStyle = withAlpha(VOICE_RED, (0.18 + 0.62 * strength) * a)
        g.fillRect(x0, top, x1 - x0 + 0.5, hgt)
      }
    }
    g.textAlign = 'right'
    g.fillStyle = 'rgba(255,255,255,.3)'
    g.fillText(`lost, 0–${VOICE_LANE_MAX_DB} dB`, GL + pw - 6, top + laneH / 2)
  }
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(() => draw(performance.now()))
}

watch(() => [props.profileDb, props.inDb, props.outDb, props.live, props.sampleRate, props.threshold, props.voiceLossDb, props.voiceBusy, props.noiseDropDb], schedule)

onMounted(() => {
  ro = new ResizeObserver(schedule)
  ro.observe(wrap.value)
  schedule()
})
onBeforeUnmount(() => {
  ro?.disconnect()
  if (raf) cancelAnimationFrame(raf)
})
</script>

<template>
  <div
    ref="wrap" class="ds-wrap" :class="{ 'is-grab': hover || dragging }" :style="{ height: `${height + LANE_BOX}px` }"
    @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp"
    @pointercancel="onPointerUp" @pointerleave="onPointerLeave"
  >
    <canvas ref="canvas" class="ds-canvas" />
    <p v-if="message" class="ds-message" :style="{ top: `${LANE_BOX + 14}px` }"><span>{{ message }}</span></p>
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
  /* Near the plot's top, clear of the noise band and its line (it sat on the
     line, centred, and read as struck through). */
  position: absolute; left: 34px; right: 0; margin: 0;
  display: flex; justify-content: center; pointer-events: none;
}
.ds-message span {
  padding: 5px 12px; border-radius: 999px;
  background: rgba(8, 10, 13, .88); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .08);
  font: 500 11.5px var(--m-font-ui, system-ui); letter-spacing: .02em; color: rgba(255, 255, 255, .7);
}
</style>
