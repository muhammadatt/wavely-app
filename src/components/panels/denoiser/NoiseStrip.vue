<script setup>
/**
 * Spectral Denoise's noise strip: the whole file as mirrored bars on a dB
 * scale — the familiar waveform look, but logarithmic, so the pauses (where the
 * noise lives) are visible bars rather than a flat line — and the noise the
 * plugin tracks (ADAPTIVE) as a BAND round the centre line, as tall as the
 * noise is loud: speech pokes out of it, pauses sit inside it.
 *   auto       the quietest frames lit in the accent;
 *   selection  the learned span (filled) and the current selection (dashed,
 *              when it is not what was learned);
 *   adaptive   the tracked noise as a band wherever the file has played (it
 *              swells where the noise rises), and the playhead.
 * The same picture in every mode, so switching tiles only changes what is
 * marked on it. Draws only: the data is useDenoiser's `noiseStrip`.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  strip: { type: Object, default: null },
  /** Seconds; only ADAPTIVE draws it, so only ADAPTIVE redraws when it moves. */
  playhead: { type: Number, default: 0 },
  kind: { type: String, default: 'auto' }, // 'auto' | 'selection' | 'adaptive'
  accent: { type: String, default: '#e8a33d' },
  /** A learn is running: the label says so rather than "not learned yet". */
  learning: { type: Boolean, default: false },
})

/** One height for every mode, so switching tiles never moves the knobs below. */
const STRIP_H = 56
/**
 * The dB span the bars cover, from the file's loudest column down: a column at
 * the top reaches the strip's edge, one RANGE_DB under it sits on the centre
 * line. Relative to the file, so a quiet recording fills the strip too.
 */
const RANGE_DB = 66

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

/**
 * The bars are each column's PEAK; the noise levels are RMS (dBFS). Drawn at its
 * RMS the band would sit ~12 dB under the pauses' own bars, so it is drawn at
 * the PEAK the noise reaches over a column: Gaussian noise's expected maximum
 * over n samples is ≈ σ·√(2 ln n). A pause's bars then meet the band's edge.
 */
function noisePeakDb(rmsDb, strip) {
  const n = Math.max(2, (strip.duration * (strip.sampleRate || 44100)) / strip.peaks.length)
  return rmsDb + 20 * Math.log10(Math.sqrt(2 * Math.log(n)))
}

/** The selection matches the learned span (to the ms): nothing new to learn. */
const selectionIsLearned = computed(() => {
  const s = props.strip
  if (!s?.selection || !s.learnedSpan) return false
  return Math.abs(s.selection.start - s.learnedSpan.start) < 1e-3
    && Math.abs(s.selection.end - s.learnedSpan.end) < 1e-3
})

const label = computed(() => {
  const s = props.strip
  if (props.kind === 'auto') {
    if (props.learning) return 'QUIETEST 10% · LEARNING…'
    return s?.quiet ? 'QUIETEST 10% · USED AS THE NOISE' : 'QUIETEST 10% · NOT LEARNED YET'
  }
  if (props.kind === 'selection') {
    if (props.learning) return 'SELECTED · LEARNING…'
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
  const c = Math.floor((props.playhead / s.duration) * n)
  const db = c >= 0 && c < n ? s.track[c] : NaN
  if (!Number.isFinite(db)) return null
  const left = (props.playhead / s.duration) * width.value
  return { text: `${clock(props.playhead)} · noise ${Math.round(db)} dBFS`, left: Math.min(left + 5, width.value - 130) }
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
  const xOfCol = i => x0 + step * (i + 0.5)
  const mid = H / 2
  const half = mid - 3
  let maxDb = -Infinity
  for (const v of s.peaks) if (v > 0) maxDb = Math.max(maxDb, toDb(v))
  if (!Number.isFinite(maxDb)) return
  const topDb = Math.ceil(maxDb)
  /** Half-height of a bar or band at `db`, px. */
  const rOf = db => half * Math.min(1, Math.max(0, (db - (topDb - RANGE_DB)) / RANGE_DB))

  // The noise band: a span of columns at one level per column (NaN = none).
  const band = (levelAt, from, to) => {
    const runs = []
    let run = null
    for (let i = from; i < to; i++) {
      const db = levelAt(i)
      if (Number.isFinite(db)) {
        if (!run) { run = []; runs.push(run) }
        run.push([xOfCol(i), rOf(noisePeakDb(db, s))])
      } else run = null
    }
    for (const r of runs) {
      const xa = r[0][0] - step / 2
      const xb = r[r.length - 1][0] + step / 2
      const edge = sign => {
        g.moveTo(xa, mid + sign * r[0][1])
        for (const [x, h] of r) g.lineTo(x, mid + sign * h)
        g.lineTo(xb, mid + sign * r[r.length - 1][1])
      }
      g.beginPath()
      edge(-1)
      for (let k = r.length - 1; k >= 0; k--) g.lineTo(r[k][0], mid + r[k][1])
      g.lineTo(xa, mid + r[0][1])
      g.closePath()
      g.fillStyle = withAlpha(props.accent, 0.22)
      g.fill()
      g.beginPath(); edge(-1); edge(1)
      g.strokeStyle = withAlpha(props.accent, 0.9)
      g.lineWidth = 1.25
      g.lineJoin = 'round'
      g.stroke()
    }
  }

  // Bars, mirrored round the centre, on the dB scale.
  const quiet = props.kind === 'auto' ? s.quiet : null
  g.lineWidth = bw
  const bar = i => {
    const h = Math.max(1, rOf(toDb(s.peaks[i])))
    g.moveTo(xOfCol(i), mid - h); g.lineTo(xOfCol(i), mid + h)
  }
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

  // ADAPTIVE's tracked noise, as a band. AUTO and SELECTION draw none (owner,
  // December 2026): a learned level is one flat line across the whole strip,
  // and where it was learned — the lit columns, the filled span — says more.
  if (adaptive.value && s.track) band(i => s.track[i], 0, N)

  if (props.kind === 'selection') {
    g.lineWidth = 1.2
    const outline = (a, b, filled) => {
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
    if (s.learnedSpan) outline(s.learnedSpan.start, s.learnedSpan.end, true)
    if (s.selection && !selectionIsLearned.value) outline(s.selection.start, s.selection.end, false)
  }

  if (adaptive.value) {
    const px = Math.round(xOfT(props.playhead)) + 0.5
    g.strokeStyle = '#eaf6f8'
    g.lineWidth = 1
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke()
  }
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(draw)
}

watch(() => [props.strip, props.kind, props.accent], schedule)
watch(() => props.playhead, () => { if (adaptive.value) schedule() })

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
      <span class="ns-key"><i class="ns-fill" />NOISE AS IT PLAYS</span>
    </span>
    <span v-else-if="label" class="ns-label">{{ label }}</span>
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
.ns-fill {
  display: inline-block;
  width: 10px;
  height: 7px;
  background: color-mix(in srgb, var(--m-accent, #e8a33d) 40%, transparent);
  box-shadow: inset 0 1px 0 var(--m-accent, #e8a33d), inset 0 -1px 0 var(--m-accent, #e8a33d);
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
