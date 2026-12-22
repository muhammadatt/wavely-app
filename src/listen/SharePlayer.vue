<script setup>
/**
 * The shared listen page's player card — design E, "Neutral file viewer"
 * (owner, December 2026; canvas "Crisp.fm share page variations"): a big round
 * play button, a tall waveform of rounded bars you click to seek, the time in
 * mono, and an Original / Processed pill under it. On a phone (≤ 640 px) the
 * waveform goes full width with the times under its ends, then the play button
 * centred and the pill full width (the design's phone board).
 *
 * The engine is the effect pages' lock-step `useABPlayback`. The bars are the
 * take you are hearing — Processed teal, Original white — up to the playhead,
 * and a faint white after it; both takes share one height scale, so a louder
 * processed take reads taller. Until the takes are decoded the bars come from
 * the outline saved with the share (`shares.peaks`, savedPeaks.js), when it has one.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useABPlayback, formatClock } from '../marketing/abPlayback.js'

const props = defineProps({
  /** { id, seconds?, audio: { off, on, levelDb, peaks? } } — `peaks` the saved outline (savedPeaks.js) */
  clip: { type: Object, required: true },
})

const sample = computed(() => props.clip)
const canvas = ref(null)
const {
  on, playing, loading, failed, position, duration,
  ensureLoaded, toggle, seekTo, peaks: peaksAt,
} = useABPlayback(sample, () => draw())

// The length to show before the decode measures it, and whether the saved
// outline is drawing (then "Loading…" is not laid over it).
const total = computed(() => duration.value || props.clip.seconds || 0)
const hasOutline = computed(() => !!props.clip.audio?.peaks)
const played = computed(() => (duration.value ? position.value / duration.value : 0))

function onWaveClick(e) {
  if (!duration.value) return
  const r = e.currentTarget.getBoundingClientRect()
  seekTo(((e.clientX - r.left) / r.width) * duration.value)
}
function onWaveKey(e) {
  if (e.key === 'ArrowLeft') { seekTo(position.value - 2); e.preventDefault() }
  if (e.key === 'ArrowRight') { seekTo(position.value + 2); e.preventDefault() }
}
/** Space plays, B switches — while the player has focus. */
function onKey(e) {
  if (e.target.closest('input, textarea')) return
  if (e.key === ' ') { toggle(); e.preventDefault() }
  else if (e.key === 'b' || e.key === 'B') on.value = !on.value
}

// Bars: 2 px gaps on a ~6 px pitch, rounded ends, at least 4 % tall.
const PITCH = 6
const GAP = 2
const PROCESSED = '#35d3e6'
const ORIGINAL = 'rgba(255, 255, 255, 0.85)'
const REST = 'rgba(255, 255, 255, 0.14)'

function draw() {
  const el = canvas.value
  if (!el) return
  const dpr = window.devicePixelRatio || 1
  const w = el.clientWidth, h = el.clientHeight
  if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
    el.width = Math.round(w * dpr)
    el.height = Math.round(h * dpr)
  }
  const g = el.getContext('2d')
  g.setTransform(dpr, 0, 0, dpr, 0, 0)
  g.clearRect(0, 0, w, h)
  const n = Math.max(8, Math.floor((w + GAP) / PITCH))
  const pk = peaksAt(n)
  if (!pk) return
  const amp = (data, i) => Math.max(Math.abs(data[2 * i]), Math.abs(data[2 * i + 1]))
  let top = 1e-6
  for (let i = 0; i < n; i++) top = Math.max(top, amp(pk.off, i), amp(pk.on, i))
  const data = on.value ? pk.on : pk.off
  const barW = (w - GAP * (n - 1)) / n
  const lit = on.value ? PROCESSED : ORIGINAL
  for (let i = 0; i < n; i++) {
    const bh = Math.max(h * 0.04, (amp(data, i) / top) * h)
    const x = i * (barW + GAP)
    g.fillStyle = (i + 0.5) / n < played.value ? lit : REST
    g.beginPath()
    if (g.roundRect) g.roundRect(x, (h - bh) / 2, barW, bh, Math.min(2, barW / 2))
    else g.rect(x, (h - bh) / 2, barW, bh)
    g.fill()
  }
  // The playhead.
  if (duration.value) {
    g.fillStyle = '#eaf6f8'
    g.fillRect(Math.min(w - 2, Math.round(played.value * w)), 0, 2, h)
  }
}

let ro = null
onMounted(() => {
  ensureLoaded()
  ro = new ResizeObserver(() => draw())
  if (canvas.value) ro.observe(canvas.value)
})
onBeforeUnmount(() => ro?.disconnect())
</script>

<template>
  <section class="sp" aria-label="Audio player" tabindex="-1" @keydown="onKey">
    <div class="sp-main">
      <button type="button" class="sp-play" :aria-label="playing ? 'Pause' : 'Play'" :disabled="failed" @click="toggle">
        <svg v-if="playing" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M9 5v14M15 5v14" /></svg>
        <svg v-else viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5z" /></svg>
      </button>
      <div
        class="sp-wave" role="slider" tabindex="0" aria-label="Playback position"
        :aria-valuemin="0" :aria-valuemax="Math.round(duration)" :aria-valuenow="Math.round(position)"
        :aria-valuetext="formatClock(position)"
        @click="onWaveClick" @keydown="onWaveKey"
      >
        <canvas ref="canvas" class="sp-canvas"></canvas>
        <span v-if="loading && !hasOutline" class="sp-status">Loading…</span>
        <span v-else-if="failed" class="sp-status">The audio couldn’t be loaded.</span>
      </div>
      <span class="sp-time">{{ formatClock(position) }} / {{ formatClock(total) }}</span>
      <span class="sp-ends" aria-hidden="true"><span>{{ formatClock(position) }}</span><span>{{ formatClock(total) }}</span></span>
    </div>

    <div class="sp-pill" role="group" aria-label="Choose version">
      <button type="button" class="sp-seg" :class="{ 'is-on': !on }" :aria-pressed="String(!on)" @click="on = false">Original</button>
      <button type="button" class="sp-seg sp-seg--proc" :class="{ 'is-on': on }" :aria-pressed="String(on)" @click="on = true">Processed</button>
    </div>
  </section>
</template>

<style scoped>
.sp {
  box-sizing: border-box;
  padding: 28px;
  border-radius: 18px;
  background: #171A1F;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  display: flex;
  flex-direction: column;
  gap: 24px;
  outline: none;
}
.sp-main { display: flex; align-items: center; gap: 16px; }
.sp-play {
  flex: none; width: 56px; height: 56px; border-radius: 999px; border: 0; cursor: pointer;
  background: #eaf6f8; color: #0e1216; display: flex; align-items: center; justify-content: center;
}
.sp-play:hover:not(:disabled) { background: #ffffff; }
.sp-play:disabled { opacity: .4; cursor: default; }
.sp-play svg { width: 20px; height: 20px; }
.sp-wave { position: relative; flex: 1; min-width: 0; height: 120px; cursor: pointer; border-radius: 4px; }
.sp-canvas { display: block; width: 100%; height: 100%; }
.sp-status { position: absolute; inset: 0; display: grid; place-items: center; font-size: 13px; color: rgba(255, 255, 255, 0.5); }
.sp-time { flex: none; font: 500 12px 'JetBrains Mono', ui-monospace, monospace; color: rgba(255, 255, 255, 0.65); }
.sp-ends { display: none; }
.sp-pill {
  align-self: center; display: flex; gap: 4px; padding: 4px; border-radius: 999px;
  background: rgba(0, 0, 0, 0.25); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08);
}
.sp-seg {
  border: 0; border-radius: 999px; padding: 10px 24px; cursor: pointer;
  font: 700 12.5px 'Inter', system-ui, sans-serif; letter-spacing: 0.02em;
  background: transparent; color: rgba(255, 255, 255, 0.65);
}
.sp-seg:hover:not(.is-on) { color: #eaf6f8; }
.sp-seg.is-on { background: rgba(255, 255, 255, 0.12); color: #eaf6f8; }
.sp-seg--proc.is-on { background: rgba(53, 211, 230, 0.16); color: #7fe9f6; }

/* The design's phone board: waveform first and full width, its two times under
   its ends, the play button centred under them, the pill full width. */
@media (max-width: 640px) {
  .sp { padding: 20px; gap: 16px; }
  .sp-main { display: grid; grid-template-columns: 1fr; gap: 16px; }
  .sp-wave { order: 1; height: 130px; }
  .sp-ends {
    order: 2; display: flex; justify-content: space-between; margin-top: -8px;
    font: 500 11px 'JetBrains Mono', ui-monospace, monospace; color: rgba(255, 255, 255, 0.65);
  }
  .sp-play { order: 3; justify-self: center; width: 64px; height: 64px; }
  .sp-play svg { width: 22px; height: 22px; }
  .sp-time { display: none; }
  .sp-pill { align-self: stretch; display: grid; grid-template-columns: 1fr 1fr; }
  .sp-seg { height: 44px; padding: 0; font-size: 13px; }
}
</style>
