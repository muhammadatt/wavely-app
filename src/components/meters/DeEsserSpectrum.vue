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
   * Returns the OUTPUT's spectrum tap, latency-aligned with the input's, or
   * null. Given, the display shades the CUT: per frequency, from the input
   * trace down by how far the output sits under it, held so a short "s"
   * stays readable. A broadband Duck honestly shades the whole width.
   */
  outTapFn: { type: Function, default: null },
  cutColor: { type: String, default: '#38d6e8' },
  /**
   * Returns the de-esser's reduction right now, dB (positive; the GR meter's
   * value). The shading only grows while it is cutting: with nothing cut, any
   * gap between the two analysers is their own noise, not a cut.
   */
  activeFn: { type: Function, default: null },
})

const canvasEl = ref(null)
const CELLS = 180
const TILT_DB_PER_OCT = 4.5
/** Cuts under this are not drawn: the two analysers never agree exactly. */
const CUT_MIN_DB = 2
/** A cell's cut holds this long at its peak, then falls at CUT_FALL_DB_S. */
const CUT_HOLD_S = 0.1
const CUT_FALL_DB_S = 60
/** Cells this close to the display floor are noise on both sides: no cut. */
const CUT_GATE_DB = 8
/** Reduction (dB) at which the plugin counts as cutting. */
const ACTIVE_DB = 1
/**
 * How long a cut stays "active" after the reduction lets go: the analysers
 * read a ~93 ms window, so the spectrum shows an S a little after it.
 */
const ACTIVE_HOLD_S = 0.15
let activeAge = Infinity
let mapper = null
let mapperKey = ''
const cutHeld = new Float32Array(CELLS)
const cutAge = new Float32Array(CELLS)

useMeterFrame((dtMs) => draw(dtMs / 1000))

function updateCut(values, outValues, dt) {
  const step = Math.min(0.1, Math.max(0, dt || 0))
  if (!props.activeFn || props.activeFn() >= ACTIVE_DB) activeAge = 0
  else activeAge += step
  const active = activeAge <= ACTIVE_HOLD_S
  for (let d = 0; d < cutHeld.length; d++) {
    let cut = 0
    if (active && outValues && values[d] > props.floorDb + CUT_GATE_DB) {
      cut = values[d] - outValues[d]
      if (cut < CUT_MIN_DB) cut = 0
    }
    if (cut >= cutHeld[d]) {
      cutHeld[d] = cut
      cutAge[d] = 0
    } else {
      cutAge[d] += step
      if (cutAge[d] > CUT_HOLD_S) cutHeld[d] = Math.max(cut, cutHeld[d] - CUT_FALL_DB_S * step)
    }
  }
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
  // mapper.map fills ONE buffer it owns: copy the input's before the output's
  // read overwrites it.
  const values = Float32Array.from(applyTilt(mapper.map(tap.getSpectrumDb(), props.floorDb - 40), mapper.centers, TILT_DB_PER_OCT))
  const outTap = props.outTapFn?.() ?? null
  const outValues = outTap && outTap.binCount === tap.binCount
    ? applyTilt(mapper.map(outTap.getSpectrumDb(), props.floorDb - 40), mapper.centers, TILT_DB_PER_OCT)
    : null
  updateCut(values, outValues, dt)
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

  const hl = props.highlight
  if (hl && hl.hi > hl.lo) {
    const x0 = xFor(Math.max(hl.lo, props.minHz))
    const x1 = xFor(Math.min(hl.hi, props.maxHz))
    ctx.save()
    ctx.beginPath()
    ctx.rect(x0, 0, x1 - x0, h)
    ctx.clip()
    fillPath()
    ctx.globalAlpha = 0.22
    ctx.fillStyle = hl.color
    ctx.fill()
    tracePath()
    ctx.globalAlpha = 1
    ctx.strokeStyle = hl.color
    ctx.lineWidth = 1.5
    ctx.stroke()
    ctx.restore()
  }

  // The cut: a band hanging from the input trace, as deep as the output
  // sits under it. Drawn run by run so cells with no cut leave no sliver.
  ctx.fillStyle = props.cutColor
  ctx.strokeStyle = props.cutColor
  ctx.lineWidth = 1
  let d = 0
  while (d < mapper.cells) {
    if (cutHeld[d] <= 0) { d++; continue }
    let e = d
    while (e + 1 < mapper.cells && cutHeld[e + 1] > 0) e++
    const lo = Math.max(0, d - 1)
    const hi = Math.min(mapper.cells - 1, e + 1)
    const edge = (k) => (k < d || k > e ? 0 : cutHeld[k])
    ctx.beginPath()
    for (let k = lo; k <= hi; k++) {
      const x = xFor(mapper.centers[k])
      if (k === lo) ctx.moveTo(x, yFor(values[k]))
      else ctx.lineTo(x, yFor(values[k]))
    }
    for (let k = hi; k >= lo; k--) ctx.lineTo(xFor(mapper.centers[k]), yFor(values[k] - edge(k)))
    ctx.closePath()
    ctx.globalAlpha = 0.35
    ctx.fill()
    ctx.beginPath()
    for (let k = lo; k <= hi; k++) {
      const x = xFor(mapper.centers[k])
      const y = yFor(values[k] - edge(k))
      if (k === lo) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.globalAlpha = 0.6
    ctx.stroke()
    ctx.globalAlpha = 1
    d = e + 1
  }
}
</script>

<template>
  <canvas ref="canvasEl" class="absolute inset-0 w-full h-full" aria-hidden="true"></canvas>
</template>
