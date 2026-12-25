<script setup>
import { ref } from 'vue'
import { useMeterFrame } from './ballistics.js'
import { kindRuns, shadeColumns } from '../../audio/deEsserScope.js'

/**
 * Satin De-Esser's activity scope: the waveform, with every stretch the
 * Softener worked on SHADED full height — the way most de-essers mark the
 * regions they treat.
 *
 * ⚠ IT WAS A RIM, AND THE RIM COULD NOT BE SEEN. The first version painted
 * only the removed energy, as a coloured edge between the input and output
 * envelopes — exact, but a few pixels thick on a typical 4–8 dB cut, and the
 * plosive and guard marks were thinner still. Full-height shading answers
 * the question the scope is for ("is it working, and where") at a glance;
 * how DEEP it cut is the shading's strength, and the exact figures are in the
 * readout above. Before that, reduction lanes on a dB axis were rejected as a
 * second picture to relate back to the audio.
 *
 * Layout is ClipperScope's, for the reasons argued there: the playhead at the
 * CENTRE, the kernel's measured history to its left, the timeline ahead of it
 * to its right, drawn dimmer because the Softener has not seen that audio yet
 * — it cannot be shaded, since the cut depends on what came just before. When
 * the ring is not live (bypass, stopped transport) the left half falls back to
 * the timeline too, so the picture always moves as one waveform. A STOPPED
 * transport is not that case: the wrapper freezes the ring on what last
 * played (`held`), and it stays shaded until playback moves on — the first
 * version let the worklet's idle silence scroll it off in two seconds.
 *
 * Marks (smoothed into regions by shadeColumns, deEsserScope.js):
 *   accent wash    — de-essed by the Duck and EQ; stronger the deeper the cut
 *   plosive wash   — the same, where the ring's plosive mark is set. Only the
 *                    Plosive Tamer sets it (a T/K/P burst cut; its accent wash
 *                    is then a pop cut), since the Satin De-Esser's burst treatment
 *                    moved there
 *   bar on bottom  — the lisp guard held the cut back somewhere in the region
 */
const props = defineProps({
  /** Returns the effect's scope ring (deEsserScope.js), or null. */
  dataFn: { type: Function, required: true },
  /**
   * `(offsetSeconds, seconds, columns) => Float32Array | null` — the timeline's
   * peak envelope around the playhead; see ClipperScope's envelopeFn.
   */
  envelopeFn: { type: Function, default: null },
  /**
   * The transport is stopped and the ring is frozen on what last played: keep
   * drawing it as measured history, not as stale, so the shading stays put.
   */
  held: { type: Boolean, default: false },
  /**
   * The effect hears the file itself (a solo copy, or no live chain slots ahead
   * of it): the waveform is then the timeline's, the same on both sides of the
   * marker. False: the timeline is not what the effect hears, so the measured
   * half draws the effect's own ring, as it did before.
   */
  hearsFile: { type: Boolean, default: true },
  /** Total seconds across the face: twice the ring's history. */
  windowSeconds: { type: Number, default: 4 },
  accent: { type: String, default: '#e8b77f' },
  plosiveColor: { type: String, default: '#b9a6f2' },
  /** The key's words for each mark; a null entry leaves that mark out of the key. */
  legend: { type: Object, default: () => ({ treated: 'DE-ESSED', plosive: null, guard: 'GUARD' }) },
  height: { type: Number, default: 140 },
  title: { type: String, default: 'Satin De-Esser activity' },
})

const emit = defineEmits(['requestPlay'])

const canvasEl = ref(null)
const isIdle = ref(true)

// amplitude^0.45, ClipperScope's axis: a linear one puts quiet speech in the
// bottom few pixels, and this stays monotonic, so a rim drawn outside the grey
// is energy that genuinely left.
const SCALE_EXP = 0.45
const ampToUnit = (a) => Math.pow(Math.min(1, Math.max(0, a)), SCALE_EXP)

const LOOKAHEAD_COLUMNS = 512
// The audio ahead of the playhead is dimmer than what the effect has already
// processed. The waveform shape is the same on both sides (one source), so the
// brightness is the only thing that changes at the marker.
const PREDICTED_ALPHA = 0.45
// Wash opacity: faint at the threshold, full at FULL_DB of cut.
const WASH_MIN = 0.16
const WASH_MAX = 0.5
const FULL_DB = 9
const BAR_H = 3
const STALE_MS = 300

// Scratch for the history half, sized for the largest ring any rate produces
// over the window (one column per 128 samples) — a frame allocates nothing.
const SCRATCH = 8192
const hIn = new Float32Array(SCRATCH)
const hOut = new Float32Array(SCRATCH)
const hHeld = new Float32Array(SCRATCH)
const hBurst = new Float32Array(SCRATCH)
const hDepth = new Float32Array(SCRATCH)
const hKind = new Uint8Array(SCRATCH)
const hGuard = new Uint8Array(SCRATCH)

let staleMs = 0
let lastHead = -1
let lastFilled = -1

// SEEK GUARD. The shading comes from the ring and the waveform from the
// timeline; after the playhead jumps (a click or ±5 s while stopped, a seek, a
// loop wrapping) the ring still describes the audio before the jump, which is
// no longer what sits behind the marker. Points older than `validFrom` (the
// ring's running count, see deEsserScope.js) are not shaded.
const JUMP_PLAYING_S = 0.25
const JUMP_STOPPED_S = 0.005
let lastPlayhead = null
let validFrom = 0

useMeterFrame((dtMs) => draw(dtMs))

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

  const scope = props.dataFn?.() ?? null
  if (scope && (scope.head !== lastHead || scope.filled !== lastFilled)) {
    lastHead = scope.head
    lastFilled = scope.filled
    staleMs = 0
  } else {
    staleMs += dtMs
  }
  const haveRing = scope !== null && scope.filled > 0
  const ringLive = haveRing && (props.held || staleMs < STALE_MS)

  ctx.fillStyle = '#08060a'
  ctx.fillRect(0, 0, w, h)
  const mid = h / 2
  const half = mid - 3

  ctx.strokeStyle = 'rgba(255,255,255,.08)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(0, mid + 0.5)
  ctx.lineTo(w, mid + 0.5)
  ctx.stroke()

  const centreX = Math.round(w / 2)
  const halfSeconds = props.windowSeconds / 2
  const lookStep = centreX / Math.max(1, LOOKAHEAD_COLUMNS - 1)
  const fileView = props.hearsFile && !!props.envelopeFn

  // ONE SOURCE FOR THE WAVEFORM, BOTH SIDES OF THE MARKER (when the effect hears
  // the file): the grey shape is read from the timeline on both sides, so a peak
  // keeps its size and shape as it crosses. The ring only decides WHERE the
  // shading goes. ⚠ The ring records the stage's OUTPUT, which preview plays
  // `latencyS` late (EVENT: 200 ms), so the whole face is centred on the audio
  // being HEARD — the playhead minus the latency — or every wash would land
  // 200 ms after its S.
  const lag = fileView ? (scope?.latencyS ?? 0) : 0
  const future = props.envelopeFn?.(-lag, halfSeconds, LOOKAHEAD_COLUMNS) ?? null
  const behind = props.envelopeFn?.(-lag - halfSeconds, halfSeconds, LOOKAHEAD_COLUMNS) ?? null
  const frozen = !ringLive && !behind

  // A jump in the playhead retires everything the ring holds, plus the points
  // still in flight through the latency (they are audio from before the jump).
  const ph = props.envelopeFn?.playhead?.() ?? null
  if (ph !== null && scope) {
    if (lastPlayhead !== null) {
      const d = ph - lastPlayhead
      const dt = dtMs / 1000
      // Stopped, the playhead may still creep one frame or two forward as Play
      // starts before `held` follows; anything else is a move.
      const steady = !props.held
        ? Math.abs(d - dt) <= JUMP_PLAYING_S
        : Math.abs(d) <= JUMP_STOPPED_S || (d > 0 && d <= 2 * dt + 0.02)
      if (!steady) {
        validFrom = (scope.total ?? 0) + Math.ceil(lag / (scope.quantumS || 1))
      }
    }
    lastPlayhead = ph
  }

  if (fileView && behind) {
    // Shading from the ring (only points since the last jump), then the
    // timeline's waveform over it, then the guard bar.
    let m = 0
    if (ringLive || (frozen && haveRing)) {
      m = Math.min(scope.filled, scope.capacity, SCRATCH, Math.max(0, (scope.total ?? Infinity) - validFrom))
      readRing(scope, m)
    }
    const alpha = ringLive ? 1 : PREDICTED_ALPHA
    const step = scope ? centreX / Math.max(1, scope.capacity - 1) : 0
    const x0 = centreX - (m - 1) * step
    drawMarks(ctx, m, x0, step, h, ringLive ? 1 : 0.35)
    drawEnvelope(ctx, behind, LOOKAHEAD_COLUMNS, centreX - (LOOKAHEAD_COLUMNS - 1) * lookStep, lookStep, mid, half, alpha)
    drawGuard(ctx, m, x0, step, h, ringLive ? 1 : 0.35)
  } else if (ringLive || (frozen && haveRing)) {
    // The effect hears something other than the file (live chain slots ahead):
    // the measured half is the ring's own output waveform, as measured.
    const m = Math.min(scope.filled, scope.capacity, SCRATCH)
    readRing(scope, m)
    const step = centreX / Math.max(1, scope.capacity - 1)
    const x0 = centreX - (m - 1) * step
    const alpha = ringLive ? 1 : 0.35
    drawMarks(ctx, m, x0, step, h, alpha)
    drawEnvelope(ctx, hOut, m, x0, step, mid, half, alpha)
    drawGuard(ctx, m, x0, step, h, alpha)
  } else if (behind) {
    drawEnvelope(ctx, behind, LOOKAHEAD_COLUMNS, centreX - (LOOKAHEAD_COLUMNS - 1) * lookStep, lookStep, mid, half, PREDICTED_ALPHA)
  }
  if (future) {
    const futStep = (w - centreX) / Math.max(1, LOOKAHEAD_COLUMNS - 1)
    drawEnvelope(ctx, future, LOOKAHEAD_COLUMNS, centreX, futStep, mid, half, PREDICTED_ALPHA)
  }

  isIdle.value = !haveRing
  drawPlayhead(ctx, centreX, h)
  if (!isIdle.value) drawLegend(ctx, h)
}

/** A plain grey envelope — the timeline, where the Softener has not been. */
function drawEnvelope(ctx, peaks, n, x0, step, mid, half, alpha) {
  if (n <= 0) return
  ctx.globalAlpha = alpha
  ctx.fillStyle = 'rgba(200,205,215,.55)'
  ctx.beginPath()
  ctx.moveTo(x0, mid)
  for (let i = 0; i < n; i++) ctx.lineTo(x0 + i * step, mid - ampToUnit(peaks[i]) * half)
  for (let i = n - 1; i >= 0; i--) ctx.lineTo(x0 + i * step, mid + ampToUnit(peaks[i]) * half)
  ctx.closePath()
  ctx.fill()
  ctx.globalAlpha = 1
}

/** Copy the newest `m` ring points into the scratch arrays and shade them. */
function readRing(scope, m) {
  if (m <= 0) return
  const start = (scope.head - m + scope.capacity) % scope.capacity
  for (let i = 0; i < m; i++) {
    const k = (start + i) % scope.capacity
    hIn[i] = scope.inPeak[k]
    hOut[i] = scope.outPeak[k]
    hHeld[i] = scope.held[k]
    hBurst[i] = scope.burst[k]
  }
  shadeColumns(hIn, hOut, hBurst, hHeld, m, hDepth, hKind, hGuard)
}

/**
 * The measured half's shading: full height, under the waveform so the audio
 * stays readable through the wash, with a solid edge along the top.
 */
function drawMarks(ctx, n, x0, step, h, alpha) {
  if (n <= 0) return
  const xAt = (i) => x0 + i * step
  // Each column is a slice of time, so a column is drawn half a step either
  // side of its point — a one-column onset is still a visible stripe.
  const pad = Math.max(step / 2, 0.5)

  // One rect per device-independent pixel, at the deepest column landing in
  // it: columns are narrower than a pixel at most widths, and overlapping
  // translucent rects would stack their alpha into false depth.
  let px = -1
  let pxDepth = 0
  let pxKind = 0
  const flush = () => {
    if (pxKind === 0) return
    ctx.fillStyle = pxKind === 2 ? props.plosiveColor : props.accent
    ctx.globalAlpha = alpha * (WASH_MIN + (WASH_MAX - WASH_MIN) * Math.min(1, pxDepth / FULL_DB))
    ctx.fillRect(px, BAR_H, 1, h - 2 * BAR_H)
  }
  for (let i = 0; i < n; i++) {
    const x = Math.floor(xAt(i))
    if (x !== px) {
      flush()
      px = x
      pxDepth = 0
      pxKind = 0
    }
    if (hKind[i] !== 0) {
      pxDepth = Math.max(pxDepth, hDepth[i])
      pxKind = Math.max(pxKind, hKind[i])
    }
  }
  flush()
  ctx.globalAlpha = alpha
  for (const [kind, colour] of [[1, props.accent], [2, props.plosiveColor]]) {
    ctx.fillStyle = colour
    for (const [from, to] of kindRuns(hKind, n, kind)) {
      ctx.fillRect(xAt(from) - pad, 0, xAt(to) - xAt(from) + 2 * pad, BAR_H)
    }
  }
  ctx.globalAlpha = 1
}

/** The guard: a bar along the bottom where it held the cut back. */
function drawGuard(ctx, n, x0, step, h, alpha) {
  if (n <= 0) return
  const xAt = (i) => x0 + i * step
  const pad = Math.max(step / 2, 0.5)
  ctx.globalAlpha = alpha
  ctx.fillStyle = 'rgba(255,255,255,.85)'
  for (const [from, to] of kindRuns(hGuard, n, 1)) {
    ctx.fillRect(xAt(from) - pad, h - BAR_H, xAt(to) - xAt(from) + 2 * pad, BAR_H)
  }
  ctx.globalAlpha = 1
}

/** White, as in ClipperScope: every coloured pixel here means "removed". */
function drawPlayhead(ctx, x, h) {
  ctx.globalAlpha = 1
  ctx.strokeStyle = 'rgba(255,255,255,.55)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(x + 0.5, 0)
  ctx.lineTo(x + 0.5, h)
  ctx.stroke()
  ctx.fillStyle = 'rgba(255,255,255,.85)'
  ctx.beginPath()
  ctx.moveTo(x - 4.5, 0)
  ctx.lineTo(x + 5.5, 0)
  ctx.lineTo(x + 0.5, 6)
  ctx.closePath()
  ctx.fill()
}

function drawLegend(ctx, h) {
  const y = h - 7
  ctx.font = "600 8px 'JetBrains Mono',monospace"
  ctx.textAlign = 'left'
  const entries = [
    [props.accent, props.legend.treated, false],
    [props.plosiveColor, props.legend.plosive, false],
    ['rgba(255,255,255,.85)', props.legend.guard, true],
  ].filter(e => e[1])
  // A caller that draws its own key (the Satin De-Esser's timeline header) blanks every entry.
  if (entries.length === 0) return
  // A dark backing, so the key reads over a shaded region.
  let width = 8
  for (const [, text, bar] of entries) width += (bar ? 13 : 11) + ctx.measureText(text).width + 14
  ctx.fillStyle = 'rgba(8,6,10,.75)'
  ctx.fillRect(2, y - 10, width - 10, 14)
  let x = 6
  for (const [colour, text, bar] of entries) {
    ctx.fillStyle = colour
    if (bar) ctx.fillRect(x, y - 3, 9, BAR_H)
    else ctx.fillRect(x, y - 5, 7, 6)
    x += bar ? 13 : 11
    ctx.fillStyle = 'rgba(255,255,255,.4)'
    ctx.fillText(text, x, y)
    x += ctx.measureText(text).width + 14
  }
}
</script>

<template>
  <div class="relative w-full" :style="{ height: `${height}px` }">
    <canvas
      ref="canvasEl"
      class="block w-full h-full rounded-[6px]"
      style="box-shadow:inset 0 0 0 1px rgba(255,255,255,.06)"
      role="img"
      :aria-label="title"
    ></canvas>
    <button
      v-if="isIdle"
      type="button"
      class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 px-[12px] py-[5px] rounded-full"
      style="font:600 9.5px 'JetBrains Mono',monospace;letter-spacing:.06em;color:rgba(255,255,255,.45);border:1px solid rgba(255,255,255,.14);background:rgba(8,6,10,.6)"
      @click="emit('requestPlay')"
    >
      ▶&nbsp; press play to see what it takes
    </button>
  </div>
</template>
