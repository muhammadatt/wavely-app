<script setup>
/**
 * Spectral Denoise's noise view on the FIND THE NOISE screen: the whole file as
 * a waveform, with a time ruler, and what the plugin learned or tracks marked
 * on it. It was a 56 px strip of bars while it sat on the main faceplate; on
 * its own screen it is a full waveform that fills the space it is given.
 *
 * Two scales (a LIN / dB switch in its corner, kept per browser):
 *   LIN  the editor's look: signed min / max per pixel, full scale at the edges.
 *        Noise in the pauses is nearly flat here, as it is in the editor.
 *   dB   each pixel's peak mirrored on a RANGE_DB log scale from the file's
 *        loudest pixel down, so the pauses — where the noise lives — show.
 * Drawn as one smooth filled shape, not a bar per pixel.
 * Marks, the same in either scale:
 *   auto       the quietest frames as amber spans (a 1 px line when too
 *              narrow to see at this zoom);
 *   selection  the learned span (filled) and the current selection (dashed,
 *              when it is not what was learned);
 *   adaptive   the tracked noise as a band round the centre line wherever the
 *              file has played (it swells where the noise rises), and the playhead.
 * Draws only: the data is useDenoiser's `noiseStrip` (its `wave` is fine
 * min / max columns; `quiet` and `track` are coarser and placed by time).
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

/** The dB scale's span, from the file's loudest pixel down to the centre line. */
const RANGE_DB = 66
/** The time ruler under the waveform, px. */
const RULER_H = 18
/** Side margins, px, so the first and last pixels are not under the well's edge. */
const PAD_X = 6
const WAVE_COLOR = '#69717c'
/** The waveform's edges are eased over ±this many px (a moving average). */
const SMOOTH_PX = 2
/** The ruler's 9 px monospace advance, px: enough to keep the last label inside. */
const CHAR_W = 5.5
const SCALE_KEY = 'wavely:denoiser-strip-scale'

const adaptive = computed(() => props.kind === 'adaptive')

function readScale() {
  try { return localStorage.getItem(SCALE_KEY) === 'db' ? 'db' : 'lin' } catch { return 'lin' }
}
const scale = ref(readScale())
function setScale(v) {
  scale.value = v
  try { localStorage.setItem(SCALE_KEY, v) } catch { /* private mode: not kept */ }
}

const wrap = ref(null)
const canvas = ref(null)
const width = ref(0)
const height = ref(0)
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
 * The waveform draws each pixel's PEAK; the noise levels are RMS (dBFS). Drawn
 * at its RMS the band would sit ~12 dB under the pauses' own peaks, so it is
 * drawn at the PEAK the noise reaches over a pixel: Gaussian noise's expected
 * maximum over n samples is ≈ σ·√(2 ln n). A pause's waveform then meets the
 * band's edge.
 */
function noisePeakDb(rmsDb, samplesPerPx) {
  const n = Math.max(2, samplesPerPx)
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
    if (props.learning) return 'QUIETEST STEADY NOISE · LEARNING…'
    if (s?.quiet && s.quietFallback) return 'NO STEADY NOISE · QUIETEST PARTS USED'
    return s?.quiet ? 'QUIETEST STEADY NOISE · USED' : 'QUIETEST STEADY NOISE · NOT LEARNED YET'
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
  const left = PAD_X + (props.playhead / s.duration) * (width.value - 2 * PAD_X)
  return { text: `${clock(props.playhead)} · noise ${Math.round(db)} dBFS`, left: Math.max(4, Math.min(left + 5, width.value - 140)) }
})

function clock(t) {
  const m = Math.floor(t / 60)
  return `${m}:${String(Math.floor(t - m * 60)).padStart(2, '0')}`
}

/** Ruler label: m:ss, or seconds with a decimal when the step is under one. */
function rulerLabel(t, stepS) {
  if (stepS < 1) return `${t.toFixed(1)}s`
  const m = Math.floor(t / 60)
  const sec = Math.round(t - m * 60)
  return `${m}:${String(sec).padStart(2, '0')}`
}

const RULER_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]
/** The smallest step that keeps the labels `minPx` apart. */
function rulerStep(duration, pxWidth, minPx = 64) {
  const pxPerS = pxWidth / duration
  return RULER_STEPS.find(s => s * pxPerS >= minPx) ?? RULER_STEPS[RULER_STEPS.length - 1]
}

function draw() {
  raf = 0
  const el = canvas.value
  const box = wrap.value
  if (!el || !box) return
  const dpr = window.devicePixelRatio || 1
  const W = box.clientWidth
  const H = box.clientHeight
  width.value = W
  height.value = H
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
  const wave = s?.wave
  if (!s || !wave?.length || !(s.duration > 0)) return

  const NW = wave.length / 2
  const x0 = PAD_X
  const ww = Math.max(1, W - 2 * PAD_X)
  const waveH = H - RULER_H
  const mid = waveH / 2
  const half = mid - 6
  const xOfT = t => x0 + ww * Math.min(1, Math.max(0, t / s.duration))
  const db = scale.value === 'db'
  const samplesPerPx = (s.duration * (s.sampleRate || 44100)) / ww

  // Each pixel's min / max from the wave columns it covers.
  const px = Math.ceil(ww)
  const lo = new Float32Array(px)
  const hi = new Float32Array(px)
  let maxDb = -Infinity
  for (let p = 0; p < px; p++) {
    const c0 = Math.floor((p / ww) * NW)
    const c1 = Math.max(c0 + 1, Math.min(NW, Math.ceil(((p + 1) / ww) * NW)))
    let a = 0
    let b = 0
    for (let c = c0; c < c1; c++) {
      if (wave[c * 2] < a) a = wave[c * 2]
      if (wave[c * 2 + 1] > b) b = wave[c * 2 + 1]
    }
    lo[p] = a
    hi[p] = b
    const m = Math.max(-a, b)
    if (m > 0) maxDb = Math.max(maxDb, toDb(m))
  }
  const topDb = Number.isFinite(maxDb) ? Math.ceil(maxDb) : 0
  /** Half-height on the dB scale of a level, px. */
  const rOfDb = d => half * Math.min(1, Math.max(0, (d - (topDb - RANGE_DB)) / RANGE_DB))
  /** Half-height of a symmetric level in dBFS, on whichever scale is showing. */
  const hOfDb = d => (db ? rOfDb(d) : half * Math.min(1, 10 ** (d / 20)))

  // Grid: the centre line and reference levels. The outer lines go unlabelled
  // (the label and the scale switch sit there); the inner ones carry dBFS.
  g.lineWidth = 1
  g.font = '500 9px "JetBrains Mono", monospace'
  g.textBaseline = 'middle'
  const grid = db
    ? [{ h: half, text: null }, ...[topDb - 24, topDb - 48].map(d => ({ h: rOfDb(d), text: `${d}`.replace('-', '−') }))]
    : [{ h: half, text: null }, { h: half / 2, text: '−6' }]
  for (const { h, text } of grid) {
    g.strokeStyle = 'rgba(255, 255, 255, .05)'
    g.beginPath()
    g.moveTo(x0, Math.round(mid - h) + 0.5); g.lineTo(x0 + ww, Math.round(mid - h) + 0.5)
    g.moveTo(x0, Math.round(mid + h) + 0.5); g.lineTo(x0 + ww, Math.round(mid + h) + 0.5)
    g.stroke()
    if (!text) continue
    g.fillStyle = 'rgba(255, 255, 255, .28)'
    g.textAlign = 'right'
    g.fillText(text, W - 4, mid - h + 7)
  }
  g.strokeStyle = 'rgba(255, 255, 255, .12)'
  g.beginPath(); g.moveTo(x0, Math.round(mid) + 0.5); g.lineTo(x0 + ww, Math.round(mid) + 0.5); g.stroke()

  // The waveform as ONE smooth filled shape (owner, December 2026: a rect per
  // pixel, and a tint per lit column, drew as rows of vertical lines). Its
  // edges are each pixel's peak, eased over ±SMOOTH_PX so the outline reads
  // as an envelope rather than a comb.
  const upper = new Float32Array(px)
  const lower = new Float32Array(px)
  for (let p = 0; p < px; p++) {
    if (db) {
      const r = Math.max(0.75, rOfDb(toDb(Math.max(-lo[p], hi[p]))))
      upper[p] = r; lower[p] = r
    } else {
      upper[p] = Math.max(0.5, hi[p] * half)
      lower[p] = Math.max(0.5, -lo[p] * half)
    }
  }
  const smooth = arr => {
    const out = new Float32Array(px)
    for (let p = 0; p < px; p++) {
      let acc = 0, n = 0
      for (let q = Math.max(0, p - SMOOTH_PX); q <= Math.min(px - 1, p + SMOOTH_PX); q++) { acc += arr[q]; n++ }
      out[p] = acc / n
    }
    return out
  }
  const up = smooth(upper)
  const dn = smooth(lower)
  const wavePath = () => {
    g.beginPath()
    g.moveTo(x0, mid - up[0])
    for (let p = 1; p < px; p++) g.lineTo(x0 + p, mid - up[p])
    for (let p = px - 1; p >= 0; p--) g.lineTo(x0 + p, mid + dn[p])
    g.closePath()
  }
  wavePath()
  g.fillStyle = WAVE_COLOR
  g.fill()

  // AUTO: the quietest frames it used, as SPANS — runs of lit columns joined
  // into one band each, the waveform inside it amber. A span too narrow to
  // see at this zoom (a pause in a long file) is drawn as a 1 px amber line.
  const quiet = props.kind === 'auto' ? s.quiet : null
  if (quiet?.length) {
    const NQ = quiet.length
    const step = ww / NQ
    const spans = []
    let run = null
    for (let i = 0; i < NQ; i++) {
      if (quiet[i] > 0) {
        if (run && i === run.b + 1) run.b = i
        else { run = { a: i, b: i }; spans.push(run) }
      }
    }
    // Spans closer than 2 px read as one.
    const merged = []
    for (const r of spans) {
      const last = merged[merged.length - 1]
      if (last && (r.a - last.b - 1) * step < 2) last.b = r.b
      else merged.push({ ...r })
    }
    for (const r of merged) {
      const xa = x0 + step * r.a
      const xb = x0 + step * (r.b + 1)
      if (xb - xa < 2) {
        const x = Math.round((xa + xb) / 2) + 0.5
        g.strokeStyle = withAlpha(props.accent, 0.75)
        g.lineWidth = 1
        g.beginPath(); g.moveTo(x, 0); g.lineTo(x, waveH); g.stroke()
        continue
      }
      g.fillStyle = withAlpha(props.accent, 0.14)
      g.fillRect(xa, 0, xb - xa, waveH)
      g.save()
      g.beginPath(); g.rect(xa, 0, xb - xa, waveH); g.clip()
      wavePath()
      g.fillStyle = props.accent
      g.fill()
      g.restore()
    }
  }

  // ADAPTIVE's tracked noise, as a band. AUTO and SELECTION draw none (owner,
  // December 2026): a learned level is one flat line across the whole file,
  // and where it was learned — the lit columns, the filled span — says more.
  if (adaptive.value && s.track) {
    const track = s.track
    const NT = track.length
    const step = ww / NT
    const runs = []
    let run = null
    for (let i = 0; i < NT; i++) {
      const d = track[i]
      if (Number.isFinite(d)) {
        if (!run) { run = []; runs.push(run) }
        run.push([x0 + step * (i + 0.5), Math.max(0.75, hOfDb(noisePeakDb(d, samplesPerPx)))])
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

  if (props.kind === 'selection') {
    g.lineWidth = 1.2
    const outline = (a, b, filled) => {
      const xa = xOfT(a)
      const xb = Math.max(xa + 2, xOfT(b))
      g.beginPath(); g.rect(xa, 2, xb - xa, waveH - 4)
      if (filled) {
        g.fillStyle = withAlpha(props.accent, 0.22)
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

  // The time ruler.
  g.fillStyle = 'rgba(0, 0, 0, .35)'
  g.fillRect(0, waveH, W, RULER_H)
  g.strokeStyle = 'rgba(255, 255, 255, .08)'
  g.beginPath(); g.moveTo(0, waveH + 0.5); g.lineTo(W, waveH + 0.5); g.stroke()
  const stepS = rulerStep(s.duration, ww)
  g.textAlign = 'left'
  g.textBaseline = 'middle'
  for (let t = 0; t <= s.duration + 1e-9; t += stepS) {
    const x = Math.round(xOfT(t)) + 0.5
    g.strokeStyle = 'rgba(255, 255, 255, .22)'
    g.beginPath(); g.moveTo(x, waveH); g.lineTo(x, waveH + 5); g.stroke()
    const text = rulerLabel(t, stepS)
    if (x + 3 + text.length * CHAR_W < W - 2) {
      g.fillStyle = 'rgba(255, 255, 255, .42)'
      g.fillText(text, x + 3, waveH + RULER_H / 2 + 1)
    }
  }

  if (adaptive.value) {
    const pxh = Math.round(xOfT(props.playhead)) + 0.5
    g.strokeStyle = '#eaf6f8'
    g.lineWidth = 1
    g.beginPath(); g.moveTo(pxh, 0); g.lineTo(pxh, waveH); g.stroke()
  }
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(draw)
}

watch(() => [props.strip, props.kind, props.accent, scale.value], schedule)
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
  <div ref="wrap" class="ns-wrap">
    <canvas ref="canvas" class="ns-canvas" />
    <span v-if="adaptive" class="ns-label">
      <span class="ns-key"><i class="ns-fill" />NOISE AS IT PLAYS</span>
    </span>
    <span v-else-if="label" class="ns-label">{{ label }}</span>
    <div class="ns-scale" role="radiogroup" aria-label="Waveform scale">
      <button
        type="button" role="radio" class="ns-scale-btn" :class="{ 'is-on': scale === 'lin' }"
        :aria-checked="String(scale === 'lin')"
        title="Linear: the waveform as the editor draws it"
        @click="setScale('lin')"
      >LIN</button>
      <button
        type="button" role="radio" class="ns-scale-btn" :class="{ 'is-on': scale === 'db' }"
        :aria-checked="String(scale === 'db')"
        title="dB: a log scale, so the quiet pauses where the noise lives show"
        @click="setScale('db')"
      >dB</button>
    </div>
    <span
      v-if="playheadTag" class="ns-tag"
      :style="{ left: `${playheadTag.left}px`, bottom: `${RULER_H + 4}px` }"
    >{{ playheadTag.text }}</span>
  </div>
</template>

<style scoped>
.ns-wrap {
  position: relative;
  height: 100%;
  min-height: 140px;
  border-radius: 6px;
  overflow: hidden;
  background: #0b0e13;
  box-shadow: inset 0 2px 10px rgba(0, 0, 0, .85), 0 0 0 1px #1c222c, 0 1px 0 rgba(255, 255, 255, .05);
}
.ns-canvas { position: absolute; left: 0; top: 0; display: block; }
.ns-label {
  position: absolute;
  left: 6px;
  top: 6px;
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
.ns-scale {
  position: absolute;
  right: 6px;
  top: 6px;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 5px;
  background: rgba(11, 14, 19, .85);
  box-shadow: 0 0 0 1px #1c222c;
}
.ns-scale-btn {
  padding: 3px 6px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  font: 600 8.5px/1 var(--m-font-mono, 'JetBrains Mono', monospace);
  letter-spacing: .08em;
  color: #7d858e;
  cursor: pointer;
}
.ns-scale-btn:hover { color: #c3cad0; }
.ns-scale-btn.is-on {
  background: color-mix(in srgb, var(--m-accent, #e8a33d) 22%, transparent);
  color: color-mix(in srgb, var(--m-accent, #e8a33d) 70%, #ffffff);
}
.ns-scale-btn:focus-visible { outline: 1px solid var(--m-accent, #e8a33d); outline-offset: 1px; }
.ns-tag {
  position: absolute;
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
