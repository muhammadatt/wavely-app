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
/** The plot's box and band count at the last draw: maps a pointer to a band. */
let geom = null
/** The band under the pointer, and the band a click pinned (null = none). */
let hoverBand = null
let pinnedBand = null
/** What the point card shows; set by draw, read by the template. */
const point = ref(null)
function setPoint(p) {
  const o = point.value
  if (!p && !o) return
  if (p && o && p.x === o.x && p.gapDb === o.gapDb && p.dropDb === o.dropDb && p.lossDb === o.lossDb && p.mode === o.mode) return
  point.value = p
}
function bandAt(e) {
  if (!geom) return null
  const r = wrap.value.getBoundingClientRect()
  const x = e.clientX - r.left
  const y = e.clientY - r.top
  if (x < geom.GL || x > geom.GL + geom.pw || y < geom.GT - 4 || y > geom.base) return null
  return Math.max(0, Math.min(geom.n - 1, Math.floor(((x - geom.GL) / geom.pw) * geom.n)))
}
function onPointerMove(e) {
  const b = bandAt(e)
  if (b !== hoverBand) { hoverBand = b; schedule() }
}
function onPointerLeave() {
  if (hoverBand != null) { hoverBand = null; schedule() }
}
/** A click pins the point (it stays when the pointer leaves); a click on the pinned band lets go. */
function onClick(e) {
  const b = bandAt(e)
  if (b == null) return
  pinnedBand = pinnedBand === b ? null : b
  schedule()
}
const fmtHz = hz => (hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)} kHz` : `${Math.round(hz / 10) * 10} Hz`)
const fmtDb = d => `${d < 0 ? '−' : ''}${Math.abs(d).toFixed(Math.abs(d) < 10 ? 1 : 0)} dB`
const POINT_TAGS = { closest: 'CLOSEST TO VOICE', pinned: 'PINNED', hover: 'CLICK TO PIN' }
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

    // THE POINT READOUT (owner, December 2026: a bare "65 dB clear" bracket
    // did not say what it measured). One frequency is marked — the hovered
    // one, else a clicked (pinned) one, else where the noise comes CLOSEST TO
    // THE VOICE in the speech range — with a line, a dot on each curve, and a
    // card (the template) naming what is read there: how far the voice stands
    // above the noise, how much the noise is turned down, how much voice is lost.
    let at = hoverBand ?? pinnedBand
    let closest = false
    if (at == null && voice && voice.length === n) {
      let gap = Infinity
      for (let b = 0; b < n; b++) {
        const hz = hzOfBand(b, n)
        if (hz < CLEAR_LO_HZ || hz > CLEAR_HI_HZ) continue
        const d = voice[b] - after(b)
        if (d < gap) { gap = d; at = b }
      }
      closest = at != null
    }
    if (at != null && at >= 0 && at < n) {
      const x = Math.round(xOfBand(at, n)) + 0.5
      const yn = yOfDb(after(at))
      const hasVoice = voice && voice.length === n
      const yv = hasVoice ? yOfDb(voice[at]) : null
      g.strokeStyle = 'rgba(255,255,255,.45)'
      g.lineWidth = 1
      g.setLineDash([2, 3])
      g.beginPath(); g.moveTo(x, GT); g.lineTo(x, base); g.stroke()
      g.setLineDash([])
      if (hasVoice && yn - yv > 4) {
        // The gap the card's first figure measures, solid between the two dots.
        g.strokeStyle = '#eaf6f8'
        g.lineWidth = 1.5
        g.beginPath(); g.moveTo(x, yv); g.lineTo(x, yn); g.stroke()
      }
      const dot = (y, fill) => { g.beginPath(); g.arc(x, y, 3.5, 0, Math.PI * 2); g.fillStyle = fill; g.fill(); g.strokeStyle = '#0b0d10'; g.lineWidth = 1.5; g.stroke() }
      if (hasVoice) dot(yv, '#eaf6f8')
      dot(yn, props.accent)
      const loss = props.voiceLossDb?.[at]
      setPoint({
        x, side: x > GL + pw * 0.6 ? 'left' : 'right',
        hz: hzOfBand(at, n),
        gapDb: hasVoice ? voice[at] - after(at) : null,
        dropDb: drop,
        lossDb: Number.isFinite(loss) ? loss : null,
        mode: hoverBand != null ? 'hover' : pinnedBand != null ? 'pinned' : closest ? 'closest' : 'hover',
      })
    } else setPoint(null)
    geom = { GL, pw, GT, base, n }
  } else {
    setPoint(null)
    geom = null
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
  <div
    ref="wrap" class="ds-wrap" :style="{ height: `${height + LANE_BOX}px` }"
    @pointermove="onPointerMove" @pointerleave="onPointerLeave" @click="onClick"
  >
    <canvas ref="canvas" class="ds-canvas" />
    <div
      v-if="point && !message" class="ds-point" :class="`is-${point.side}`"
      :style="{ left: `${point.x}px`, top: `${LANE_BOX + 10}px` }" data-help="point"
    >
      <div class="ds-point-head"><span>{{ fmtHz(point.hz) }}</span><em>{{ POINT_TAGS[point.mode] }}</em></div>
      <dl>
        <div title="How far your voice stands above the noise left at this frequency (the solid line)">
          <dt>Voice above noise</dt><dd>{{ point.gapDb == null ? '—' : fmtDb(point.gapDb) }}</dd>
        </div>
        <div title="How far the noise is turned down. Measured across the whole spectrum, so the same at every frequency">
          <dt>Noise reduced</dt><dd>{{ fmtDb(point.dropDb) }}</dd>
        </div>
        <div title="How much the voice is cut at this frequency (the red strip above)">
          <dt>Voice lost</dt><dd :class="{ 'is-loss': point.lossDb != null && point.lossDb >= 0.5 }">{{ point.lossDb == null ? '—' : fmtDb(point.lossDb) }}</dd>
        </div>
      </dl>
    </div>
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
.ds-wrap { cursor: crosshair; }
/* The point card: beside the marked frequency, flipped left near the right edge. */
.ds-point {
  position: absolute; z-index: 1; pointer-events: none; min-width: 184px;
  padding: 7px 9px 8px; border-radius: 8px;
  background: rgba(10, 12, 16, .92); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .12), 0 6px 14px rgba(0, 0, 0, .5);
  font: 500 10.5px/1.3 var(--m-font-ui, system-ui); color: rgba(255, 255, 255, .62);
}
.ds-point.is-right { transform: translateX(10px); }
.ds-point.is-left { transform: translateX(calc(-100% - 10px)); }
.ds-point-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 5px; }
.ds-point-head > * { white-space: nowrap; }
.ds-point-head span { font: 700 12px/1 var(--m-font-mono, ui-monospace, monospace); color: #eaf6f8; }
.ds-point-head em { font: 700 8px/1 var(--m-font-ui, system-ui); font-style: normal; letter-spacing: .12em; color: rgba(255, 255, 255, .42); }
.ds-point dl { margin: 0; display: flex; flex-direction: column; gap: 2px; }
.ds-point dl > div { display: flex; justify-content: space-between; gap: 12px; }
.ds-point dd { margin: 0; font: 600 10.5px/1.3 var(--m-font-mono, ui-monospace, monospace); color: #eaf6f8; font-variant-numeric: tabular-nums; }
.ds-point dd.is-loss { color: #ff8a80; }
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
