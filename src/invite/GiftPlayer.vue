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
 * takes are fetched on the first Play rather than at mount. Whatever the size,
 * starting one player stops any other on the page.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useABPlayback, formatClock } from '../marketing/abPlayback.js'

const props = defineProps({
  /** { id, title, text, audio: { on, off, levelDb } } */
  sample: { type: Object, required: true },
  effectName: { type: String, required: true },
  compact: { type: Boolean, default: false },
  /** The processed side's button; defaults to "With <effect>". */
  onLabel: { type: String, default: '' },
})

const COLS = 96
const bars = ref([])
const sampleRef = computed(() => props.sample)
const ab = useABPlayback(sampleRef, redraw)

function redraw() {
  const p = ab.peaks(COLS)
  if (!p) return
  // Peaks come as lo / hi pairs per column. Both takes share ONE scale, so the
  // quieter pauses of a cleaned take show as quieter.
  const span = arr => Array.from({ length: COLS }, (_, x) => arr[2 * x + 1] - arr[2 * x])
  const off = span(p.off), on = span(p.on)
  const max = Math.max(...off, ...on)
  const src = ab.on.value ? on : off
  bars.value = src.map(v => Math.max(0.04, max > 0 ? v / max : 0))
}

const pct = computed(() => (ab.duration.value > 0 ? (ab.position.value / ab.duration.value) * 100 : 0))
// Before the first Play a compact player has no peaks to draw: name the clip
// and its length there instead of an empty line.
const idleLine = computed(() => {
  const s = props.sample.audio?.seconds
  return Number.isFinite(s) ? `${props.sample.title} · ${formatClock(s)}` : props.sample.title
})
const clock = computed(() => `${formatClock(ab.position.value)} / ${formatClock(ab.duration.value)}`)

function pick(on) {
  ab.on.value = on
  redraw()
}

function seek(e) {
  if (!ab.duration.value) return
  const r = e.currentTarget.getBoundingClientRect()
  ab.seekTo(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * ab.duration.value)
}

watch(() => ab.on.value, redraw)
const me = { stop: () => ab.stop() }
watch(() => ab.playing.value, (on) => {
  if (on) {
    if (shared.playing && shared.playing !== me) shared.playing.stop()
    shared.playing = me
  } else if (shared.playing === me) {
    shared.playing = null
  }
})
onUnmounted(() => { if (shared.playing === me) shared.playing = null })
onMounted(() => { if (!props.compact) ab.ensureLoaded?.().then(redraw).catch(() => {}) })
</script>

<template>
  <div class="gp" :class="{ 'gp--compact': compact }">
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
    <button type="button" class="gp-wave" :aria-label="`Seek in ${sample.title}`" @click="seek">
      <span v-for="(h, i) in bars" :key="i" class="gp-bar" :class="{ 'gp-bar--past': (i + 0.5) / COLS * 100 <= pct, 'gp-bar--off': !ab.on.value }" :style="{ height: `${h * 100}%` }"></span>
      <span v-if="!bars.length" class="gp-loading">{{ ab.failed.value ? 'The sample could not be loaded.' : compact && !ab.loading.value ? idleLine : 'Loading the sample…' }}</span>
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
.gp--compact .gp-wave { height: 32px; flex: 1 1 auto; min-width: 60px; }
.gp--compact .gp-loading { display: block; line-height: 32px; text-align: left; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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
.gp-bar { flex: 1 1 0; min-width: 1px; border-radius: 2px; background: rgba(42,143,153,.35); }
.gp-bar--past { background: var(--iv-audio); }
.gp-bar--off { background: rgba(20,23,27,.16); }
.gp-bar--off.gp-bar--past { background: rgba(20,23,27,.5); }
.gp-loading { position: absolute; inset: 0; display: flex; align-items: center; font-size: 13px; color: var(--iv-muted); }
.gp-caption { margin: 0; font-size: 13px; color: var(--iv-muted); }
</style>
