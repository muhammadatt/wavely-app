<script>
/** The player playing now, page-wide: starting another stops it. */
const shared = { playing: null }
</script>

<script setup>
/**
 * The invite page's before / after, on the light theme: the effect page's own
 * rendered sample (the same MP3 pair as its Hear it player), one waveform, a
 * play button and an Original / With <effect> switch.
 *
 * The audio is the effect pages' engine (`useABPlayback`, src/marketing/
 * abPlayback.js): both takes decoded up front, started together, the switch a
 * 25 ms crossfade, the realtime AudioContext made on the first Play.
 *
 * `compact` (the plan's steps, several on one page): a slimmer row, and the
 * takes are fetched on the first Play rather than at mount — the waveform
 * draws before that from the outline saved in the clip's manifest
 * (savedPeaks.js). Whatever the size,
 * starting one player stops any other on the page.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useABPlayback, formatClock } from '../marketing/abPlayback.js'

const props = defineProps({
  /** { id, title, text, audio: { on, off, levelDb } } */
  sample: { type: Object, required: true },
  effectName: { type: String, required: true },
  compact: { type: Boolean, default: false },
  /** With `compact`: the waveform full width on top, Play and the switch under it (the plan's showcase steps). */
  stacked: { type: Boolean, default: false },
  /** The processed side's button; defaults to "With <effect>". */
  onLabel: { type: String, default: '' },
})

const canvas = ref(null)
const loaded = ref(false)
const sampleRef = computed(() => props.sample)
const ab = useABPlayback(sampleRef, redraw)

// A smooth filled shape (the effect pages' player, on the light theme): one
// column per 2 px, eased over its neighbours; the take you hear in front —
// processed in the audio teal, the original in ink — and the other take a
// faint shape behind. Past the playhead the front take is veiled. Both takes
// share ONE scale, fitted to the louder, so the cleaned take's quieter pauses
// show as quieter and a quiet clip still fills the row.
function redraw() {
  const el = canvas.value
  if (!el) return
  const dpr = window.devicePixelRatio || 1
  const w = el.clientWidth, h = el.clientHeight
  if (!w || !h) return
  if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
    el.width = Math.round(w * dpr)
    el.height = Math.round(h * dpr)
  }
  const g = el.getContext('2d')
  g.setTransform(dpr, 0, 0, dpr, 0, 0)
  g.clearRect(0, 0, w, h)
  const cols = Math.max(2, Math.floor(w / 2))
  const pk = ab.peaks(cols)
  loaded.value = !!pk
  if (!pk) return
  let max = 0
  for (const arr of [pk.off, pk.on]) for (let i = 0; i < arr.length; i++) max = Math.max(max, Math.abs(arr[i]))
  const mid = h / 2, scale = (h * 0.48) / (max || 1)
  const ease = (data, k) => {
    const out = new Float32Array(cols)
    for (let x = 0; x < cols; x++) {
      let sum = 0, n = 0
      for (let d = -2; d <= 2; d++) {
        const i = x + d
        if (i < 0 || i >= cols) continue
        const wgt = 3 - Math.abs(d)
        sum += data[2 * i + k] * wgt; n += wgt
      }
      out[x] = sum / n
    }
    return out
  }
  const floor = 0.75 / scale // never thinner than ~1.5 px, so silence still reads as a line
  const shape = (data) => {
    const lo = ease(data, 0), hi = ease(data, 1)
    const step = w / (cols - 1)
    g.beginPath()
    g.moveTo(0, mid - Math.max(hi[0], floor) * scale)
    for (let x = 1; x < cols; x++) g.lineTo(x * step, mid - Math.max(hi[x], floor) * scale)
    for (let x = cols - 1; x >= 0; x--) g.lineTo(x * step, mid - Math.min(lo[x], -floor) * scale)
    g.closePath()
  }
  const px = (ab.duration.value ? ab.position.value / ab.duration.value : 0) * w
  const audio = getComputedStyle(el).getPropertyValue('--iv-audio').trim() || '#2a8f99'
  const front = ab.on.value ? audio : '#14171b'
  shape(ab.on.value ? pk.off : pk.on)
  g.fillStyle = 'rgba(20, 23, 27, 0.06)'
  g.fill()
  const take = ab.on.value ? pk.on : pk.off
  const part = (x0, x1, alpha) => {
    if (x1 <= x0) return
    g.save()
    g.beginPath(); g.rect(x0, 0, x1 - x0, h); g.clip()
    shape(take) // after the clip: building the clip rect starts a new path
    g.globalAlpha = alpha
    g.fillStyle = front
    g.fill()
    g.restore()
  }
  part(0, px, ab.on.value ? 1 : 0.75)
  part(px, w, ab.on.value ? 0.4 : 0.28)
  if (px > 0) {
    g.fillStyle = '#14171b'
    g.fillRect(Math.round(px), 0, 1, h)
  }
}

// The clip's name and length: the waveform's tooltip, and drawn in its place
// when the manifest has no saved outline (savedPeaks.js) and nothing is
// decoded yet.
const idleLine = computed(() => {
  const s = props.sample.audio?.seconds
  return Number.isFinite(s) ? `${props.sample.title} · ${formatClock(s)}` : props.sample.title
})
const clock = computed(() => `${formatClock(ab.position.value)} / ${formatClock(ab.duration.value)}`)

function pick(on) {
  ab.on.value = on
}

function seek(e) {
  if (!ab.duration.value) return
  const r = e.currentTarget.getBoundingClientRect()
  ab.seekTo(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * ab.duration.value)
}

watch(() => [ab.on.value, ab.position.value, ab.duration.value, ab.loading.value], redraw)
const me = { stop: () => ab.stop() }
watch(() => ab.playing.value, (on) => {
  if (on) {
    if (shared.playing && shared.playing !== me) shared.playing.stop()
    shared.playing = me
  } else if (shared.playing === me) {
    shared.playing = null
  }
})
let ro = null
onMounted(() => {
  ro = new ResizeObserver(() => redraw())
  if (canvas.value) ro.observe(canvas.value)
  if (!props.compact) ab.ensureLoaded?.().then(redraw).catch(() => {})
})
onUnmounted(() => {
  ro?.disconnect()
  if (shared.playing === me) shared.playing = null
})
</script>

<template>
  <div class="gp" :class="{ 'gp--compact': compact, 'gp--stacked': compact && stacked }">
    <div class="gp-row">
      <button type="button" class="gp-play" :aria-label="ab.playing.value ? 'Pause' : 'Play the before and after'" :disabled="ab.failed.value" @click="ab.toggle()">
        <svg v-if="ab.playing.value" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" /></svg>
        <svg v-else viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor" /></svg>
      </button>
      <div class="gp-switch" role="group" aria-label="Which version you hear">
        <button type="button" :aria-pressed="String(!ab.on.value)" @click="pick(false)">Original</button>
        <button type="button" :aria-pressed="String(ab.on.value)" @click="pick(true)">{{ onLabel || `With ${effectName}` }}</button>
      </div>
      <span class="gp-clock">{{ clock }}</span>
    </div>
    <button type="button" class="gp-wave" :aria-label="`Seek in ${sample.title}`" :title="idleLine" @click="seek">
      <canvas ref="canvas" class="gp-canvas" aria-hidden="true"></canvas>
      <span v-if="!loaded" class="gp-loading">{{ ab.failed.value ? 'The sample could not be loaded.' : compact && !ab.loading.value ? idleLine : 'Loading the sample…' }}</span>
    </button>
    <p v-if="!compact" class="gp-caption">{{ sample.title }}</p>
  </div>
</template>

<style scoped>
.gp.gp--compact { flex-direction: row; align-items: center; gap: 12px; }
.gp--compact .gp-row { flex: none; flex-wrap: nowrap; gap: 10px; }
.gp--compact .gp-play { width: 36px; height: 36px; }
.gp--compact .gp-switch button { height: 30px; padding: 0 10px; font-size: 12px; white-space: nowrap; }
.gp--compact .gp-clock { display: none; }
.gp--compact .gp-wave { height: 40px; flex: 1 1 auto; min-width: 60px; }
.gp--compact .gp-loading { display: block; line-height: 40px; text-align: left; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gp.gp--stacked { flex-direction: column; align-items: stretch; gap: 12px; }
.gp--stacked .gp-wave { order: -1; height: 60px; flex: none; }
.gp--stacked .gp-play { width: 44px; height: 44px; }
.gp--stacked .gp-switch button { height: 36px; padding: 0 12px; font-size: 13px; }
@media (max-width: 560px) {
  .gp.gp--compact { flex-direction: column; align-items: stretch; gap: 8px; }
  .gp--compact .gp-wave { flex: none; }
}

.gp { display: flex; flex-direction: column; gap: 12px; }
.gp-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.gp-play {
  width: 44px; height: 44px; flex: none; border-radius: 50%; border: 0; cursor: pointer;
  background: var(--iv-ink); color: #fff; display: flex; align-items: center; justify-content: center;
}
.gp-play:hover { background: #2a3038; }
.gp-play:disabled { opacity: .4; cursor: default; }
.gp-play:focus-visible, .gp-switch button:focus-visible, .gp-wave:focus-visible { outline: 2px solid var(--iv-link); outline-offset: 2px; }
.gp-switch { display: inline-flex; padding: 3px; border-radius: 10px; background: var(--iv-chip); }
.gp-switch button {
  height: 36px; padding: 0 12px; border: 0; border-radius: 8px; background: transparent; cursor: pointer;
  font: 600 13px/1 Inter, system-ui, sans-serif; color: var(--iv-soft);
}
.gp-switch button[aria-pressed="true"] { background: #fff; color: var(--iv-ink); box-shadow: 0 1px 2px rgba(20,23,27,.12); }
.gp-clock { margin-left: auto; font: 500 12px var(--iv-mono); font-variant-numeric: tabular-nums; color: var(--iv-muted); }
.gp-wave {
  position: relative; display: flex; align-items: center; gap: 2px; height: 72px; width: 100%;
  padding: 0; border: 0; background: transparent; cursor: pointer;
}
.gp-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.gp-loading { position: absolute; inset: 0; display: flex; align-items: center; font-size: 13px; color: var(--iv-muted); }
.gp-caption { margin: 0; font-size: 13px; color: var(--iv-muted); }
</style>
