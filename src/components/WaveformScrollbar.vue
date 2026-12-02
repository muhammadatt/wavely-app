<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useEditorState } from '../composables/useEditorState.js'

/**
 * Horizontal scrollbar for the waveform viewport.
 *
 * Panning used to be reachable only from the overview strip above the waveform,
 * which is a long way from where the eye is once you're zoomed in on a word.
 * This is the ordinary control for the job, sitting directly under the canvas it
 * scrolls.
 *
 * "Auto resize" is the whole behaviour: the thumb is the visible window drawn to
 * scale, so it shrinks as the user zooms in and fills the track when the file
 * fits. Fully zoomed out there is nothing to scroll, so the thumb is hidden and
 * the track stays as an empty rail — the row keeps its height either way, so
 * zooming never shifts the waveform's box under the cursor.
 *
 * State flows the same way as the overview strip's: view geometry arrives on
 * wavely:view-update, and changes go back out on wavely:scroll-set for
 * WaveformArea to clamp and apply. This component never owns the scroll
 * position, so it cannot disagree with the viewport.
 */

// `collapse` (the phone): with nothing to scroll the rail collapses to nothing
// (no height, no border) rather than keeping its touch-sized height — an empty
// 22 px band under the waveform. It grows back once a pinch zooms in. The desktop keeps the rail's
// height so zooming never moves the waveform under the mouse.
const props = defineProps({ collapse: { type: Boolean, default: false } })

const { totalDuration } = useEditorState()

const track = ref(null)
const trackWidth = ref(0)
const scrollLeft = ref(0)
const visibleDuration = ref(0)
// The view's scroll range, from the view update. On a touch screen it runs
// past both ends of the file into the waveform's edge margin
// (audio/viewGutter.js), so it is NOT [0, duration − visible]: the thumb travels
// it, sized by the visible share of everything the view can show.
const scrollMin = ref(0)
const scrollMax = ref(0)
const isDragging = ref(false)

// Small enough to grab reliably at any zoom. Below this the thumb stops
// shrinking, so its width no longer maps linearly onto the visible fraction —
// the arithmetic below works in "free track" terms to stay exact regardless.
const MIN_THUMB_PX = 28

/** Seconds of scroll the view can travel across. */
const scrollSpan = computed(() => Math.max(0, scrollMax.value - scrollMin.value))

const scrollable = computed(() =>
  totalDuration.value > 0 && visibleDuration.value > 0 && scrollSpan.value > 1e-6
)

const thumbWidthPx = computed(() => {
  if (!scrollable.value || !trackWidth.value) return 0
  const frac = visibleDuration.value / (scrollSpan.value + visibleDuration.value)
  return Math.max(MIN_THUMB_PX, Math.min(trackWidth.value, trackWidth.value * frac))
})

/** Track pixels the thumb can travel across. */
const freeTrackPx = computed(() => Math.max(0, trackWidth.value - thumbWidthPx.value))

const thumbLeftPx = computed(() => {
  if (!scrollSpan.value || !freeTrackPx.value) return 0
  const ratio = Math.min(1, Math.max(0, (scrollLeft.value - scrollMin.value) / scrollSpan.value))
  return ratio * freeTrackPx.value
})

function emitScroll(seconds) {
  window.dispatchEvent(new CustomEvent('wavely:scroll-set', {
    detail: { scrollLeft: Math.max(scrollMin.value, Math.min(scrollMax.value, seconds)) },
  }))
}

/** Thumb pixel offset → timeline seconds, the inverse of thumbLeftPx. */
function pxToScroll(px) {
  if (!freeTrackPx.value) return scrollMin.value
  return scrollMin.value + (px / freeTrackPx.value) * scrollSpan.value
}

// ── Thumb drag ───────────────────────────────────────────────────────────────
let dragStartX = 0
let dragStartLeftPx = 0
// The pointer that started the drag. The listeners are on the window, so
// without this a second finger jumped the scroll position and lifting it ended
// the first finger's drag; now every other pointer is ignored until this one
// lifts.
let dragPointerId = null

// `startLeftPx` is where the thumb is being dragged *from*. It defaults to the
// thumb's current position, but a track click passes the position it just
// jumped to: the view update carrying that jump has not arrived yet, so reading
// thumbLeftPx here would anchor the drag to the pre-jump position and the thumb
// would snap back on the first pointer move.
function onThumbPointerDown(e, startLeftPx = thumbLeftPx.value) {
  if (e.button !== 0 || !scrollable.value || dragPointerId !== null) return
  e.preventDefault()
  e.stopPropagation()
  dragPointerId = e.pointerId
  isDragging.value = true
  dragStartX = e.clientX
  dragStartLeftPx = startLeftPx
  window.addEventListener('pointermove', onDragMove)
  window.addEventListener('pointerup', onDragUp)
  window.addEventListener('pointercancel', onDragUp)
}

function onDragMove(e) {
  if (!isDragging.value || e.pointerId !== dragPointerId) return
  emitScroll(pxToScroll(dragStartLeftPx + (e.clientX - dragStartX)))
}

function onDragUp(e) {
  if (e && e.pointerId !== dragPointerId) return
  dragPointerId = null
  isDragging.value = false
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', onDragUp)
  window.removeEventListener('pointercancel', onDragUp)
}

// Clicking the track centres the window on the click rather than paging toward
// it: at these zoom levels a page step can take several clicks to cross a long
// file, and the position clicked is where the user wants to be.
function onTrackPointerDown(e) {
  if (e.button !== 0 || !scrollable.value || !track.value || dragPointerId !== null) return
  const rect = track.value.getBoundingClientRect()
  const targetPx = Math.max(0, Math.min(
    freeTrackPx.value,
    e.clientX - rect.left - thumbWidthPx.value / 2
  ))
  emitScroll(pxToScroll(targetPx))
  // Continue as a drag from where it landed, so click-then-drag is one gesture.
  onThumbPointerDown(e, targetPx)
}

function handleViewUpdate(e) {
  scrollLeft.value = e.detail.scrollLeft
  visibleDuration.value = e.detail.visibleDuration
  scrollMin.value = Number.isFinite(e.detail.scrollMin) ? e.detail.scrollMin : 0
  scrollMax.value = Number.isFinite(e.detail.scrollMax)
    ? e.detail.scrollMax
    : Math.max(0, totalDuration.value - visibleDuration.value)
}

function measure() {
  if (track.value) trackWidth.value = track.value.clientWidth
}

let resizeObserver = null

onMounted(() => {
  measure()
  if (typeof ResizeObserver !== 'undefined' && track.value) {
    resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(track.value)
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
    ref="track"
    class="wf-track relative h-[11px] shrink-0 select-none border-t border-[rgba(255,255,255,.05)]"
    :class="[scrollable ? 'cursor-pointer' : '', { 'is-collapsed': props.collapse && !scrollable }]"
    style="background:rgba(255,255,255,.02)"
    @pointerdown="onTrackPointerDown"
  >
    <div
      v-if="scrollable"
      class="wf-thumb absolute top-[2px] bottom-[2px] rounded-full"
      :class="{ 'wf-thumb-active': isDragging }"
      :style="{ left: `${thumbLeftPx}px`, width: `${thumbWidthPx}px` }"
      :title="`Drag to scroll — showing ${Math.min(100, Math.round((visibleDuration / totalDuration) * 100))}% of the file`"
      @pointerdown="onThumbPointerDown"
    ></div>
  </div>
</template>

<style scoped>
.wf-track { touch-action: none; }
/* An 11 px bar is too thin to land a finger on. */
@media (pointer: coarse) {
  .wf-track { height: 22px; }
}
.wf-track.is-collapsed { height: 0; border-top-width: 0; }
.wf-thumb {
  background: rgba(126, 240, 255, 0.28);
  transition: background-color 0.15s ease;
  cursor: grab;
}
.wf-thumb:hover {
  background: rgba(126, 240, 255, 0.5);
}
.wf-thumb-active,
.wf-thumb:active {
  background: rgba(126, 240, 255, 0.72);
  cursor: grabbing;
}
</style>
