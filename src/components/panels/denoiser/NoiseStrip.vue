<script setup>
/**
 * Spectral Denoise's noise strip: the whole file as bars, and where the noise
 * the plugin works from was heard —
 *   auto       the quietest frames, lit in the accent;
 *   selection  the learned span (filled) and the current selection (dashed,
 *              when it is not what was learned);
 *   adaptive   the bars as level in dBFS, with the tracked noise level drawn
 *              over them wherever the file has played, and the playhead.
 * Draws only: the data is useDenoiser's `noiseStrip`.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  strip: { type: Object, default: null },
  kind: { type: String, default: 'auto' }, // 'auto' | 'selection' | 'adaptive'
  accent: { type: String, default: '#e8a33d' },
})

/**
 * One height for every mode, so switching tiles never moves the knobs below.
 * ADAPTIVE needs this much for its dB scale; the design drew the others at 34.
 */
const STRIP_H = 56
/** The adaptive view's dB range: top, bottom. */
const TOP_DB = -12
const BOTTOM_DB = -66

const adaptive = computed(() => props.kind === 'adaptive')
const height = computed(() => STRIP_H)

const wrap = ref(null)
const canvas = ref(null)
const width = ref(0)
let ro = null
let raf = 0

function withAlpha(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) return hex
  const n = parseInt(m[1], 16)
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
}

const toDb = v => 20 * Math.log10(Math.max(v, 1e-9))
const yOfDb = (db, H) => 3 + ((TOP_DB - Math.min(TOP_DB, Math.max(BOTTOM_DB, db))) / (TOP_DB - BOTTOM_DB)) * (H - 5)

/** The selection matches the learned span (to the ms): nothing new to learn. */
const selectionIsLearned = computed(() => {
  const s = props.strip
  if (!s?.selection || !s.learnedSpan) return false
  return Math.abs(s.selection.start - s.learnedSpan.start) < 1e-3
    && Math.abs(s.selection.end - s.learnedSpan.end) < 1e-3
})

const label = computed(() => {
  const s = props.strip
  if (props.kind === 'auto') return s?.quiet ? 'QUIETEST 10% · USED AS THE NOISE' : 'QUIETEST 10% · NOT LEARNED YET'
  if (props.kind === 'selection') {
    if (s?.selection && !selectionIsLearned.value) return 'SELECTED · NOT LEARNED YET'
    if (s?.learnedSpan) return 'NOISE LEARNED HERE'
    return 'NOTHING SELECTED'
  }
  return ''
})

/** ADAPTIVE: the tracked noise at the playhead, for the tag beside it. */
const playheadTag = computed(() => {
  const s = props.strip
  if (!adaptive.value || !s?.track) return null
  const n = s.track.length
  const c = Math.floor((s.playhead / s.duration) * n)
  const db = c >= 0 && c < n ? s.track[c] : NaN
  if (!Number.isFinite(db)) return null
  const left = (s.playhead / s.duration) * width.value
  return { text: `${clock(s.playhead)} · noise ${Math.round(db)} dBFS`, left: Math.min(left + 5, width.value - 130) }
})

function clock(t) {
  const m = Math.floor(t / 60)
  return `${m}:${String(Math.floor(t - m * 60)).padStart(2, '0')}`
}

function draw() {
  raf = 0
  const el = canvas.value
  const box = wrap.value
  if (!el || !box) return
  const dpr = window.devicePixelRatio || 1
  const W = box.clientWidth
  const H = height.value
  width.value = W
  if (el.width !== Math.round(W * dpr) || el.height !== Math.round(H * dpr)) {
    el.width = Math.round(W * dpr)
    el.height = Math.round(H * dpr)
    el.style.width = `${W}px`
    el.style.height = `${H}px`
  }
  const g = el.getContext('2d')
  g.setTransform(dpr, 0, 0, dpr, 0, 0)
  g.clearRect(0, 0, W, H)
  const s = props.strip
  if (!s || !s.peaks?.length) return

  const N = s.peaks.length
  const x0 = 4
  const step = (W - 8) / N
  const bw = Math.max(1.5, step - 1.2)
  const xOfT = t => x0 + (W - 8) * Math.min(1, Math.max(0, t / s.duration))
  let max = 0
  for (const v of s.peaks) if (v > max) max = v

  g.lineWidth = bw
  if (adaptive.value) {
    // Grid at −30 / −50 dBFS.
    g.strokeStyle = 'rgba(255,255,255,.07)'
    g.lineWidth = 1
    for (const db of [-30, -50]) {
      const y = Math.round(yOfDb(db, H)) + 0.5
      g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke()
    }
    g.lineWidth = bw
    g.strokeStyle = '#4f555e'
    g.beginPath()
    for (let i = 0; i < N; i++) {
      const x = x0 + step * (i + 0.5)
      g.moveTo(x, H); g.lineTo(x, yOfDb(toDb(s.peaks[i]), H))
    }
    g.stroke()

    // The tracked noise level, in runs wherever it has played.
    const tr = s.track
    if (tr) {
      const runs = []
      let run = null
      for (let i = 0; i < tr.length; i++) {
        if (Number.isFinite(tr[i])) {
          if (!run) { run = []; runs.push(run) }
          run.push([x0 + step * (i + 0.5), yOfDb(tr[i], H)])
        } else run = null
      }
      for (const r of runs) {
        const xa = r[0][0] - step / 2
        const xb = r[r.length - 1][0] + step / 2
        g.beginPath()
        g.moveTo(xa, r[0][1])
        for (const [x, y] of r) g.lineTo(x, y)
        g.lineTo(xb, r[r.length - 1][1])
        g.lineTo(xb, H); g.lineTo(xa, H); g.closePath()
        g.fillStyle = withAlpha(props.accent, 0.22)
        g.fill()
        g.beginPath()
        g.moveTo(xa, r[0][1])
        for (const [x, y] of r) g.lineTo(x, y)
        g.lineTo(xb, r[r.length - 1][1])
        g.strokeStyle = props.accent
        g.lineWidth = 2
        g.lineJoin = 'round'
        g.stroke()
      }
    }
    // Playhead
    const px = Math.round(xOfT(s.playhead)) + 0.5
    g.strokeStyle = '#eaf6f8'
    g.lineWidth = 1
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke()
    return
  }

  // Mirrored bars, scaled to the file's loudest column.
  const mid = H / 2
  const scale = max > 0 ? (H - 8) / 2 / max : 0
  const bar = (i) => {
    const x = x0 + step * (i + 0.5)
    const h = Math.max(1, s.peaks[i] * scale)
    g.moveTo(x, mid - h); g.lineTo(x, mid + h)
  }
  const quiet = props.kind === 'auto' ? s.quiet : null
  g.strokeStyle = '#4f555e'
  g.beginPath()
  for (let i = 0; i < N; i++) if (!quiet || !(quiet[i] > 0)) bar(i)
  g.stroke()
  if (quiet) {
    // A column the quietest frames cover even a little is lit; mostly covered, fully.
    for (let i = 0; i < N; i++) {
      if (!(quiet[i] > 0)) continue
      g.strokeStyle = withAlpha(props.accent, 0.45 + 0.55 * Math.min(1, quiet[i] * 2))
      g.beginPath(); bar(i); g.stroke()
    }
  }

  if (props.kind === 'selection') {
    g.lineWidth = 1.2
    const box = (a, b, filled) => {
      const xa = xOfT(a)
      const xb = Math.max(xa + 2, xOfT(b))
      g.beginPath(); g.rect(xa, 2, xb - xa, H - 4)
      if (filled) {
        g.fillStyle = withAlpha(props.accent, 0.28)
        g.fill()
        g.setLineDash([])
      } else g.setLineDash([3, 2])
      g.strokeStyle = props.accent
      g.stroke()
      g.setLineDash([])
    }
    if (s.learnedSpan) box(s.learnedSpan.start, s.learnedSpan.end, true)
    if (s.selection && !selectionIsLearned.value) box(s.selection.start, s.selection.end, false)
  }
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(draw)
}

watch(() => [props.strip, props.kind, props.accent], schedule)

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
  <div ref="wrap" class="ns-wrap" :style="{ height: `${height}px` }">
    <canvas ref="canvas" class="ns-canvas" />
    <span v-if="adaptive" class="ns-label">
      <span class="ns-key"><i class="ns-line" />NOISE LEVEL</span>
      <span class="ns-key"><i class="ns-fill" />TREATED AS NOISE</span>
    </span>
    <span v-else-if="label" class="ns-label">{{ label }}</span>
    <template v-if="adaptive">
      <span class="ns-axis" :style="{ top: `${yOfDb(-30, height) - 9}px` }">-30</span>
      <span class="ns-axis" :style="{ top: `${yOfDb(-50, height) - 9}px` }">-50</span>
    </template>
    <span v-if="playheadTag" class="ns-tag" :style="{ left: `${playheadTag.left}px` }">{{ playheadTag.text }}</span>
  </div>
</template>

<style scoped>
.ns-wrap {
  position: relative;
  border-radius: 6px;
  overflow: hidden;
  background: #0b0e13;
  box-shadow: inset 0 2px 10px rgba(0, 0, 0, .85), 0 0 0 1px #1c222c, 0 1px 0 rgba(255, 255, 255, .05);
}
.ns-canvas { position: absolute; left: 0; top: 0; display: block; }
.ns-label {
  position: absolute;
  left: 4px;
  top: 4px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px;
  border-radius: 4px;
  background: rgba(11, 14, 19, .85);
  font: 600 8.5px/1 var(--m-font-mono, 'JetBrains Mono', monospace);
  letter-spacing: .12em;
  color: color-mix(in srgb, var(--m-accent, #e8a33d) 60%, #ffffff);
  white-space: nowrap;
  pointer-events: none;
}
.ns-key { display: flex; align-items: center; gap: 5px; }
.ns-line { display: inline-block; width: 12px; height: 2px; background: var(--m-accent, #e8a33d); }
.ns-fill { display: inline-block; width: 9px; height: 7px; background: var(--m-accent, #e8a33d); opacity: .4; }
.ns-axis {
  position: absolute;
  right: 5px;
  font: 600 8.5px/1 var(--m-font-mono, 'JetBrains Mono', monospace);
  color: #a0a8b0;
  pointer-events: none;
}
.ns-tag {
  position: absolute;
  bottom: 4px;
  padding: 3px 6px;
  border-radius: 4px;
  background: #1a1c20;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, .6);
  white-space: nowrap;
  font: 500 9px/1 var(--m-font-mono, 'JetBrains Mono', monospace);
  color: #eaf6f8;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
</style>
