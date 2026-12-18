<script setup>
/**
 * The effect pages' before / after player: a list of clips and, for the one
 * picked, the dry and processed takes in LOCK-STEP with an ON / BYPASS switch,
 * on audio rendered by the real DSP (`npm run marketing:render`). The engine —
 * lock-step playback, the crossfading switch, level match — is
 * `useABPlayback` (abPlayback.js), shared with the shared listen page's plainer
 * player (src/listen/SharePlayer.vue); this file is the page's look.
 *
 * "Match RMS" is off by default: the level is part of what the effect does.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useABPlayback, formatClock as fmt } from './abPlayback.js'

const props = defineProps({
  /** [{ id, title, text, setting, audio: { on, off, seconds, levelDb, placeholder? } }] */
  samples: { type: Array, required: true },
  /** The effect's name, for the switch's label. */
  name: { type: String, required: true },
  /** The editor link that opens a sample there (`tryOutUrl`), or null for none. */
  tryHref: { type: Function, default: null },
  /** The editor link's words. */
  tryLabel: { type: String, default: 'Try it on this clip' },
  /** Show the clip list (off for a page with one recording). */
  showList: { type: Boolean, default: true },
})

const index = ref(0)
const sample = computed(() => props.samples[index.value])
const canvas = ref(null)

const {
  on, matchLevels, playing, loading, failed, position, duration, levelDiffDb,
  ensureLoaded, toggle, seekTo, switchTo, peaks,
} = useABPlayback(sample, () => draw())

async function select(i) {
  if (i === index.value && !loading.value && duration.value) return
  await switchTo(() => { index.value = i })
}

const matchNote = computed(() => {
  const d = levelDiffDb.value
  if (d == null) return ''
  if (Math.abs(d) < 0.05) return 'Both takes are already at the same level.'
  return `${d > 0 ? 'Processed' : 'Bypassed'} take turned down ${Math.abs(d).toFixed(1)} dB.`
})

function onWaveClick(e) {
  if (!duration.value) return
  const r = e.currentTarget.getBoundingClientRect()
  seekTo(((e.clientX - r.left) / r.width) * duration.value)
}

function onWaveKey(e) {
  if (e.key === 'ArrowLeft') { seekTo(position.value - 2); e.preventDefault() }
  if (e.key === 'ArrowRight') { seekTo(position.value + 2); e.preventDefault() }
}

/** Space plays, B switches — while the player has focus, so the page still scrolls. */
function onKey(e) {
  if (e.target.closest('input, textarea')) return
  if (e.key === ' ') { toggle(); e.preventDefault() }
  else if (e.key === 'b' || e.key === 'B') on.value = !on.value
}

// ── Waveform ─────────────────────────────────────────────────────────────────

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
  // A smooth filled envelope (owner's draft, December 2026), not bars: one
  // column per 2 px, eased over its neighbours, drawn as a single shape.
  const cols = Math.max(2, Math.floor(w / 2))
  const pk = peaks(cols)
  if (!pk) return
  const mid = h / 2, scale = h * 0.48
  const played = duration.value ? position.value / duration.value : 0
  const px = played * w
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
  const shape = (data) => {
    const lo = ease(data, 0), hi = ease(data, 1)
    const step = w / (cols - 1)
    g.beginPath()
    g.moveTo(0, mid - Math.max(hi[0], 0.004) * scale)
    for (let x = 1; x < cols; x++) g.lineTo(x * step, mid - Math.max(hi[x], 0.004) * scale)
    for (let x = cols - 1; x >= 0; x--) g.lineTo(x * step, mid - Math.min(lo[x], -0.004) * scale)
    g.closePath()
  }
  // The take you hear in front, in colour: the processed one in the player's hue
  // (`--ab-fx`, "r, g, b"), the bypassed one grey; the other take a faint shape
  // behind. Past the playhead the front take is veiled, as in the draft.
  const fx = getComputedStyle(el).getPropertyValue('--ab-fx').trim() || '58, 166, 176'
  const front = on.value ? `rgb(${fx})` : 'rgb(168, 178, 188)'
  shape(on.value ? pk.off : pk.on)
  g.fillStyle = 'rgba(234, 246, 248, 0.08)'
  g.fill()
  const take = on.value ? pk.on : pk.off
  const half = (x0, x1, alpha) => {
    g.save()
    g.beginPath(); g.rect(x0, 0, x1 - x0, h); g.clip()
    shape(take) // after the clip: building the clip rect starts a new path
    g.globalAlpha = alpha
    g.fillStyle = front
    g.fill()
    g.restore()
  }
  half(0, px, 1)
  half(px, w, 0.42)
  // The playhead: a red line with a small marker on top.
  const x0 = Math.round(px)
  g.fillStyle = '#e5604f'
  g.fillRect(x0 - 1, 4, 2, h - 4)
  g.beginPath(); g.moveTo(x0 - 5, 0); g.lineTo(x0 + 5, 0); g.lineTo(x0, 7); g.closePath(); g.fill()
}

let ro = null
onMounted(() => {
  ensureLoaded()
  ro = new ResizeObserver(() => draw())
  if (canvas.value) ro.observe(canvas.value)
})
onBeforeUnmount(() => {
  ro?.disconnect()
})
</script>

<template>
  <div class="ab" :class="{ 'ab--single': !showList }" tabindex="-1" @keydown="onKey">
    <ol v-if="showList" class="ab-list" aria-label="Sample clips">
      <li v-for="(s, i) in samples" :key="s.id">
        <button
          type="button"
          class="ab-pick"
          :class="{ 'ab-pick--on': i === index }"
          :aria-pressed="i === index"
          @click="select(i)"
        >
          <span class="ab-pick-n" aria-hidden="true">{{ String(i + 1).padStart(2, '0') }}</span>
          <span class="ab-pick-body">
            <span class="ab-pick-title">{{ s.title }}</span>
            <span class="ab-pick-setting">{{ s.setting }}</span>
          </span>
        </button>
      </li>
    </ol>

    <div class="ab-deck">
      <div class="ab-head">
        <div>
          <h3 class="ab-title">{{ sample.title }}</h3>
          <p class="ab-text">{{ sample.text }}</p>
        </div>
        <span v-if="sample.audio.placeholder" class="ab-placeholder" title="Synthetic speech, rendered through the real effect. Real recordings are on the way.">Placeholder clip</span>
      </div>

      <div class="ab-controls">
        <button
          type="button"
          class="ab-play"
          :aria-label="playing ? 'Pause' : 'Play'"
          :disabled="failed"
          @click="toggle"
        >
          <svg v-if="!playing" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor" /></svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" /></svg>
        </button>

        <div class="ab-switch" role="radiogroup" :aria-label="`${name} on or bypassed`">
          <button
            type="button" role="radio" class="ab-seg" :class="{ 'ab-seg--on': !on }"
            :aria-checked="!on" @click="on = false"
          >Bypass</button>
          <button
            type="button" role="radio" class="ab-seg ab-seg--fx" :class="{ 'ab-seg--on': on }"
            :aria-checked="on" @click="on = true"
          ><span class="ab-lamp" aria-hidden="true"></span>{{ name }} on</button>
        </div>

        <span class="ab-time" aria-live="off">{{ fmt(position) }} / {{ fmt(duration) }}</span>
      </div>

      <div
        class="ab-wave"
        role="slider"
        tabindex="0"
        aria-label="Playback position"
        :aria-valuemin="0"
        :aria-valuemax="Math.round(duration)"
        :aria-valuenow="Math.round(position)"
        :aria-valuetext="fmt(position)"
        @click="onWaveClick"
        @keydown="onWaveKey"
      >
        <canvas ref="canvas" class="ab-canvas"></canvas>
        <span v-if="loading" class="ab-status">Loading…</span>
        <span v-else-if="failed" class="ab-status">This clip could not be loaded.</span>
      </div>

      <div class="ab-foot">
        <label class="ab-match" title="Turns the louder take down so both play at the same RMS (average) level. Their peaks may then differ.">
          <input v-model="matchLevels" type="checkbox" />
          <span>Match RMS</span>
        </label>
        <span class="ab-foot-note" :class="{ 'ab-foot-note--keys': !matchLevels }">{{ matchLevels ? matchNote : 'B switches · Space plays · Headphones recommended' }}</span>
        <!-- Into the editor with this clip loaded and the effect open on it. -->
        <a v-if="tryHref" :href="tryHref(sample)" class="ab-try">
          {{ tryLabel }} →
        </a>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* After the owner's light draft (December 2026), on the dark page: numbered
   clips with the picked one filled, a bordered ON / BYPASS switch, a smooth
   filled waveform with a red playhead, the editor link as a plain text link. */
.ab {
  /* The processed take's hue, as "r, g, b": the draft's teal, lifted for dark. */
  --ab-fx: 58, 166, 176;
  --ab-ink: #edf0f3;
  --ab-mono: 'JetBrains Mono', ui-monospace, monospace;
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  outline: none;
}
.ab-list {
  flex: 1 1 240px;
  max-width: 280px;
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ab-pick {
  width: 100%;
  text-align: left;
  display: flex;
  gap: 14px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: var(--mk-surface);
  color: var(--mk-text);
  cursor: pointer;
  font: inherit;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.ab-pick:hover { border-color: rgba(255, 255, 255, 0.28); }
.ab-pick-n { flex: none; padding-top: 1px; font: 500 12px var(--ab-mono); color: var(--mk-muted); }
.ab-pick-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ab-pick-title { font-size: 12px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; }
.ab-pick-setting { font: 500 12px/1.45 var(--ab-mono); color: var(--mk-muted); }
.ab-pick--on { background: var(--ab-ink); border-color: var(--ab-ink); color: #14171b; }
.ab-pick--on .ab-pick-n, .ab-pick--on .ab-pick-setting { color: #56606b; }

.ab-deck {
  flex: 3 1 560px;
  min-width: 0;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 14px;
  background: var(--mk-surface);
  padding: 24px 28px;
  display: flex;
  flex-direction: column;
}
.ab--single .ab-deck { flex-basis: 100%; }
.ab-head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
.ab-title { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
.ab-text { margin: 6px 0 0; font-size: 15px; color: var(--mk-soft); line-height: 1.5; }
.ab-placeholder {
  flex: none;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #f2b84b;
  border: 1px solid rgba(242, 184, 75, 0.45);
  border-radius: 999px;
  padding: 3px 9px;
  cursor: help;
}

.ab-controls { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin-top: 22px; }
.ab-play {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  border: none;
  background: var(--ab-ink);
  color: #14171b;
  display: grid;
  place-items: center;
  cursor: pointer;
  flex: none;
}
.ab-play svg { width: 20px; height: 20px; }
.ab-play:hover:not(:disabled) { background: #ffffff; }
.ab-play:disabled { opacity: 0.4; cursor: default; }

.ab-switch {
  display: inline-flex;
  border: 1px solid rgba(237, 240, 243, 0.5);
  border-radius: 10px;
  overflow: hidden;
}
.ab-seg {
  border: none;
  background: transparent;
  color: var(--mk-muted);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  height: 38px;
  padding: 0 16px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.ab-seg:hover:not(.ab-seg--on) { color: var(--mk-text); }
.ab-seg--on { background: var(--ab-ink); color: #14171b; }
.ab-lamp { width: 8px; height: 8px; border-radius: 50%; background: rgba(255, 255, 255, 0.2); }
.ab-seg--on .ab-lamp { background: rgba(20, 23, 27, 0.2); }
.ab-seg--fx.ab-seg--on .ab-lamp { background: #e8a33d; box-shadow: 0 0 0 2px rgba(232, 163, 61, 0.25); }
.ab-time { margin-left: auto; font: 500 13px var(--ab-mono); color: var(--mk-muted); }

.ab-wave {
  position: relative;
  height: 96px;
  margin-top: 18px;
  cursor: pointer;
  outline: none;
  border-radius: 4px;
}
.ab-wave:focus-visible { box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.55); }
.ab-canvas { display: block; width: 100%; height: 100%; }
.ab-status {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 13px;
  color: var(--mk-muted);
}

.ab-foot { display: flex; align-items: center; gap: 12px 20px; flex-wrap: wrap; margin-top: 14px; font-size: 14px; }
.ab-match { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; color: var(--mk-soft); }
.ab-match input { accent-color: #c9ced3; }
.ab-foot-note { color: var(--mk-muted); font-size: 13px; }
.ab-foot-note--keys { font: 500 12px var(--ab-mono); text-transform: uppercase; }
.ab-try {
  margin-left: auto;
  color: var(--mk-text);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 3px;
  white-space: nowrap;
}
.ab-try:hover { color: #ffffff; }

@media (max-width: 720px) {
  .ab-list { max-width: none; flex-basis: 100%; flex-direction: row; overflow-x: auto; padding-bottom: 4px; }
  .ab-list li { flex: 0 0 auto; }
  .ab-pick { width: 220px; }
  .ab-deck { padding: 20px; }
  .ab-time { margin-left: 0; }
}
</style>
