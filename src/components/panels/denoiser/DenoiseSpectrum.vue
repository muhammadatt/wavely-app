<script setup>
/**
 * Spectral Denoise display, on the kernel's log display grid (40 Hz to
 * Nyquist) with dB and Hz labels — YOUR VOICE AGAINST THE NOISE (owner,
 * December 2026):
 *   VOICE    a grey area: the voice's level per band (`voiceDb`, the 90th
 *            percentile of the sample's frames, denoiserVoiceLoss.js's
 *            voiceSpectrumDb) — the file's, so it never moves.
 *   NOISE    the amber area under it: where these settings put the noise —
 *            the noise level (the profile WITHOUT Sensitivity) less the
 *            MEASURED drop (`noiseDropDb`, the RESULT figure). It sinks as
 *            Reduction or Sens go up and sits on the noise at Reduction 0.
 *   NOISE BEFORE  a dashed ghost line where the noise started, once it has moved.
 *   CLEAR    a bracket at the narrowest voice-to-noise gap in the speech
 *            range (250 Hz–4 kHz), labelled in dB: it opens as the noise sinks.
 * It replaced (a) a hatched NOISE REMOVED band between the noise before and
 * after, whose fixed top read as the thing that should move, and (b) the
 * dashed SENSITIVITY line on the plot, which rose as the noise fell — two
 * controls moving the picture in opposite directions. Both faders now do the
 * same thing here: up = the noise sinks and the gap opens.
 * VOICE LOST, a strip of its OWN above the plot (LANE_BOX, the canvas grows by
 * it), on the plot's frequency axis: a bar per display band hanging from its
 * top, as deep as the settings' mean cut on the voice there (`voiceLossDb`)
 * and stronger in colour the deeper (full at VOICE_LANE_FULL_DB). It is the
 * other side of the trade-off: the gap opens, the red grows. While playing,
 * the OUT line is drawn faint over the plot. With nothing to draw a `message`
 * says why. Draws only — every curve is handed in.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  /** The noise the kernel decides against, per band, dB, WITH Sensitivity added (the noise level is this − threshold). */
  profileDb: { type: Object, default: null }, // Float32Array | null
  outDb: { type: Object, required: true },
  live: { type: Boolean, default: false },
  sampleRate: { type: Number, default: 44100 },
  height: { type: Number, default: 160 },
  accent: { type: String, default: '#e8a33d' },
  /** Shown over the plot when there is nothing to draw. */
  message: { type: String, default: '' },
  /** Sensitivity, dB, taken back off `profileDb` for the noise level. */
  threshold: { type: Number, default: 0 },
  /** The voice's level per band, dB on the profile's scale, or null before it is measured. */
  voiceDb: { type: Object, default: null },
  /** Mean cut on the voice per display band, dB (NaN = too little voice to say), or null. */
  voiceLossDb: { type: Object, default: null },
  /** A newer voice measurement is running: the lane is drawn faded. */
  voiceBusy: { type: Boolean, default: false },
  /** How far these settings measurably lower the noise, dB (RESULT's figure), or null. */
  noiseDropDb: { type: Number, default: null },
})

/** The speech range the CLEAR bracket looks in, Hz. */
const CLEAR_LO_HZ = 250
const CLEAR_HI_HZ = 4000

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

  // Band k's centre in Hz (the display grid is log spaced, MIN_HZ to Nyquist).
  const hzOfBand = (k, n) => MIN_HZ * Math.exp(((k + 0.5) / n) * Math.log(nyq / MIN_HZ))
  const path = (n, top, bottom) => {
    g.beginPath()
    for (let b = 0; b < n; b++) { const y = yOfDb(top(b)); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
    for (let b = n - 1; b >= 0; b--) g.lineTo(xOfBand(b, n), bottom(b))
    g.closePath()
  }
  const stroke = (n, at, style, width = 1.2, dash = []) => {
    g.beginPath()
    for (let b = 0; b < n; b++) { const y = yOfDb(at(b)); b ? g.lineTo(xOfBand(b, n), y) : g.moveTo(xOfBand(b, n), y) }
    g.setLineDash(dash)
    g.strokeStyle = style
    g.lineWidth = width
    g.lineJoin = 'round'
    g.stroke()
    g.setLineDash([])
  }

  // VOICE: the file's own level, the fixed reference.
  const voice = props.voiceDb
  if (voice) {
    const n = voice.length
    path(n, b => voice[b], () => base)
    g.fillStyle = 'rgba(255,255,255,.12)'
    g.fill()
    stroke(n, b => voice[b], 'rgba(255,255,255,.5)')
  }

  // NOISE where these settings put it, and where it started.
  const line = props.profileDb
  if (line) {
    const n = line.length
    const t = props.threshold
    const drop = Math.max(0, props.noiseDropDb ?? 0)
    const before = b => line[b] - t
    const after = b => line[b] - t - drop
    path(n, after, () => base)
    g.fillStyle = withAlpha(props.accent, 0.42)
    g.fill()
    stroke(n, after, withAlpha(props.accent, 0.95))
    if (drop > 0.3) {
      stroke(n, before, 'rgba(255,255,255,.55)', 1, [3, 2])
      const y = yOfDb(before(0))
      g.font = "600 9px 'JetBrains Mono', ui-monospace, monospace"
      g.textAlign = 'left'
      g.textBaseline = 'bottom'
      g.fillStyle = 'rgba(255,255,255,.62)'
      g.fillText('NOISE BEFORE', GL + 4, y - 4)
    }

    // CLEAR: the narrowest gap between the voice and the noise in the speech range.
    if (voice && voice.length === n) {
      let at = -1
      let gap = Infinity
      for (let b = 0; b < n; b++) {
        const hz = hzOfBand(b, n)
        if (hz < CLEAR_LO_HZ || hz > CLEAR_HI_HZ) continue
        const d = voice[b] - after(b)
        if (d < gap) { gap = d; at = b }
      }
      if (at >= 0) {
        const x = Math.round(xOfBand(at, n)) + 0.5
        const yv = yOfDb(voice[at])
        const yn = yOfDb(after(at))
        g.strokeStyle = 'rgba(255,255,255,.85)'
        g.lineWidth = 1
        g.beginPath()
        if (yn - yv > 6) {
          g.moveTo(x, yv + 2); g.lineTo(x, yn - 2)
          g.moveTo(x - 4, yv + 2); g.lineTo(x + 4, yv + 2)
          g.moveTo(x - 4, yn - 2); g.lineTo(x + 4, yn - 2)
        }
        g.stroke()
        const label = `${gap < 0 ? '−' : ''}${Math.abs(Math.round(gap))} dB clear`
        g.font = "700 11px 'JetBrains Mono', ui-monospace, monospace"
        g.textBaseline = 'middle'
        const tw = label.length * 6.7 // monospace 11 px; the panel guard forbids measure* calls in panels
        const right = x + 8 + tw > GL + pw - 4
        g.textAlign = right ? 'right' : 'left'
        const ty = Math.max(GT + 8, Math.min(base - 8, (yv + yn) / 2))
        g.fillStyle = 'rgba(8,10,13,.7)'
        g.fillRect(right ? x - 10 - tw : x + 6, ty - 8, tw + 4, 16)
        g.fillStyle = '#eaf6f8'
        g.fillText(label, right ? x - 8 : x + 8, ty)
      }
    }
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

watch(() => [props.profileDb, props.outDb, props.live, props.sampleRate, props.threshold, props.voiceDb, props.voiceLossDb, props.voiceBusy, props.noiseDropDb], schedule)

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
  <div ref="wrap" class="ds-wrap" :style="{ height: `${height + LANE_BOX}px` }">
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
