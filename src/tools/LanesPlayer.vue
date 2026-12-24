<script setup>
/**
 * The task pages' before / after: design C, "stacked tracks" (owner, November
 * 2026, `Crisp.fm tool landing page template` canvas). Two lanes — ORIGINAL
 * and WITH <effect> — each drawing its own take's waveform, one shared
 * playhead, and the lane you click is the one you hear. Playback carries on
 * across a switch.
 *
 * The audio works as `src/marketing/ABPlayer.vue`'s does, and for the same
 * reasons: both takes are decoded up front (on an OfflineAudioContext, so the
 * waveforms draw before any gesture — and before the decode, from the clip's
 * saved outline), started by two AudioBufferSourceNodes on
 * the SAME `when` and offset, and the switch is a 25 ms equal-power-ish gain
 * ramp — two <audio> elements drift and could not do this. The realtime
 * context is created on the first Play (no AudioContext before a gesture).
 * The takes loop, so a listener can keep switching without restarting.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { createAudioContext, resumeIfStopped, setPlaybackAudioSession } from '../platform/audioSession.js'
import { getIcon } from '../ui/icons.js'
import { decodeSavedPeaks } from '../marketing/savedPeaks.js'

const props = defineProps({
  /** { id, title, text, audio: { on, off } } — an effect page's rendered sample. */
  sample: { type: Object, required: true },
  /** The effect's name, for the processed lane. */
  effectName: { type: String, required: true },
  /** The editor link that opens this clip there (`tryOutUrl`), or null. */
  tryHref: { type: String, default: null },
})

const FADE_S = 0.025
const COLS = 480

const on = ref(true)
const playing = ref(false)
const failed = ref(false)
const position = ref(0)
const duration = ref(0)
const paths = ref({ off: '', on: '' })

// Until the takes are decoded, the lanes draw the outline saved in the clip's
// manifest (src/marketing/savedPeaks.js) at its own resolution; the decode
// then replaces it with the full 480 columns.
function drawSaved() {
  const secs = props.sample.audio?.seconds
  if (Number.isFinite(secs)) duration.value = secs // the clock's length, until the decode measures it
  const saved = props.sample.audio?.peaks
  const p = saved && decodeSavedPeaks(saved, saved.cols)
  if (!p) return
  let max = 1e-6
  for (const v of [...p.off, ...p.on]) max = Math.max(max, Math.abs(v))
  paths.value = { off: wavePath(p.off, max), on: wavePath(p.on, max) }
}

let pair = null
let loading = null
let ctx = null
let nodes = null
let startedAt = 0
let raf = 0

// ── Loading and drawing ─────────────────────────────────────────────────────

function load() {
  if (pair) return Promise.resolve(pair)
  if (loading) return loading
  const decoder = new OfflineAudioContext(1, 1, 44100)
  const one = url => fetch(url).then((r) => {
    if (!r.ok) throw new Error(`${url}: ${r.status}`)
    return r.arrayBuffer()
  }).then(b => decoder.decodeAudioData(b))
  loading = Promise.all([one(props.sample.audio.off), one(props.sample.audio.on)]).then(([off, onBuf]) => {
    pair = { off, on: onBuf }
    duration.value = Math.min(off.duration, onBuf.duration)
    // Both lanes on ONE scale, so a quieter take draws smaller.
    const a = columnPeaks(off), b = columnPeaks(onBuf)
    let max = 1e-6
    for (const v of [...a, ...b]) max = Math.max(max, Math.abs(v))
    paths.value = { off: wavePath(a, max), on: wavePath(b, max) }
    return pair
  }).catch((err) => {
    loading = null
    failed.value = true
    throw err
  })
  return loading
}

/** Min / max of the channels' mean per column, interleaved [lo, hi, …]. */
function columnPeaks(buf) {
  const n = buf.length, ch = buf.numberOfChannels
  const data = Array.from({ length: ch }, (_, c) => buf.getChannelData(c))
  const out = new Float32Array(COLS * 2)
  for (let x = 0; x < COLS; x++) {
    const a = Math.floor((x / COLS) * n), b = Math.max(a + 1, Math.floor(((x + 1) / COLS) * n))
    let lo = 0, hi = 0
    for (let i = a; i < b && i < n; i++) {
      let v = 0
      for (let c = 0; c < ch; c++) v += data[c][i]
      v /= ch
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
    out[2 * x] = lo
    out[2 * x + 1] = hi
  }
  return out
}

/** One filled path over a 1000 × 100 viewBox: the tops left to right, the bottoms back. */
function wavePath(peaks, max) {
  const cols = peaks.length / 2
  const x = i => (i / (cols - 1) * 1000).toFixed(1)
  const y = v => (50 - (v / max) * 48).toFixed(1)
  let d = `M0,${y(peaks[1])}`
  for (let i = 1; i < cols; i++) d += `L${x(i)},${y(peaks[2 * i + 1])}`
  for (let i = cols - 1; i >= 0; i--) d += `L${x(i)},${y(peaks[2 * i])}`
  return `${d}Z`
}

drawSaved()
onMounted(() => { load().catch(err => console.error('Sample failed to load:', err)) })

// ── Transport ───────────────────────────────────────────────────────────────

function targets() {
  return on.value ? [0, 1] : [1, 0]
}

function pick(processed) {
  on.value = processed
  if (!nodes) return
  const t = ctx.currentTime
  const target = targets()
  nodes.gains.forEach((g, k) => {
    g.gain.cancelScheduledValues(t)
    g.gain.setValueAtTime(g.gain.value, t)
    g.gain.linearRampToValueAtTime(target[k], t + FADE_S)
  })
}

async function play() {
  // The session and the context inside the click, before anything is awaited.
  setPlaybackAudioSession()
  if (!ctx) ctx = createAudioContext()
  const resumed = resumeIfStopped(ctx)
  let p
  try { p = await load() } catch { return }
  if (!(await resumed)) return
  stopNodes()
  const offset = position.value >= duration.value - 0.05 ? 0 : position.value
  const when = ctx.currentTime + 0.03
  const target = targets()
  const srcs = [p.off, p.on].map((buf) => {
    const s = ctx.createBufferSource()
    s.buffer = buf
    s.loop = true
    s.loopEnd = duration.value
    return s
  })
  const gains = srcs.map((s, k) => {
    const g = ctx.createGain()
    g.gain.value = target[k]
    s.connect(g).connect(ctx.destination)
    return g
  })
  srcs.forEach(s => s.start(when, offset))
  nodes = { srcs, gains }
  startedAt = when - offset
  playing.value = true
  cancelAnimationFrame(raf)
  tick()
}

function stopNodes() {
  if (!nodes) return
  for (const s of nodes.srcs) { try { s.stop() } catch { /* never started */ } s.disconnect() }
  for (const g of nodes.gains) g.disconnect()
  nodes = null
}

function stop() {
  if (playing.value) position.value = currentPosition()
  stopNodes()
  playing.value = false
  cancelAnimationFrame(raf)
}

function toggle() {
  if (playing.value) stop()
  else play()
}

function currentPosition() {
  if (!ctx || !duration.value) return position.value
  const t = ctx.currentTime - startedAt
  return ((t % duration.value) + duration.value) % duration.value
}

function tick() {
  if (!playing.value) return
  position.value = currentPosition()
  raf = requestAnimationFrame(tick)
}

onBeforeUnmount(() => {
  stop()
  ctx?.close?.()
})

const pct = computed(() => (duration.value ? (position.value / duration.value) * 100 : 0))
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const clock = computed(() => `${fmt(position.value)} / ${fmt(duration.value)}`)
const playIcon = computed(() => getIcon(playing.value ? 'stop' : 'play'))
</script>

<template>
  <div class="lanes">
    <div class="lanes-head">
      <button type="button" class="lanes-play" :aria-label="playing ? 'Stop' : 'Play'" @click="toggle">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="playIcon"></svg>
      </button>
      <div class="lanes-title">
        <h3>{{ sample.title }}</h3>
        <p v-if="sample.text">{{ sample.text }}</p>
      </div>
      <span class="lanes-clock">{{ clock }}</span>
    </div>

    <button type="button" class="lane" :class="{ 'lane--on': !on }" :aria-pressed="String(!on)" @click="pick(false)">
      <span class="lane-label"><span>Original</span><span class="lane-tag">{{ !on ? 'Listening' : '' }}</span></span>
      <span class="lane-wave">
        <svg aria-hidden="true" viewBox="0 0 1000 100" preserveAspectRatio="none"><path :d="paths.off" fill="rgba(234,246,248,.55)" /></svg>
        <span class="lane-head" :style="{ left: `${pct}%` }" aria-hidden="true"></span>
      </span>
    </button>

    <button type="button" class="lane" :class="{ 'lane--on': on }" :aria-pressed="String(on)" @click="pick(true)">
      <span class="lane-label"><span>With {{ effectName }}</span><span class="lane-tag">{{ on ? 'Listening' : '' }}</span></span>
      <span class="lane-wave">
        <svg aria-hidden="true" viewBox="0 0 1000 100" preserveAspectRatio="none"><path :d="paths.on" fill="#35d3e6" /></svg>
        <span class="lane-head" :style="{ left: `${pct}%` }" aria-hidden="true"></span>
      </span>
    </button>

    <div class="lanes-foot">
      <span v-if="failed">The sample could not be loaded.</span>
      <span v-else>Click a track to switch — playback carries on</span>
      <a v-if="tryHref" :href="tryHref" class="lanes-try">Open this clip in the editor</a>
    </div>
  </div>
</template>

<style scoped>
.lanes {
  box-sizing: border-box;
  border-radius: 16px;
  background: linear-gradient(155deg, #181c22, #0d1013);
  box-shadow: 0 24px 60px rgba(0, 0, 0, .55), inset 0 0 0 1px rgba(255, 255, 255, .07);
  padding: 22px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 14px;
  line-height: 1.5;
}
.lanes-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 4px; }
.lanes-play {
  width: 44px; height: 44px; flex: none; border-radius: 50%; border: 0;
  background: #35d3e6; color: #06181b; display: flex; align-items: center; justify-content: center; cursor: pointer;
}
.lanes-play:hover { filter: brightness(1.1); }
.lanes-title { flex: 1 1 240px; min-width: 0; }
.lanes-title h3 { margin: 0; font-size: 17px; font-weight: 700; }
.lanes-title p { margin: 2px 0 0; color: rgba(255, 255, 255, .65); }
.lanes-clock { font: 600 13px 'JetBrains Mono', ui-monospace, monospace; font-variant-numeric: tabular-nums; color: rgba(255, 255, 255, .65); }

.lane {
  display: flex; flex-direction: column; gap: 8px; width: 100%; box-sizing: border-box;
  padding: 12px 14px; border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, .07); background: rgba(255, 255, 255, .03);
  color: inherit; font: inherit; text-align: left; cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
}
.lane:hover { border-color: rgba(53, 211, 230, .4); }
.lane--on, .lane--on:hover { border-color: rgba(53, 211, 230, .5); background: rgba(53, 211, 230, .07); }
.lane-label {
  display: flex; align-items: center; gap: 10px;
  font: 700 11px 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .1em; text-transform: uppercase;
  color: rgba(255, 255, 255, .75);
}
.lane-tag { color: #7fe9f6; }
.lane-wave {
  position: relative; display: block; width: 100%; height: 84px; box-sizing: border-box;
  padding: 6px 8px; border-radius: 8px; background: #080a0d; overflow: hidden;
}
.lane-wave svg { display: block; width: 100%; height: 100%; }
.lane-head { position: absolute; top: 0; bottom: 0; width: 2px; background: #ff5a4d; }

.lanes-foot { display: flex; align-items: center; gap: 8px 20px; flex-wrap: wrap; font-size: 13px; color: rgba(255, 255, 255, .5); }
.lanes-try { margin-left: auto; color: #35d3e6; text-decoration: none; font-weight: 600; }
.lanes-try:hover { color: #7fe9f6; }
</style>
