<script setup>
import { ref, watch } from 'vue'
import { useMeterFrame } from './ballistics.js'
import { createDetectorRing, thresholdNow, DETECTOR_SILENT_DB } from '../../audio/deEsserDetectorView.js'

/**
 * The De-Esser's DETECTOR view (01 DETECT, beside the spectrum on a toggle;
 * owner, December 2026): the level the detector compares, scrolling in time,
 * with the THRESHOLD it is compared against riding over it.
 *
 * WHY NOT THE SPECTRUM. The threshold is a comparison of ONE level — the HF
 * band's peak follower in CLASSIC, the event's peak in SMOOTH — against a
 * line that follows the voice. A per-bin spectrum is not on that scale, so a
 * line drawn on it had to be calibrated and was a guide at best. Here the
 * level and the line are the kernel's own numbers (`det`), on one axis.
 *
 * WHY NOT THE OUTPUT WAVEFORM. It is full band and after the cut, so a loud
 * vowel stood taller than the S the detector actually heard, and an S that
 * was cut looked short. This is the detector's reading, before the cut.
 *
 * Drawn:
 *   envelope      — the detector's level, one point per meter post (~30 Hz)
 *                   joined into a continuous mirrored waveform on a dB axis (DB_FLOOR at the centre line, DB_TOP
 *                   at the edges). In SMOOTH only readings the detector called
 *                   an S are bright: it judges nothing else, so a louder vowel
 *                   is drawn dim and never turns coral
 *   coral         — the envelope beyond the line: what the setting catches
 *   amber line    — the threshold, per column, AS IT WOULD SIT NOW (see
 *                   deEsserDetectorView.js): drag it and the coral follows over
 *                   audio already heard
 *   cyan wash     — where the de-esser actually cut, stronger the deeper
 *   white bar     — the lisp guard held the cut back
 * Newest on the right. Frozen while the transport is stopped.
 */
const props = defineProps({
  /** Returns the detector's last post `{ lvl, thr, sib }`, or null. */
  detFn: { type: Function, required: true },
  /** Returns the scope ring's view (deEsserScope.js), or null — the cut shading. */
  scopeFn: { type: Function, default: null },
  /** The Sensitivity in effect, dB (0 while AUTO). */
  sensitivity: { type: Number, default: 0 },
  /** The threshold is being dragged or has focus: heavier line, with its value. */
  thresholdHot: { type: Boolean, default: false },
  /** The transport is stopped: hold the picture. */
  held: { type: Boolean, default: false },
  /** Seconds across the face. */
  windowSeconds: { type: Number, default: 4 },
  cutColor: { type: String, default: '#3fd0de' },
  overColor: { type: String, default: '#ff6b57' },
  lineColor: { type: String, default: '#e8a33d' },
  /** Changing it (the mode) starts the picture over: the two modes' levels are not comparable. */
  resetKey: { type: [String, Number], default: null },
  /** Room left clear at the top for the well's pills, px. */
  topInset: { type: Number, default: 0 },
})

const emit = defineEmits(['requestPlay'])

/** The axis, dB re the threshold Amount sets: the centre line and the edges. */
const DB_FLOOR = -36
const DB_TOP = 24
const PEAK_HOLD_S = 1.5
const PEAK_FADE_S = 0.6
const WASH_MIN = 0.14
const WASH_MAX = 0.42
const FULL_DB = 9
const BAR_H = 3

const canvasEl = ref(null)
const isIdle = ref(true)
const ring = createDetectorRing()
let clock = 0
let peakOver = null
let peakT = -Infinity

watch(() => [props.detFn, props.resetKey], () => { ring.clear(); peakOver = null })

useMeterFrame((dtMs) => draw(dtMs))

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const unit = db => clamp((db - DB_FLOOR) / (DB_TOP - DB_FLOOR), 0, 1)
const fmt = db => (Math.abs(db) < 0.05 ? '0.0 dB' : `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} dB`)

function draw(dtMs) {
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

  const scope = props.scopeFn?.() ?? null
  if (!props.held) clock += Math.min(100, Math.max(0, dtMs || 0)) / 1000
  if (scope && scope.filled === 0 && ring.view().filled > 0 && !props.held) ring.clear()
  const det = props.detFn?.() ?? null
  if (!props.held && ring.push(det, clock, props.sensitivity, scope)) {
    const v = ring.view()
    const k = (v.head - 1 + v.capacity) % v.capacity
    if (v.sib[k] && Number.isFinite(v.thr[k]) && v.lvl[k] - v.thr[k] > -12) {
      const over = v.lvl[k] - v.thr[k]
      if (peakOver == null || over >= peakOver || clock - peakT > PEAK_HOLD_S) { peakOver = over; peakT = clock }
    }
  }

  const v = ring.view()
  isIdle.value = v.filled === 0
  ctx.fillStyle = '#0b0e13'
  ctx.fillRect(0, 0, w, h)

  const top = props.topInset
  const mid = top + (h - top) / 2
  const half = (h - top) / 2 - 4
  const yUp = db => mid - unit(db) * half
  const yDn = db => mid + unit(db) * half
  const pxPerS = w / props.windowSeconds
  const xAt = tt => w - (clock - tt) * pxPerS
  const colW = Math.max(1, pxPerS / 30)

  // The axis: the centre line and the threshold Amount sets (0 dB), faint.
  ctx.strokeStyle = 'rgba(255,255,255,.07)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(0, Math.round(mid) + 0.5)
  ctx.lineTo(w, Math.round(mid) + 0.5)
  ctx.stroke()
  ctx.setLineDash([2, 4])
  ctx.beginPath()
  for (const y of [yUp(0), yDn(0)]) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(w, Math.round(y) + 0.5) }
  ctx.stroke()
  ctx.setLineDash([])

  // Oldest to newest, only what is on the face.
  const idx = []
  for (let i = v.filled; i >= 1; i--) {
    const k = (v.head - i + v.capacity) % v.capacity
    if (xAt(v.t[k]) >= -colW) idx.push(k)
  }
  const sNow = props.sensitivity
  // Each column's line as it would sit now; a column with nothing heard
  // (NaN) carries the last line across, or the Sensitivity before any.
  const lineOf = new Map()
  let carry = -sNow
  for (const k of idx) {
    if (Number.isFinite(v.thr[k])) carry = thresholdNow(v.thr[k], v.sens[k], sNow)
    lineOf.set(k, carry)
  }
  const thrAt = k => lineOf.get(k)

  // 1. The cut: a full-height wash, with the guard's bar along the bottom.
  //    Each post owns the span halfway to its neighbours, so a cut is one
  //    unbroken region rather than a row of stripes (edges rounded to the same
  //    pixel on both sides, or the overlap doubles the alpha in a seam).
  const cx = i => xAt(v.t[idx[i]]) - colW / 2
  const spanLo = i => (i > 0 ? (cx(i - 1) + cx(i)) / 2 : cx(i) - colW / 2)
  const spanHi = i => (i < idx.length - 1 ? (cx(i) + cx(i + 1)) / 2 : cx(i) + colW / 2)
  for (let i = 0; i < idx.length; i++) {
    const k = idx[i]
    if (!(v.cut[k] > 0)) continue
    const x0 = spanLo(i)
    const x1 = spanHi(i)
    ctx.globalAlpha = WASH_MIN + (WASH_MAX - WASH_MIN) * Math.min(1, v.cut[k] / FULL_DB)
    ctx.fillStyle = props.cutColor
    ctx.fillRect(Math.round(x0), top, Math.round(x1) - Math.round(x0), h - top)
  }
  ctx.globalAlpha = 0.85
  ctx.fillStyle = '#eaf6f8'
  for (let i = 0; i < idx.length; i++) {
    if (!v.guard[idx[i]]) continue
    const x0 = spanLo(i)
    ctx.fillRect(Math.round(x0), h - BAR_H, Math.round(spanHi(i)) - Math.round(x0), BAR_H)
  }
  ctx.globalAlpha = 1

  // 2. The level as ONE continuous mirrored envelope through the posts' centres
  //    (a silent post pinches it to the centre line). Filled dim, then lit
  //    where the detector called an S (always, in CLASSIC).
  if (idx.length) {
    const xs = idx.map(k => xAt(v.t[k]) - colW / 2)
    const us = idx.map(k => unit(v.lvl[k]) * half)
    const n = idx.length
    const envelope = () => {
      ctx.beginPath()
      ctx.moveTo(xs[0], mid)
      for (let i = 0; i < n; i++) ctx.lineTo(xs[i], mid - us[i])
      ctx.lineTo(xs[n - 1], mid)
      for (let i = n - 1; i >= 0; i--) ctx.lineTo(xs[i], mid + us[i])
      ctx.closePath()
    }
    // Each post owns the span halfway to its neighbours.
    const lo = i => (i > 0 ? (xs[i - 1] + xs[i]) / 2 : xs[i] - colW / 2)
    const hi = i => (i < n - 1 ? (xs[i] + xs[i + 1]) / 2 : xs[i] + colW / 2)
    const sPath = () => {
      ctx.beginPath()
      let i = 0
      while (i < n) {
        if (!v.sib[idx[i]]) { i++; continue }
        let j = i
        while (j + 1 < n && v.sib[idx[j + 1]]) j++
        ctx.rect(lo(i), top, hi(j) - lo(i), h - top)
        i = j + 1
      }
    }
    envelope()
    ctx.fillStyle = 'rgba(214,221,228,.18)'
    ctx.fill()
    ctx.save()
    sPath()
    ctx.clip()
    envelope()
    ctx.fillStyle = 'rgba(214,221,228,.62)'
    ctx.fill()
    // 3. Over the line: the envelope beyond the threshold, coral, on S only.
    ctx.beginPath()
    ctx.moveTo(lo(0), top)
    for (let i = 0; i < n; i++) ctx.lineTo(xs[i], yUp(thrAt(idx[i])))
    ctx.lineTo(hi(n - 1), yUp(thrAt(idx[n - 1])))
    ctx.lineTo(hi(n - 1), top)
    ctx.closePath()
    ctx.moveTo(lo(0), h)
    for (let i = 0; i < n; i++) ctx.lineTo(xs[i], yDn(thrAt(idx[i])))
    ctx.lineTo(hi(n - 1), yDn(thrAt(idx[n - 1])))
    ctx.lineTo(hi(n - 1), h)
    ctx.closePath()
    ctx.clip()
    envelope()
    ctx.fillStyle = props.overColor
    ctx.fill()
    ctx.restore()
  }

  // 4. The threshold, per column; flat at the Sensitivity where nothing was heard.
  const hot = props.thresholdHot
  ctx.strokeStyle = props.lineColor
  ctx.lineWidth = hot ? 2 : 1.5
  ctx.globalAlpha = hot ? 1 : 0.95
  for (const yFor of [yUp, yDn]) {
    ctx.beginPath()
    if (idx.length === 0) {
      ctx.moveTo(0, yFor(-sNow))
      ctx.lineTo(w, yFor(-sNow))
    } else {
      const first = idx[0]
      ctx.moveTo(Math.min(xAt(v.t[first]) - colW, 0), yFor(thrAt(first)))
      for (const k of idx) ctx.lineTo(xAt(v.t[k]) - colW / 2, yFor(thrAt(k)))
      ctx.lineTo(w, yFor(thrAt(idx[idx.length - 1])))
    }
    ctx.stroke()
  }
  ctx.globalAlpha = 1

  // Labels over the line's newest point: THRESHOLD on the left, the LAST S on the right.
  const yLine = yUp(idx.length ? thrAt(idx[idx.length - 1]) : -sNow)
  ctx.font = "700 9px 'JetBrains Mono',monospace"
  ctx.textBaseline = 'bottom'
  const ty = Math.max(top + 11, yLine - 3)
  const label = hot ? `THRESHOLD ${fmt(-sNow)}` : 'THRESHOLD'
  ctx.textAlign = 'left'
  ctx.fillStyle = 'rgba(11,14,19,.75)'
  ctx.fillRect(6, ty - 10, ctx.measureText(label).width + 6, 11)
  ctx.fillStyle = props.lineColor
  ctx.fillText(label, 9, ty)
  const age = clock - peakT
  if (peakOver != null && age < PEAK_HOLD_S + PEAK_FADE_S) {
    const text = `LAST S ${fmt(peakOver)}`
    ctx.globalAlpha = age <= PEAK_HOLD_S ? 1 : Math.max(0, 1 - (age - PEAK_HOLD_S) / PEAK_FADE_S)
    ctx.textAlign = 'right'
    ctx.fillStyle = 'rgba(11,14,19,.75)'
    const tw = ctx.measureText(text).width
    ctx.fillRect(w - 12 - tw, ty - 10, tw + 6, 11)
    ctx.fillStyle = peakOver > 0 ? props.overColor : 'rgba(210,216,222,.8)'
    ctx.fillText(text, w - 9, ty)
    ctx.globalAlpha = 1
  }
  ctx.textBaseline = 'alphabetic'
}
</script>

<template>
  <div class="dedv">
    <canvas ref="canvasEl" class="dedv-canvas" role="img" aria-label="The detector's level against the threshold, over time"></canvas>
    <button v-if="isIdle" type="button" class="dedv-play" @click="emit('requestPlay')">
      ▶&nbsp; press play to see the detector
    </button>
  </div>
</template>

<style scoped>
.dedv { position: absolute; inset: 0; }
.dedv-canvas { display: block; width: 100%; height: 100%; }
.dedv-play {
  position: absolute; z-index: 3; left: 50%; top: 58%; transform: translate(-50%, -50%);
  padding: 5px 12px; border-radius: 999px;
  font: 600 9.5px 'JetBrains Mono', monospace; letter-spacing: .06em;
  color: rgba(255, 255, 255, .45); border: 1px solid rgba(255, 255, 255, .14); background: rgba(8, 6, 10, .6);
}
</style>
