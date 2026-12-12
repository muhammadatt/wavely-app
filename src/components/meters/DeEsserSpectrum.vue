<script setup>
import { ref } from 'vue'
import { useMeterFrame } from './ballistics.js'
import { applyTilt, createLogMapper } from '../../audio/dsp/spectrumDisplay.js'

/**
 * The input's spectrum, drawn BEHIND the De-Esser's response curve on the
 * same log-frequency axis, so the Detect and Band corners the panel marks over
 * it can be read against the voice: a low "s" sitting under the band says pull
 * Band down; vowel energy crossing the Detect line says raise Detect.
 *
 * Deliberately quiet — a filled trace at low contrast. It is context for the
 * curve and the two markers, not an analyzer; the app has one of those.
 * Tilted 4.5 dB/oct (the analyzer's own programme-material convention) so the
 * sibilance octave is not drawn in the bottom few pixels.
 */
const props = defineProps({
  /** Returns the input's spectrum tap (levelTap.createSpectrumTap), or null. */
  tapFn: { type: Function, required: true },
  minHz: { type: Number, default: 100 },
  maxHz: { type: Number, default: 20000 },
  /** dB range of the trace after tilt, bottom to top. */
  floorDb: { type: Number, default: -100 },
  topDb: { type: Number, default: -20 },
  /**
   * A band to draw in colour, { lo, hi, color } (Hz): the De-Esser's MONITOR
   * paints the part of the spectrum the detector hears, so the display says
   * what is playing. Null draws the whole trace quiet.
   */
  highlight: { type: Object, default: null },
  /**
   * Returns the de-esser's reduction right now, dB (positive; the GR meter's
   * value), or null. While it is cutting, the spectrum INSIDE `triggerBand`
   * lights up in `triggerColor`: what the detector heard that set it off, not
   * where the cut lands (a broadband Duck cuts the whole width).
   */
  triggerFn: { type: Function, default: null },
  /** The detector's band, { lo, hi } (Hz). */
  triggerBand: { type: Object, default: null },
  triggerColor: { type: String, default: '#38d6e8' },
  /**
   * The THRESHOLD, drawn on the spectrum across `triggerBand`: returns the
   * detector's last reading `{ lvl, thr, sib }` (dB re the Amount threshold)
   * or null. No `detFn`, no line. The part of the spectrum that rises above
   * the line is drawn in `overColor`.
   */
  detFn: { type: Function, default: null },
  /** The Sensitivity in effect, dB; the line sits at minus this when nothing plays. */
  sensitivity: { type: Number, default: 0 },
  /** The line is being dragged or has focus: draw it heavier, with its value. */
  thresholdHot: { type: Boolean, default: false },
  overColor: { type: String, default: '#ff6b57' },
})

const canvasEl = ref(null)
const CELLS = 180
const TILT_DB_PER_OCT = 4.5
/** Reduction (dB) at which the detector counts as triggered. */
const TRIGGER_DB = 1
/**
 * The light holds this long after the reduction lets go — the analyser reads
 * a ~93 ms window, so the spectrum shows an S a little after it — then fades
 * over TRIGGER_FADE_S, so a run of S's reads as steady rather than flicker.
 */
const TRIGGER_HOLD_S = 0.15
const TRIGGER_FADE_S = 0.25
let triggerAge = Infinity

/*
 * THE THRESHOLD ON THE SPECTRUM. The detector compares ONE level - its band's
 * peak follower (CLASSIC) or the event's peak over its context (SMOOTH) -
 * against the threshold, and that level is not on the spectrum's per-bin dB
 * scale. So the line is placed by CALIBRATION: whenever the detector reports
 * an S near the threshold, the tallest point of the spectrum inside its band
 * is compared with the detector's level, and the difference (smoothed over
 * about a second) maps the detector's scale onto the spectrum's. With it the
 * band's tallest peak pokes above the line by about as much as the detector
 * is over, and stays under it while the detector is under. Before the first
 * S it uses CAL_DEFAULT_DB (measured on narration at the default settings: the pairs cluster at
 * −47 to −52 dB).
 */
const CAL_DEFAULT_DB = -50
const CAL_TAU_MS = 900
/** Only readings this close to the threshold calibrate: there the picture matters. */
const CAL_WINDOW_DB = 15
const LINE_TAU_MS = 60
const CAL_STEP_DB = 6
const HELD_FALL_DB_PER_S = 60
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const PEAK_HOLD_MS = 1500
const AMBER = '#e8a33d'
let calDb = CAL_DEFAULT_DB
let pHeld = -Infinity
/** The spectrum, peak-held per cell (falling HELD_FALL_DB_PER_S): what the line is read against. */
let held = null
let lvlHeld = -Infinity
let lastDet = null
let lineDb = null
let peakDb = -Infinity
let peakOver = 0
let peakAge = Infinity
let mapper = null
let mapperKey = ''

useMeterFrame((dtMs) => draw(dtMs / 1000))

/** The spectrum's tallest point inside [lo, hi] Hz, or -Infinity. */
function bandPeak(values, lo, hi) {
  let p = -Infinity
  for (let d = 0; d < mapper.cells; d++) {
    const f = mapper.centers[d]
    if (f >= lo && f <= hi && values[d] > p) p = values[d]
  }
  return p
}

/** Follow the detector: calibrate, place the line, hold the last S's peak. */
function updateThreshold(values, band, dtMs) {
  const d = props.detFn?.() ?? null
  const fresh = d && d !== lastDet
  lastDet = d
  // Both sides are PEAK-HELD (falling HELD_FALL_DB_PER_S) before they are
  // compared: the analyser reads a ~93 ms window and lags the detector at an
  // S's onset, so raw pairs read the spectrum low on the first post of every S.
  const fall = HELD_FALL_DB_PER_S * dtMs / 1000
  if (!held || held.length !== values.length) held = new Float32Array(values.length).fill(-Infinity)
  for (let i = 0; i < values.length; i++) held[i] = Math.max(values[i], held[i] - fall)
  pHeld = bandPeak(held, band.lo, band.hi)
  lvlHeld -= fall
  // Only S's calibrate and mark: in SMOOTH the level is the full-band peak,
  // and vowels, never judged, would pull the line toward their own shape.
  if (fresh && d.sib) {
    lvlHeld = Math.max(lvlHeld, d.lvl)
    if (pHeld > props.floorDb && d.lvl > d.thr - CAL_WINDOW_DB) {
      // One odd pair moves it at most CAL_STEP_DB, so an outlier cannot swing the line.
      const sample = clamp(pHeld - lvlHeld, calDb - CAL_STEP_DB, calDb + CAL_STEP_DB)
      calDb += (sample - calDb) * (1 - Math.exp(-dtMs / CAL_TAU_MS))
    }
  }
  if (fresh && d.sib && (d.lvl >= peakDb || peakAge > PEAK_HOLD_MS)) {
    peakDb = d.lvl
    peakOver = d.lvl - d.thr
    peakAge = 0
  }
  peakAge += dtMs
  if (peakAge > PEAK_HOLD_MS + 600) peakDb = -Infinity
  const target = (d && !props.thresholdHot ? d.thr : -props.sensitivity)
  lineDb = lineDb == null || props.thresholdHot ? target : lineDb + (target - lineDb) * (1 - Math.exp(-dtMs / LINE_TAU_MS))
}

/** 1 while triggered (and held), fading to 0 after. */
function triggerLevel(dt) {
  const step = Math.min(0.1, Math.max(0, dt || 0))
  if (!props.triggerFn) triggerAge = Infinity
  else if (props.triggerFn() >= TRIGGER_DB) triggerAge = 0
  else triggerAge += step
  if (triggerAge <= TRIGGER_HOLD_S) return 1
  return Math.max(0, 1 - (triggerAge - TRIGGER_HOLD_S) / TRIGGER_FADE_S)
}

function draw(dt) {
  const canvas = canvasEl.value
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (w === 0 || h === 0) return
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, w, h)

  const tap = props.tapFn?.() ?? null
  if (!tap) return
  const key = `${tap.binCount}:${tap.binWidthHz}`
  if (key !== mapperKey) {
    mapper = createLogMapper({ binCount: tap.binCount, binWidthHz: tap.binWidthHz, cells: CELLS, minHz: props.minHz, maxHz: props.maxHz })
    mapperKey = key
  }
  const values = applyTilt(mapper.map(tap.getSpectrumDb(), props.floorDb - 40), mapper.centers, TILT_DB_PER_OCT)
  const trigger = triggerLevel(dt)
  const span = Math.log2(props.maxHz / props.minHz)
  const xFor = (f) => (Math.log2(f / props.minHz) / span) * w
  const yFor = (db) => Math.min(h, Math.max(0, ((props.topDb - db) / (props.topDb - props.floorDb)) * h))

  const fillPath = () => {
    ctx.beginPath()
    ctx.moveTo(xFor(mapper.centers[0]), h)
    for (let d = 0; d < mapper.cells; d++) ctx.lineTo(xFor(mapper.centers[d]), yFor(values[d]))
    ctx.lineTo(xFor(mapper.centers[mapper.cells - 1]), h)
    ctx.closePath()
  }
  const tracePath = () => {
    ctx.beginPath()
    for (let d = 0; d < mapper.cells; d++) {
      const x = xFor(mapper.centers[d])
      const y = yFor(values[d])
      if (d === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
  }
  fillPath()
  ctx.fillStyle = 'rgba(255,255,255,.07)'
  ctx.fill()
  tracePath()
  ctx.strokeStyle = 'rgba(255,255,255,.22)'
  ctx.lineWidth = 1
  ctx.stroke()

  // A band painted in colour: MONITOR's (`highlight`, steady) or the
  // detector's while it triggers (`triggerBand`, at the trigger's level).
  const paintBand = (lo, hi, color, fillAlpha, lineAlpha) => {
    const x0 = xFor(Math.max(lo, props.minHz))
    const x1 = xFor(Math.min(hi, props.maxHz))
    ctx.save()
    ctx.beginPath()
    ctx.rect(x0, 0, x1 - x0, h)
    ctx.clip()
    fillPath()
    ctx.globalAlpha = fillAlpha
    ctx.fillStyle = color
    ctx.fill()
    tracePath()
    ctx.globalAlpha = lineAlpha
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    ctx.stroke()
    ctx.restore()
  }
  const hl = props.highlight
  if (hl && hl.hi > hl.lo) paintBand(hl.lo, hl.hi, hl.color, 0.22, 1)
  const tb = props.triggerBand
  if (trigger > 0 && tb && tb.hi > tb.lo) paintBand(tb.lo, tb.hi, props.triggerColor, 0.38 * trigger, trigger)
  if (props.detFn && tb && tb.hi > tb.lo) drawThreshold(ctx, values, tb, w, h, xFor, yFor, dt * 1000)
}

const fmt = db => (Math.abs(db) < 0.05 ? '0.0 dB' : `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} dB`)

function drawThreshold(ctx, values, tb, w, h, xFor, yFor, dtMs) {
  updateThreshold(values, tb, Math.min(100, Math.max(0, dtMs || 0)))
  const x0 = xFor(Math.max(tb.lo, props.minHz))
  const x1 = xFor(Math.min(tb.hi, props.maxHz))
  if (x1 - x0 < 8) return
  const yl = Math.round(yFor(lineDb + calDb)) + 0.5

  // The band's spectrum PEAK-HELD, a thin trace over the live one: the live
  // analyser lags and smears a short S, the held trace keeps its top long
  // enough to read against the line (and is what the line is calibrated on).
  const heldPath = (close) => {
    ctx.beginPath()
    let started = false
    for (let d = 0; d < mapper.cells; d++) {
      const f = mapper.centers[d]
      if (f < tb.lo || f > tb.hi) continue
      const x = xFor(f)
      const y = yFor(held[d])
      if (!started) { ctx.moveTo(x, close ? h : y); if (close) ctx.lineTo(x, y); started = true } else ctx.lineTo(x, y)
      if (close && (d === mapper.cells - 1 || mapper.centers[d + 1] > tb.hi)) ctx.lineTo(x, h)
    }
    if (close) ctx.closePath()
  }
  ctx.save()
  ctx.beginPath()
  ctx.rect(x0, 0, x1 - x0, h)
  ctx.clip()
  heldPath(false)
  ctx.strokeStyle = 'rgba(232,236,240,.45)'
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.restore()

  // ABOVE the line: the part of the held spectrum over the threshold - what
  // is setting the detector off - filled and edged in the over colour.
  ctx.save()
  ctx.beginPath()
  ctx.rect(x0, 0, x1 - x0, yl)
  ctx.clip()
  heldPath(true)
  ctx.fillStyle = props.overColor
  ctx.globalAlpha = 0.45
  ctx.fill()
  heldPath(false)
  ctx.globalAlpha = 1
  ctx.strokeStyle = props.overColor
  ctx.lineWidth = 1.5
  ctx.stroke()
  ctx.restore()

  // The threshold, with a grip at its right end that says it moves.
  const hot = props.thresholdHot
  const lx0 = x0 + 6
  const lx1 = x1 - 6
  ctx.strokeStyle = AMBER
  ctx.lineWidth = hot ? 2 : 1.5
  ctx.beginPath()
  ctx.moveTo(lx0, yl)
  ctx.lineTo(lx1, yl)
  ctx.stroke()
  ctx.fillStyle = AMBER
  ctx.beginPath()
  ctx.roundRect?.(lx1 - 16, yl - 3.5, 16, 7, 3.5)
  ctx.fill()
  ctx.fillStyle = 'rgba(11,14,19,.85)'
  for (const gx of [lx1 - 11, lx1 - 8, lx1 - 5]) ctx.fillRect(gx, yl - 2, 1, 4)
  ctx.textBaseline = 'alphabetic'
  ctx.font = '700 9px var(--m-font-ui, sans-serif)'
  ctx.fillStyle = AMBER
  const label = hot ? `THRESHOLD ${fmt(-props.sensitivity)}` : 'THRESHOLD'
  const ty = yl - 4 < 30 ? yl + 12 : yl - 4
  ctx.fillText(label, lx0 + 2, ty)

  // The last S, held 1.5 s: how far over (+) or under (−) the threshold the
  // DETECTOR read it - a figure, not a mark, because the detector's scale only
  // roughly matches the spectrum's (the line is calibrated on a median).
  if (peakDb > -Infinity) {
    const fade = peakAge <= PEAK_HOLD_MS ? 1 : Math.max(0, 1 - (peakAge - PEAK_HOLD_MS) / 600)
    ctx.globalAlpha = fade
    ctx.font = '600 9px var(--m-font-mono, monospace)'
    ctx.textAlign = 'right'
    ctx.fillStyle = peakOver > 0 ? props.overColor : 'rgba(210,216,222,.75)'
    ctx.fillText(`LAST S ${fmt(peakOver)}`, lx1 - 22, ty)
    ctx.textAlign = 'left'
    ctx.globalAlpha = 1
  }
}
</script>

<template>
  <canvas ref="canvasEl" class="absolute inset-0 w-full h-full" aria-hidden="true"></canvas>
</template>
