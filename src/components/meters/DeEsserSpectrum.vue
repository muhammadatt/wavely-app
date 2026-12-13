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
let mapper = null
let mapperKey = ''

useMeterFrame((dtMs) => draw(dtMs / 1000))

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
}
</script>

<template>
  <canvas ref="canvasEl" class="absolute inset-0 w-full h-full" aria-hidden="true"></canvas>
</template>
