<script setup>
/**
 * Spectral Denoise display, on the kernel's log display grid (40 Hz to
 * Nyquist) with dB and Hz labels:
 *   NOISE    an amber area: where these settings put the noise — the noise
 *            level (the profile WITHOUT Sensitivity) less the MEASURED drop
 *            (`noiseDropDb`, the RESULT figure). It sinks as Reduction or Sens
 *            go up and sits on the noise at Reduction 0.
 *   NOISE PROFILE  a dashed amber line: the profile itself (learned, or ADAPTIVE's
 *            tracked noise), where the noise started — drawn once it has moved.
 * VOICE LOST, a strip of its OWN above the plot (LANE_BOX, the canvas grows by
 * it), on the plot's frequency axis: a bar per display band hanging from its
 * top, as deep as the settings' mean cut on the voice there (`voiceLossDb`)
 * and stronger in colour the deeper (full at VOICE_LANE_FULL_DB) — the other
 * side of the trade-off: the noise sinks, the red grows.
 * Removed (owner, December 2026): a grey VOICE area (the voice's level per
 * band) and a point readout under the plot reading the voice-to-noise gap at
 * one frequency — they explained the red strip but did not help choose a
 * setting; before them, a hatched NOISE REMOVED band, a draggable Sensitivity
 * line and a live OUT line. With nothing to draw a `message` says why. Draws
 * only — every curve is handed in.
 * INPUT (owner, December 2026), while playing only: a thin light-grey
 * line of the input's level per band right now (`liveInDb`), one solid colour.
 * It was tinted by the live cut (white → amber, then grey → red where voice was
 * cut) and both were removed: the colour flickered and said nothing the red
 * VOICE LOST strip does not. Smoothed lightly for the eye (LIVE_SMOOTH per
 * meter update), never fed back to anything.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  /** The noise the kernel decides against, per band, dB, WITH Sensitivity added (the noise level is this − threshold). */
  profileDb: { type: Object, default: null }, // Float32Array | null
  sampleRate: { type: Number, default: 44100 },
  height: { type: Number, default: 160 },
  accent: { type: String, default: '#e8a33d' },
  /** Shown over the plot when there is nothing to draw. */
  message: { type: String, default: '' },
  /** Sensitivity, dB, taken back off `profileDb` for the noise level. */
  threshold: { type: Number, default: 0 },
  /** Mean cut on the voice per display band, dB (NaN = too little voice to say), or null. */
  voiceLossDb: { type: Object, default: null },
  /** A newer voice measurement is running: the lane is drawn faded. */
  voiceBusy: { type: Boolean, default: false },
  /** How far these settings measurably lower the noise, dB (RESULT's figure), or null. */
  noiseDropDb: { type: Number, default: null },
  /** While playing: the input's level per band now, dB on the profile's scale; null when stopped. */
  liveInDb: { type: Object, default: null },
  /**
   * Style variation, on the bench only (owner, December 2026: the layout and
   * what it shows are settled; trying how it is drawn). Same curves in each:
   *   studio  the shipping look — a flat amber area, a dashed profile
   *   glow    the area fades toward the floor; the lines glow a little
   *   outline no solid area: a crisp line with a faint wash under it
   *   bands   an analyser's bars, one per band, the profile as steps
   *   lcd     a phosphor screen: dotted grid, the area in scanlines
   */
  look: { type: String, default: 'studio' },
})

/** The voice-lost strip above the plot: its box (px, added to `height`), and the bars' reach. */
const LANE_BOX = 30
const LANE_PAD = 4
const VOICE_LANE_MAX_DB = 12
/** A bar's colour is at full strength from this cut (dB), faint below it. */
const VOICE_LANE_FULL_DB = 6
const VOICE_RED = '#ff5f57'


const MIN_DB = -120
const LIVE_COLOUR = 'rgba(214, 222, 226, 0.85)'
/** Share of each meter update the drawn line moves by (in dB): enough to calm the flicker. */
const LIVE_SMOOTH = 0.5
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
  const look = props.look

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
  if (look === 'lcd') g.setLineDash([1, 3])
  if (look === 'glow' || look === 'outline') g.strokeStyle = 'rgba(255,255,255,.045)'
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
  g.setLineDash([])

  // Band b spans [b, b+1)/n of the log axis; draw at its centre.
  const xOfBand = (b, n) => GL + ((b + 0.5) / n) * pw

  // Curves run edge to edge of the plot: the first and last bands' values are
  // held out to the plot's sides, as INPUT's finer bands nearly were already
  // (the coarser noise profile stopped half a band short and showed an edge).
  const trace = (n, at) => {
    g.moveTo(GL, yOfDb(at(0)))
    for (let b = 0; b < n; b++) g.lineTo(xOfBand(b, n), yOfDb(at(b)))
    g.lineTo(GL + pw, yOfDb(at(n - 1)))
  }
  const path = (n, top) => {
    g.beginPath()
    trace(n, top)
    g.lineTo(GL + pw, base)
    g.lineTo(GL, base)
    g.closePath()
  }
  const stroke = (n, at, style, width = 1.2, dash = []) => {
    g.beginPath()
    trace(n, at)
    g.setLineDash(dash)
    g.strokeStyle = style
    g.lineWidth = width
    g.lineJoin = 'round'
    g.stroke()
    g.setLineDash([])
  }

  // NOISE where these settings put it, and where it started.
  const line = props.profileDb
  if (line) {
    const n = line.length
    const t = props.threshold
    const drop = Math.max(0, props.noiseDropDb ?? 0)
    const before = b => line[b] - t
    const after = b => line[b] - t - drop
    const moved = drop > 0.3
    const glow = (blur, colour) => { g.shadowBlur = blur; g.shadowColor = colour }
    const noGlow = () => { g.shadowBlur = 0; g.shadowColor = 'transparent' }
    if (look === 'glow') {
      path(n, after)
      let top = base
      for (let b = 0; b < n; b++) top = Math.min(top, yOfDb(after(b)))
      const grad = g.createLinearGradient(0, top, 0, base)
      grad.addColorStop(0, withAlpha(props.accent, 0.5))
      grad.addColorStop(1, withAlpha(props.accent, 0.04))
      g.fillStyle = grad
      g.fill()
      glow(8, withAlpha(props.accent, 0.8))
      stroke(n, after, withAlpha(props.accent, 1), 1.6)
      noGlow()
      if (moved) stroke(n, before, withAlpha(props.accent, 0.7), 1.2, [4, 3])
    } else if (look === 'outline') {
      path(n, after)
      g.fillStyle = withAlpha(props.accent, 0.1)
      g.fill()
      stroke(n, after, withAlpha(props.accent, 1), 2)
      if (moved) stroke(n, before, withAlpha(props.accent, 0.75), 1, [2, 3])
    } else if (look === 'bands') {
      const gap = n > 60 ? 0.5 : 1
      g.fillStyle = withAlpha(props.accent, 0.5)
      for (let b = 0; b < n; b++) {
        const x0 = GL + (b / n) * pw
        const x1 = GL + ((b + 1) / n) * pw
        const y = yOfDb(after(b))
        g.fillRect(x0 + gap / 2, y, Math.max(0.5, x1 - x0 - gap), base - y)
        g.fillStyle = withAlpha(props.accent, 0.95)
        g.fillRect(x0 + gap / 2, y, Math.max(0.5, x1 - x0 - gap), 1.5)
        g.fillStyle = withAlpha(props.accent, 0.5)
      }
      if (moved) {
        g.beginPath()
        for (let b = 0; b < n; b++) {
          const y = yOfDb(before(b))
          const x0 = GL + (b / n) * pw
          b ? g.lineTo(x0, y) : g.moveTo(x0, y)
          g.lineTo(GL + ((b + 1) / n) * pw, y)
        }
        g.setLineDash([4, 3]); g.strokeStyle = withAlpha(props.accent, 0.85); g.lineWidth = 1.2; g.stroke(); g.setLineDash([])
      }
    } else if (look === 'lcd') {
      g.save()
      path(n, after)
      g.clip()
      g.fillStyle = withAlpha(props.accent, 0.1)
      g.fillRect(GL, GT, pw, ph)
      g.fillStyle = withAlpha(props.accent, 0.55)
      for (let y = Math.floor(GT); y < base; y += 3) g.fillRect(GL, y, pw, 1)
      g.restore()
      glow(4, withAlpha(props.accent, 0.9))
      stroke(n, after, withAlpha(props.accent, 1), 1.4)
      noGlow()
      if (moved) stroke(n, before, withAlpha(props.accent, 0.8), 1.2, [2, 4])
    } else {
      path(n, after)
      g.fillStyle = withAlpha(props.accent, 0.42)
      g.fill()
      stroke(n, after, withAlpha(props.accent, 0.95))
      // Amber, as the noise is: it is where the amber area started.
      if (moved) stroke(n, before, withAlpha(props.accent, 0.85), 1.2, [4, 3])
    }
  }

  // INPUT, while playing: the input per band, one solid line.
  if (props.liveInDb && liveIn) {
    if (look === 'glow' || look === 'lcd') { g.shadowBlur = 6; g.shadowColor = 'rgba(214, 222, 226, .6)' }
    stroke(liveIn.length, b => liveIn[b], look === 'outline' ? 'rgba(214, 222, 226, 0.75)' : LIVE_COLOUR, look === 'outline' ? 1.2 : 1.6)
    g.shadowBlur = 0; g.shadowColor = 'transparent'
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

/** INPUT as drawn: the meter's bands, eased toward each update. */
let liveIn = null
function ease(cur, next) {
  if (!next) return null
  if (!cur || cur.length !== next.length) return Float32Array.from(next)
  for (let i = 0; i < next.length; i++) cur[i] += (next[i] - cur[i]) * LIVE_SMOOTH
  return cur
}
watch(() => props.liveInDb, a => {
  liveIn = a ? ease(liveIn, a) : null
  schedule()
})

function schedule() {
  if (!raf) raf = requestAnimationFrame(() => draw(performance.now()))
}

watch(() => [props.look, props.profileDb, props.sampleRate, props.threshold, props.voiceLossDb, props.voiceBusy, props.noiseDropDb], schedule)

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
  <div ref="wrap" class="ds-wrap" :class="`is-${look}`" :style="{ height: `${height + LANE_BOX}px` }">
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
.ds-wrap.is-glow { background: radial-gradient(120% 90% at 50% 100%, #14120d, #07090c 70%); }
.ds-wrap.is-outline { background: #0a0c0f; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .09); }
.ds-wrap.is-lcd {
  background: radial-gradient(130% 110% at 50% 45%, #15110a, #0a0805 80%);
  box-shadow: inset 0 0 0 1px rgba(232, 163, 61, .14), inset 0 0 24px rgba(0, 0, 0, .8);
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
