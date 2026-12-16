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
 * ECHO (violet) and REVERB (blue, dev — the DISTANCE param) are "available"
 * areas: what each fader could still take off, shrinking as it rises.
 * Removed (owner, December 2026): a grey VOICE area (the voice's level per
 * band) and a point readout under the plot reading the voice-to-noise gap at
 * one frequency — they explained the red strip but did not help choose a
 * setting; before them, a hatched NOISE REMOVED band, a draggable Sensitivity
 * line and a live OUT line. With nothing to draw a `message` says why. Draws
 * only — every curve is handed in.
 * INPUT (owner, December 2026), while playing only: a thin mid-grey
 * line (light grey until THRESH's line went white) of the input's level per band right now (`liveInDb`), one solid colour.
 * It was tinted by the live cut (white → amber, then grey → red where voice was
 * cut) and both were removed: the colour flickered and said nothing the red
 * VOICE LOST strip does not. Smoothed lightly for the eye (LIVE_SMOOTH per
 * meter update), never fed back to anything.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { echoDepthFor } from '../../../audio/denoiserProcessor.js'

const props = defineProps({
  /** The noise the kernel decides against, per band, dB, WITH Sensitivity added (the noise level is this − threshold). */
  profileDb: { type: Object, default: null }, // Float32Array | null
  sampleRate: { type: Number, default: 44100 },
  height: { type: Number, default: 160 },
  /**
   * Which layers are drawn (owner, December 2026: each can be turned off from
   * the legend). A missing key reads as shown. With `voice` off the strip's
   * height goes to the plot.
   */
  layers: { type: Object, default: () => ({}) },
  accent: { type: String, default: '#e8a33d' },
  /** Shown over the plot when there is nothing to draw. */
  message: { type: String, default: '' },
  /** Sensitivity, dB, taken back off `profileDb` for the noise level. */
  threshold: { type: Number, default: 0 },
  /** The THRESH line's colour (the fader's well). */
  thresholdColour: { type: String, default: '#f2f4f5' },
  /** Mean cut on the voice per display band, dB (NaN = too little voice to say), or null. */
  voiceLossDb: { type: Object, default: null },
  /** A newer voice measurement is running: the lane is drawn faded. */
  voiceBusy: { type: Boolean, default: false },
  /** How far these settings measurably lower the noise, dB (RESULT's figure), or null. */
  noiseDropDb: { type: Number, default: null },
  /** While playing: the input's level per band now, dB on the profile's scale; null when stopped. */
  liveInDb: { type: Object, default: null },
  /**
   * ROOM: the predicted late tail per display band, dB on the profile's scale
   * (no Sensitivity), before and after the cut — the mean power of the cells
   * the tail owns (denoiserVoiceLoss.js). NaN where too few. null = not shown.
   */
  roomBeforeDb: { type: Object, default: null },
  roomAfterDb: { type: Object, default: null },
  /** The same at ECHO 100 (after): the most ECHO can reach. The area is ECHO after → this. */
  roomMaxDb: { type: Object, default: null },
  /**
   * ECHO's AREA (owner, December 2026: on REVERB's footing): the predicted
   * late tail per display band, at the estimate, where it stands over the
   * noise (denoiserVoiceLoss.js tailBands). The fader's depth (echoDepthFor
   * `echoAmount`) is taken off here, so a move needs no re-measure.
   */
  echoTailDb: { type: Object, default: null },
  echoAmount: { type: Number, default: 0 },
  /**
   * REVERB (the DISTANCE param, dev): the reverberation the WPE filter takes
   * off at its top, per display band, dB on the profile's scale — before the
   * cut and after the noise gain at REVERB 0 (denoiserVoiceLoss.js
   * distanceBands). NaN where too few. null = not shown.
   */
  reverbBeforeDb: { type: Object, default: null },
  reverbAfterDb: { type: Object, default: null },
  /** The REVERB blend, 0–0.99 (distanceMixFor: 0.4 dB a fader step): it leaves (1 − mix)² of the reverberation's power. */
  reverbMix: { type: Number, default: 0 },
})

/** The voice-lost strip above the plot: its box (px, added to `height`), and the bars' reach. */
const LANE_BOX = 30
/** Whether layer `k` is drawn (see `layers`). */
const shown = k => props.layers?.[k] !== false
const LANE_PAD = 4
const VOICE_LANE_MAX_DB = 12
/** How far under where it started the REVERB area reaches (dB): the fader's leftover past it is not drawn. */
const REVERB_SHOWN_DB = 40
/** A bar's colour is at full strength from this cut (dB), faint below it. */
const VOICE_LANE_FULL_DB = 6
const VOICE_RED = '#ff5f57'
/** ROOM's colour: apart from the noise's amber, the voice's red and INPUT's grey. */
const ROOM_VIOLET = '#a98bff'
/** REVERB's colour: blue, apart from ECHO's violet. */
const REVERB_BLUE = '#5ea2ff'


const MIN_DB = -120
const LIVE_COLOUR = 'rgba(140, 150, 157, 0.9)'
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
  const laneBox = shown('voice') ? LANE_BOX : 0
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
  const GL = 34, GR = 8, GT = laneBox + 8, GB = 20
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
  const t = props.threshold
  const drop = Math.max(0, props.noiseDropDb ?? 0)
  const noiseAfter = b => line[b] - t - drop
  if (line && shown('noise')) {
    const n = line.length
    const before = b => line[b] - t
    const after = noiseAfter
    path(n, after)
    g.fillStyle = withAlpha(props.accent, 0.42)
    g.fill()
    stroke(n, after, withAlpha(props.accent, 0.95))
    if (drop > 0.3) {
      // Amber, as the noise is: it is where the amber area started.
      stroke(n, before, withAlpha(props.accent, 0.85), 1.2, [4, 3])
    }
  }

  /**
   * An "available" area: per band from `topDb` down to `bottomDb` (clamped at
   * the noise's area, so the two never mix into a third colour), with a
   * dashed line at `startDb`, where it started. Runs of drawable bands only;
   * a run touching an end of the axis is held out to the plot's side.
   */
  const availableArea = (n, ok, topDb, bottomDb, startDb, colour, a) => {
    const floorY = b => (line && line.length === n ? yOfDb(noiseAfter(b)) : base)
    const runs = []
    let run = null
    for (let b = 0; b < n; b++) {
      if (!ok(b)) { run = null; continue }
      if (!run) { run = []; runs.push(run); if (b === 0) run.push([GL, 0]) }
      run.push([xOfBand(b, n), b])
      if (b === n - 1) run.push([GL + pw, b])
    }
    const top = b => yOfDb(topDb(b))
    const bottom = b => Math.max(top(b), Math.min(yOfDb(bottomDb(b)), floorY(b)))
    g.fillStyle = withAlpha(colour, 0.5 * a)
    for (const r of runs) {
      for (let i = 0; i + 1 < r.length; i++) {
        const [x0, b0] = r[i]
        const [x1, b1] = r[i + 1]
        const t0 = top(b0), t1 = top(b1)
        const f0 = bottom(b0), f1 = bottom(b1)
        if (f0 - t0 < 0.5 && f1 - t1 < 0.5) continue
        g.beginPath()
        g.moveTo(x0, t0); g.lineTo(x1, t1); g.lineTo(x1, f1); g.lineTo(x0, f0)
        g.closePath()
        g.fill()
      }
    }
    g.setLineDash([4, 3])
    g.strokeStyle = withAlpha(colour, 0.8 * a)
    g.lineWidth = 1.2
    g.lineJoin = 'round'
    for (const r of runs) {
      if (r.length < 2) continue
      g.beginPath()
      r.forEach(([x, b], i) => (i ? g.lineTo(x, yOfDb(startDb(b))) : g.moveTo(x, yOfDb(startDb(b)))))
      g.stroke()
    }
    g.setLineDash([])
  }

  // REVERB AVAILABLE (dev): the reverberation the WPE filter can still take
  // off — from where these settings leave it (the measured after × (1 − mix)²,
  // power-summed with the noise under it) down to the noise or 40 dB under
  // where it started, whichever is higher, since REVERB 100 removes all of what it predicts. So
  // it shrinks as the fader rises and is gone at the top; dashed where it
  // started. Not dimmed while the voice-loss run re-measures. Drawn first, under ECHO: it sits mostly inside speech, ECHO
  // after words.
  const vb = props.reverbBeforeDb
  const va = props.reverbAfterDb
  if (vb && va && vb.length === va.length && shown('reverb')) {
    const left = 1 - Math.min(1, Math.max(0, props.reverbMix))
    // The blend leaves 20·log10(1 − mix) dB; since December 2026 the fader is
    // in dB (distanceMixFor), so that is −0.4 dB a step: −20 at 50, −40 at
    // 100 (it was the blend itself: −6 at 50, −20 at 90, −∞ only at 100). Drawn down to the
    // noise, a band whose reverb stood 80 dB over the noise was still half
    // its area at 99 and vanished in one step at 100. So the area stops
    // REVERB_SHOWN_DB under where it started (a leftover that far under the
    // reverb, inside speech, is not heard) and closes smoothly by 99; and
    // the leftover is summed IN POWER with the noise it sits on, so where the
    // reverb is near the noise the top lands on the noise line, not under it.
    const lp = left * left
    const hasFloor = line && line.length === va.length
    const topOf = b => {
      const floorP = hasFloor ? 10 ** (noiseAfter(b) / 10) : 0
      const p = floorP + lp * 10 ** (va[b] / 10)
      return p > 0 ? 10 * Math.log10(p) : -Infinity
    }
    availableArea(
      va.length,
      b => va[b] === va[b] && vb[b] === vb[b],
      topOf,
      b => va[b] - REVERB_SHOWN_DB,
      b => vb[b],
      // Full strength while it re-measures (owner, December 2026): it
      // dimmed for seconds after every NOISE / ECHO move; it now updates in
      // place when the new figures land.
      REVERB_BLUE, 1,
    )
  }

  // ECHO AVAILABLE (owner, December 2026), ON REVERB'S FOOTING (owner,
  // December 2026: ECHO's band was thin beside REVERB's because the two were
  // drawn differently): the predicted tail itself, from where ECHO's depth
  // (0.4 dB a step, 20 at 50, 40 at 100) leaves it — power-summed with the
  // noise under it — down to the noise or 40 dB under where it started. Gone
  // at 100; dashed where it started. ⚠ Like REVERB's, it is what ECHO aims
  // at, not the measured drop in the sound (RESULT's ECHO row): it was drawn
  // as before → ECHO 100 measured, a band of ~3 dB on a real room, until then.
  const et = props.echoTailDb
  if (et && shown('echo')) {
    const depth = echoDepthFor(props.echoAmount)
    const hasFloor = line && line.length === et.length
    const topOf = b => {
      const floorP = hasFloor ? 10 ** (noiseAfter(b) / 10) : 0
      const p = floorP + 10 ** ((et[b] - depth) / 10)
      return 10 * Math.log10(p)
    }
    availableArea(
      et.length,
      b => et[b] === et[b],
      topOf,
      b => et[b] - echoDepthFor(100),
      b => et[b],
      // Full strength while it re-measures (owner, December 2026).
      ROOM_VIOLET, 1,
    )
  }

  // THRESH (owner, December 2026): the line the gain decides against — the
  // noise profile raised by THRESH (`profileDb` already carries it), so it
  // moves with the fader at once, before any re-measurement. Sound under it
  // counts as noise. Drawn over the areas, in the fader's colour, labelled at
  // its right end.
  if (line && shown('thresh')) {
    const n = line.length
    stroke(n, b => line[b], withAlpha(props.thresholdColour, 0.95), 1.6)
    const yEnd = yOfDb(line[n - 1] === line[n - 1] ? line[n - 1] : line[n - 2])
    g.font = "600 9px 'JetBrains Mono', ui-monospace, monospace"
    g.textAlign = 'right'
    g.textBaseline = 'bottom'
    g.fillStyle = withAlpha(props.thresholdColour, 0.95)
    g.fillText(`THRESH ${t > 0 ? '+' : t < 0 ? '−' : ''}${Math.abs(t)}`, GL + pw - 4, Math.max(GT + 12, Math.min(base - 2, yEnd - 3)))
  }

  // INPUT, while playing: the input per band, one solid line.
  if (props.liveInDb && liveIn) stroke(liveIn.length, b => liveIn[b], LIVE_COLOUR, 1.6)

  // VOICE LOST: its own strip above the plot, on the plot's frequency axis.
  if (laneBox) {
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

watch(() => [props.profileDb, props.sampleRate, props.threshold, props.voiceLossDb, props.voiceBusy, props.noiseDropDb, props.roomBeforeDb, props.roomAfterDb, props.roomMaxDb, props.echoTailDb, props.echoAmount, props.reverbBeforeDb, props.reverbAfterDb, props.reverbMix, props.thresholdColour, props.layers], schedule, { deep: true })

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
    <p v-if="message" class="ds-message" :style="{ top: `${(layers.voice === false ? 0 : LANE_BOX) + 14}px` }"><span>{{ message }}</span></p>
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
