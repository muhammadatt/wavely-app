<script setup>
/**
 * Spectral Denoise display, on the kernel's log display grid (40 Hz to
 * Nyquist) with dB and Hz labels:
 *   IN       a grey filled area — what comes in
 *   OUT      the accent line on top — what goes out
 *   REMOVED  the hatched gap between them
 *   the dashed line, labelled on the plot itself: the noise the kernel decides
 *   against with Sensitivity added — below it counts as noise.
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
})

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

function draw() {
  raf = 0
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

  if (props.live) {
    // Input, filled to the floor.
    g.beginPath(); trace(props.inDb)
    g.lineTo(xOfBand(props.inDb.length - 1, props.inDb.length), base)
    g.lineTo(xOfBand(0, props.inDb.length), base)
    g.closePath()
    g.fillStyle = 'rgba(255,255,255,.09)'
    g.fill()
    // What was removed: between the input and the output, hatched.
    g.beginPath(); trace(props.inDb); traceBack(props.outDb); g.closePath()
    g.save()
    g.clip()
    g.strokeStyle = withAlpha(props.accent, 0.6)
    g.lineWidth = 1.2
    for (let x = GL - ph; x < GL + pw; x += 4) {
      g.beginPath(); g.moveTo(x, base); g.lineTo(x + ph, GT); g.stroke()
    }
    g.restore()
    // Input's edge
    g.beginPath(); trace(props.inDb)
    g.strokeStyle = 'rgba(255,255,255,.32)'
    g.lineWidth = 1
    g.lineJoin = 'round'
    g.stroke()
  }

  // The noise the kernel decides against, with Sensitivity: below it is noise.
  // Labelled at its right end rather than in a legend.
  if (props.profileDb) {
    g.beginPath(); trace(props.profileDb)
    g.setLineDash([3, 2])
    g.strokeStyle = 'rgba(255,255,255,.8)'
    g.lineWidth = 1.2
    g.stroke()
    g.setLineDash([])
    const n = props.profileDb.length
    const y = yOfDb(props.profileDb[n - 1])
    g.font = "600 9px 'JetBrains Mono', ui-monospace, monospace"
    g.textAlign = 'right'
    g.textBaseline = y < GT + 14 ? 'top' : 'bottom'
    g.fillStyle = 'rgba(255,255,255,.62)'
    g.fillText('BELOW = NOISE', GL + pw - 2, y + (y < GT + 14 ? 4 : -4))
  }

  if (props.live) {
    g.beginPath(); trace(props.outDb)
    g.strokeStyle = props.accent
    g.lineWidth = 2
    g.lineJoin = 'round'
    g.stroke()
  }
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(draw)
}

watch(() => [props.profileDb, props.inDb, props.outDb, props.live, props.sampleRate], schedule)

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
  <div ref="wrap" class="ds-wrap" :style="{ height: `${height}px` }">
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
.ds-canvas { display: block; }
.ds-message {
  position: absolute; inset: 0 0 20px 34px; margin: 0;
  display: flex; align-items: center; justify-content: center; pointer-events: none;
  font: 500 11.5px var(--m-font-ui, system-ui); letter-spacing: .02em; color: rgba(255, 255, 255, .5);
}
</style>
