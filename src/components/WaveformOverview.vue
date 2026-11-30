<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { renderWaveform } from '../audio/renderer.js'
import { useCanvasRecovery } from '../composables/useCanvasRecovery.js'
import { MAX_PIXELS_PER_SECOND } from '../audio/zoom.js'
import { useEditorState } from '../composables/useEditorState.js'
import { resizeView } from '../audio/viewGutter.js'

const { state, peakCaches, peakCacheVersion, totalDuration } = useEditorState()

const strip = ref(null)
const canvas = ref(null)
const stripWidth = ref(0)

// Mirrors the main viewport's pan/zoom, kept in sync via wavely:view-update.
const scrollLeft = ref(0)
const pixelsPerSecond = ref(100)
const visibleDuration = ref(0)
// Pixel width of the main waveform viewport, sent with each view update. The
// resize handles solve for a new pixelsPerSecond from it.
let viewportWidthPx = 0
// The viewport's zoom ceiling, mirrored from the view update. Seeded from the
// shared constant so the very first drag — before any update has arrived — is
// bounded by the same number.
let maxPps = MAX_PIXELS_PER_SECOND

// The narrowest window the viewport will actually honour. Deriving it from the
// zoom ceiling rather than a local constant is what keeps a handle drag from
// running past the point where the viewport clamps: it used to allow 0.05s,
// which asks for roughly 16000 px/s, and the clamped value bounced straight
// back through view-update and snapped the window out from under the cursor.
function minVisibleDuration() {
  return viewportWidthPx && maxPps ? viewportWidthPx / maxPps : 0
}

// The window marks the part of the file the waveform shows. On a touch screen
// the waveform can scroll into an edge margin past either end
// (audio/viewGutter.js), where scrollLeft / visibleDuration overstate what is on
// screen by up to the margin; `shown` (the view update's visibleSpan) is what
// is, and the handle drags below move ITS edges. scrollLeft is the view's own
// (negative in the margin before 0 s), within scrollMin / scrollMax.
const shown = ref(null)
let scrollMin = 0
let scrollMax = 0
const windowLeftPct = computed(() => {
  if (!totalDuration.value) return 0
  const start = shown.value ? shown.value.start : scrollLeft.value
  return (start / totalDuration.value) * 100
})
const windowWidthPct = computed(() => {
  if (!totalDuration.value) return 100
  const width = shown.value ? shown.value.end - shown.value.start : visibleDuration.value
  return Math.min(100, (width / totalDuration.value) * 100)
})
const playheadPct = computed(() => (totalDuration.value ? (state.playhead / totalDuration.value) * 100 : 0))

function drawMini() {
  if (!canvas.value || !state.currentFile || !totalDuration.value || !stripWidth.value) return
  renderWaveform(canvas.value, {
    segments: state.segments,
    peakCaches,
    sampleRate: state.currentFile.sampleRate,
    scrollLeft: 0,
    pixelsPerSecond: stripWidth.value / totalDuration.value,
    totalDuration: totalDuration.value,
    showTimeGrid: false,
  })
}

function updateStripWidth() {
  if (strip.value) stripWidth.value = strip.value.clientWidth
}

function handleViewUpdate(e) {
  scrollLeft.value = e.detail.scrollLeft
  pixelsPerSecond.value = e.detail.pixelsPerSecond
  visibleDuration.value = e.detail.visibleDuration
  shown.value = e.detail.visibleSpan ?? null
  scrollMin = Number.isFinite(e.detail.scrollMin) ? e.detail.scrollMin : 0
  scrollMax = Number.isFinite(e.detail.scrollMax)
    ? e.detail.scrollMax
    : Math.max(0, totalDuration.value - visibleDuration.value)
  viewportWidthPx = e.detail.viewportWidthPx
  if (Number.isFinite(e.detail.maxPixelsPerSecond)) maxPps = e.detail.maxPixelsPerSecond
}

function emitViewSet(newScrollLeft, newPixelsPerSecond) {
  window.dispatchEvent(new CustomEvent('wavely:view-set', {
    detail: { scrollLeft: newScrollLeft, pixelsPerSecond: newPixelsPerSecond },
  }))
}

// A resize: a zoom plus the time that stays at a canvas pixel (resizeView).
function emitViewAnchor({ pixelsPerSecond: pps, anchorTime, anchorPx }) {
  if (!(pps > 0) || !Number.isFinite(pps)) return
  window.dispatchEvent(new CustomEvent('wavely:view-set', {
    detail: { pixelsPerSecond: pps, anchorTime, anchorPx },
  }))
}

const clampScroll = s => Math.max(scrollMin, Math.min(scrollMax, s))

function pxToSec(px) {
  return stripWidth.value ? (px / stripWidth.value) * totalDuration.value : 0
}

// --- Drag state: pan the window, or resize it from either edge ---
let dragMode = null // 'pan' | 'left' | 'right' | null
let dragStartX = 0
let dragStartScrollLeft = 0
// The window as drawn when the drag began, and the view's zoom then: the
// handles move its edges (resizeView).
let dragStartShown = null
let dragStartPps = 0

// The pointer that started the drag. The listeners are on the window, so
// without this a second finger moved the view and lifting it ended the first
// finger's drag; now every other pointer is ignored until this one lifts.
let dragPointerId = null

function startDrag(e, mode) {
  e.stopPropagation()
  if (dragPointerId !== null) return
  dragPointerId = e.pointerId
  dragMode = mode
  dragStartX = e.clientX
  dragStartScrollLeft = scrollLeft.value
  dragStartPps = pixelsPerSecond.value
  dragStartShown = shown.value ?? {
    start: scrollLeft.value,
    end: Math.min(totalDuration.value, scrollLeft.value + visibleDuration.value),
  }
  window.addEventListener('pointermove', onDragMove)
  window.addEventListener('pointerup', onDragUp)
  window.addEventListener('pointercancel', onDragUp)
}

const onWindowPointerDown = e => startDrag(e, 'pan')
const onLeftHandlePointerDown = e => startDrag(e, 'left')
const onRightHandlePointerDown = e => startDrag(e, 'right')

function onDragMove(e) {
  if (e.pointerId !== dragPointerId) return
  if (!dragMode || !stripWidth.value || !totalDuration.value || !viewportWidthPx) return
  const deltaSec = pxToSec(e.clientX - dragStartX)
  const minVisible = minVisibleDuration()

  if (dragMode === 'pan') {
    emitViewSet(clampScroll(dragStartScrollLeft + deltaSec), pixelsPerSecond.value)
    return
  }
  // A handle moves its edge of the window as drawn and holds the other.
  const view = { shown: dragStartShown, scrollLeft: dragStartScrollLeft, pps: dragStartPps, widthPx: viewportWidthPx, duration: totalDuration.value }
  if (dragMode === 'left') {
    const end = dragStartShown.end
    const newStart = Math.max(0, Math.min(end - minVisible, dragStartShown.start + deltaSec))
    emitViewAnchor(resizeView({ ...view, edge: 'left', newTime: newStart }))
  } else if (dragMode === 'right') {
    const start = dragStartShown.start
    const newEnd = Math.max(start + minVisible, Math.min(totalDuration.value, dragStartShown.end + deltaSec))
    emitViewAnchor(resizeView({ ...view, edge: 'right', newTime: newEnd }))
  }
}

function onDragUp(e) {
  if (e && e.pointerId !== dragPointerId) return
  dragPointerId = null
  dragMode = null
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', onDragUp)
  window.removeEventListener('pointercancel', onDragUp)
}

// Click on the dimmed area outside the window → jump the window there,
// centered on the click, keeping the current zoom level.
function onStripPointerDown(e) {
  if (dragPointerId !== null || !stripWidth.value || !totalDuration.value) return
  const rect = strip.value.getBoundingClientRect()
  const clickTime = pxToSec(e.clientX - rect.left)
  emitViewSet(clampScroll(clickTime - visibleDuration.value / 2), pixelsPerSecond.value)
}

function handleResize() {
  updateStripWidth()
  drawMini()
}

watch(() => [state.segments, state.currentFile], () => drawMini(), { deep: true })
watch(peakCacheVersion, () => drawMini())

// Same reason as the main waveform: the context panel changes this strip's
// width without the window ever resizing. It covers window resizes too, so
// there is no separate window 'resize' listener.
let resizeObserver = null

useCanvasRecovery(() => [canvas.value], drawMini)

onMounted(() => {
  updateStripWidth()
  drawMini()
  if (typeof ResizeObserver !== 'undefined' && strip.value) {
    resizeObserver = new ResizeObserver(handleResize)
    resizeObserver.observe(strip.value)
  }
  window.addEventListener('wavely:view-update', handleViewUpdate)
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  window.removeEventListener('wavely:view-update', handleViewUpdate)
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', onDragUp)
  window.removeEventListener('pointercancel', onDragUp)
})
</script>

<template>
  <div
    ref="strip"
    class="ov-strip relative h-[52px] shrink-0 rounded-[10px] cursor-pointer select-none"
    style="background:#080a0d;box-shadow:inset 0 0 0 1px rgba(255,255,255,.06)"
    @pointerdown="onStripPointerDown"
  >
    <!-- The canvas carries its own radius instead of the strip clipping to it:
         the resize handles straddle the window edge, and at either extreme of
         the file that put half a handle outside a clipping parent. -->
    <canvas ref="canvas" class="absolute inset-0 w-full h-full rounded-[10px] pointer-events-none"></canvas>

    <!-- Dimmed regions outside the visible window -->
    <div class="absolute top-0 bottom-0 left-0 pointer-events-none" style="background:rgba(5,7,9,.65)" :style="{ width: windowLeftPct + '%' }"></div>
    <div class="absolute top-0 bottom-0 right-0 pointer-events-none" style="background:rgba(5,7,9,.65)" :style="{ width: (100 - windowLeftPct - windowWidthPct) + '%' }"></div>

    <!-- Draggable zoom window. The body pans the view; the edges resize it,
         which is the zoom. Neither is guessable from a plain translucent bar,
         so the handles carry a grip and both halves carry a tooltip. -->
    <div
      class="zoom-window absolute top-0 bottom-0 box-border cursor-grab active:cursor-grabbing"
      :style="{ left: windowLeftPct + '%', width: windowWidthPct + '%' }"
      title="Drag to scroll the waveform"
      @pointerdown="onWindowPointerDown"
    >
      <div
        class="ov-handle ov-handle--left absolute top-0 bottom-0 w-[14px] flex items-center justify-center cursor-ew-resize"
        title="Drag to zoom"
        @pointerdown="onLeftHandlePointerDown"
      >
        <span class="ov-grip"></span>
      </div>
      <div
        class="ov-handle ov-handle--right absolute top-0 bottom-0 w-[14px] flex items-center justify-center cursor-ew-resize"
        title="Drag to zoom"
        @pointerdown="onRightHandlePointerDown"
      >
        <span class="ov-grip"></span>
      </div>
    </div>

    <!-- Playhead -->
    <div class="absolute top-0 bottom-0 w-[2px] pointer-events-none" style="background:#ff5a4d" :style="{ left: playheadPct + '%' }"></div>
  </div>
</template>

<style scoped>
/* The strip's drags are the app's own; without this a finger on it scrolls or
   zooms the page and the browser cancels the pointer mid-drag. */
.ov-strip { touch-action: none; }
.ov-handle--left { left: -7px; }
.ov-handle--right { right: -7px; }
/* A 14 px handle is a mouse target. For a finger, widen the hit area (not the
   grip drawn inside it) and keep it centred on the window's edge. */
@media (pointer: coarse) {
  .ov-handle { width: 32px; }
  .ov-handle--left { left: -16px; }
  .ov-handle--right { right: -16px; }
}
.zoom-window {
  border: 1.5px solid rgba(126, 240, 255, 0.5);
  background: rgba(53, 211, 230, 0.07);
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.zoom-window:hover {
  background: rgba(53, 211, 230, 0.12);
  border-color: rgba(126, 240, 255, 0.95);
}

/* The grip is a slim pill with two ridges — small enough not to cover the
   waveform underneath, distinct enough to read as a control rather than an
   edge of the highlight. */
.ov-grip {
  width: 6px;
  height: 26px;
  border-radius: 3px;
  background: #cbf5fd;
  box-shadow:
    0 0 0 1px rgba(8, 22, 26, 0.55),
    0 1px 4px rgba(0, 0, 0, 0.5);
  background-image: linear-gradient(
    to right,
    transparent 1.5px,
    rgba(8, 22, 26, 0.45) 1.5px 2.5px,
    transparent 2.5px 3.5px,
    rgba(8, 22, 26, 0.45) 3.5px 4.5px,
    transparent 4.5px
  );
  transition: height 0.15s ease, background-color 0.15s ease;
}
.ov-handle:hover .ov-grip,
.ov-handle:active .ov-grip {
  height: 36px;
  background-color: #ffffff;
}
</style>
