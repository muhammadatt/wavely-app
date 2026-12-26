<script setup>
import { ref, reactive, watch, onMounted, onUnmounted, computed, nextTick, toRaw } from 'vue'
import { renderWaveform, renderSpectrogram, renderOverlay, RULER_GUTTER_HEIGHT } from '../audio/renderer.js'
import { createSpectrogramCache } from '../audio/spectrogramCache.js'
import { specFftSize, fracToHz, SPEC_BOOST_MAX_DB, SPEC_FLOOR_DB, SPEC_TOP_DB } from '../audio/dsp/spectrogram.js'
import { spectralTicks } from '../audio/spectralTicks.js'
import { audioKey } from '../audio/spectrogramTiles.js'
import {
  waveformView, spectralScale, spectralBoost, setWaveformView, setSpectralScale, setSpectralBoost, stepSpectralBoost,
} from '../ui/waveformView.js'
import { MAX_PIXELS_PER_SECOND } from '../audio/zoom.js'
import {
  VERTICAL_ZOOM_WHEEL_STEP_DB, VERTICAL_ZOOM_MIN, VERTICAL_ZOOM_MAX,
  clampVerticalZoom, stepVerticalZoom, isVerticallyZoomed, verticalZoomLabel,
} from '../audio/verticalZoom.js'
import { useEditorState } from '../composables/useEditorState.js'
import { useFormFactor } from '../composables/useFormFactor.js'
import { useCanvasRecovery } from '../composables/useCanvasRecovery.js'
import WaveformLoupe from './WaveformLoupe.vue'
import { snapTime, snapMarkerTime } from '../audio/snapping.js'
import { rangeAtTime } from '../audio/markers.js'
import { slicerPreview } from '../composables/slicerPreview.js'
import { silencePreview, silenceIndex, silences } from '../composables/silencePreview.js'
import { edgeSettings } from '../composables/edgeSettings.js'
import { hitSelectionEdge, selectionDragAnchor, playheadAfterEdgeAdjust } from '../audio/selectionDrag.js'
import {
  TOUCH_EDGE_GRAB_PX, TOUCH_EDGE_INNER_GRAB_PX, TOUCH_DRAG_THRESHOLD_PX, LONG_PRESS_MS,
  pinchSpan, pinchMidX, pinchView, scrollForAnchor, edgeGrabOffset,
} from '../audio/touchGestures.js'
import {
  TOUCH_EDGE_GUTTER_PX, fitPixelsPerSecond, scrollBounds, clampScroll as clampScrollTo,
  visibleSpan,
} from '../audio/viewGutter.js'
import { nearScreenEdgeOf, noteEdgeSwipeCancelled } from '../platform/edgeSwipe.js'

import {
  hitMarker, hitMarkerBody, inMarkerLane, isDropOut,
  BODY_DRAG_THRESHOLD_PX, TOUCH_MARKER_GRAB_PX, TOUCH_MARKER_LANE_PX,
} from '../audio/markerDrag.js'
import { renamingMarkerId, beginMarkerRename, endMarkerRename } from '../composables/markerInlineRename.js'

const {
  state, appState, peakCaches, peakCacheVersion, residentVersion, setSelection, setPlayhead, totalDuration,
  openContextMenu, setMarkerEdgeTime, setMarkerTime, renameMarkerById, deleteMarker, showToast,
} = useEditorState()

// Marker interaction. Tracked apart from the selection drag rather than
// folded into it: the two share no state — no anchor, no threshold — start in
// different parts of the canvas, and the one thing the selection drag must
// not gain is another mode to be in.
const hoverMarker = ref(null)
const draggingMarker = ref(null)
// Where a marker drag has reached, before it is committed on release. Held
// locally so the drag repaints at pointer rate without pushing an undo entry
// per frame — state.markers is written once, at the end.
const draggingMarkerTime = ref(0)
/** True while a marker drag is clear of the lane, i.e. about to be thrown away. */
const markerDragOut = ref(false)

/**
 * What the overlay draws: the committed markers, except that an edge being
 * dragged shows at the pointer.
 *
 * Re-sorted, because the renderer measures a point's label to the next marker
 * along and so assumes start order. Dragging a marker past its neighbour
 * breaks that for the one element the user is watching.
 */
const displayMarkers = computed(() => {
  const d = draggingMarker.value
  if (!d) return state.markers
  // ⚠ DRAGGED CLEAR OF THE LANE, IT VANISHES — the preview IS the feedback.
  // Releasing here removes it, and a destructive gesture with no warning is
  // not one worth having; dragging back brings it straight back.
  if (markerDragOut.value) return state.markers.filter(m => m.id !== d.id)
  return state.markers
    .map(m => {
      if (m.id !== d.id) return m
      const t = draggingMarkerTime.value
      if (m.end === null) return { ...m, start: t }
      // A range held by its span moves whole; `t` is its new start.
      if (d.edge === 'body') return { ...m, start: t, end: t + (m.end - m.start) }
      // Mirrors setMarkerEdge: an edge dragged past its partner swaps rather
      // than inverting the range.
      const other = d.edge === 'start' ? m.end : m.start
      return { ...m, start: Math.min(t, other), end: Math.max(t, other) }
    })
    .sort((a, b) => a.start - b.start)
})

const canvas = ref(null)
const overlayCanvas = ref(null)
const container = ref(null)
const scrollLeft = ref(0)
const pixelsPerSecond = ref(100)
const isSelecting = ref(false)
const selectionAnchor = ref(0)

// Where the pointer went down, and whether it has since travelled far enough to
// count as a drag rather than a click.
const selectionAnchorPx = ref(0)
const dragExceededThreshold = ref(false)

// A click is never perfectly still — a few pixels of travel between mousedown
// and mouseup is normal, and treating that as a drag left a sliver of a
// selection behind every attempt to just move the playhead. Everything
// downstream then acts on that sliver: Space plays the sliver instead of the
// file, the effect windows apply to it, and the trim operations light up. Below
// this many pixels the gesture is a click and the selection stays cleared.
const SELECTION_DRAG_THRESHOLD_PX = 4

// Set while the pointer is over one of the selection's edges, and while a drag
// that grabbed one is in flight. Drives the resize cursor — without it the edge
// is a hit target with nothing to say it is one, and the only way to discover
// the feature is to land on it by accident.
const hoverEdge = ref(null)
const draggingEdge = ref(null)
const containerWidth = ref(0)
// Whether the view is pinned to "whole file fits the viewport". Starts true so
// a freshly opened file shows end to end rather than the first few seconds at
// the default 100 px/s. It stays true until the user zooms in, and because it's
// a mode rather than a value it also survives the first-frame case where the
// canvas hasn't been laid out yet and the fit scale can't be computed.
const fitToWindow = ref(true)
// Vertical zoom (audio/verticalZoom.js): display only, kept per document with
// the rest of the view.
const verticalZoom = ref(VERTICAL_ZOOM_MIN)

// One step, shared by the zoom buttons and the keyboard shortcuts, so the three
// zoom entry points move at a predictable rate.
const ZOOM_STEP = 1.3
// The wheel is continuous, so it steps finer than a discrete button press.
const WHEEL_ZOOM_STEP = 1.1

// Dynamic minimum PPS: zoom out no further than the full waveform fitting the
// canvas. Uses containerWidth (which tracks canvas.clientWidth) so this matches
// the renderer exactly.
//
// Returns null when the floor is genuinely unknowable — no file, or the canvas
// hasn't been laid out yet. Callers must bail rather than clamp, since any
// stand-in value here silently becomes a real zoom limit.
function getMinPps() {
  return fitPixelsPerSecond({ duration: totalDuration.value, widthPx: containerWidth.value, gutterPx: gutterPx.value })
}

// The edge margin (audio/viewGutter.js): on a coarse pointer the timeline can
// scroll gutterPx past either end, and fitted it is drawn gutterPx in from
// each side, so its ends — and selection edges on them — sit outside Android's
// edge-swipe Back zone. A mouse has no such gesture: 0, the old arithmetic.
const gutterPx = ref(0)
let coarseQuery = null
function updateGutter() {
  gutterPx.value = coarseQuery?.matches ? TOUCH_EDGE_GUTTER_PX : 0
}
function onPointerKindChange() {
  updateGutter()
  drawAll()
}

function updateContainerWidth() {
  // canvas.clientWidth is the exact width the renderer draws into; the
  // container is only a fallback for the first tick, before layout settles.
  if (canvas.value && canvas.value.clientWidth > 0) {
    containerWidth.value = canvas.value.clientWidth
  } else if (container.value) {
    containerWidth.value = container.value.clientWidth
  }
}

// The range scrollLeft may take, seconds — negative with a margin (see above).
function bounds() {
  return scrollBounds({
    duration: totalDuration.value, widthPx: containerWidth.value,
    pps: pixelsPerSecond.value, gutterPx: gutterPx.value,
  })
}
function clampedScroll(value) {
  return clampScrollTo(value, bounds())
}

// Both inputs to getMinPps() move on their own: totalDuration changes on every
// cut/trim/paste, and containerWidth changes when the window resizes or the
// context panel opens. Either one moves the fit scale out from under a
// pixelsPerSecond that was correct when it was set, and the renderer draws
// totalDuration * pixelsPerSecond of content — too narrow for the viewport, or
// too wide for it.
//
// So "fully zoomed out" is tracked as a mode rather than inferred from the
// value. Cutting raises the fit scale and pasting lowers it; only a flag
// survives both. The floor still applies when not fitted, for the case where
// the viewport grows under a fixed zoom.
function applyZoomBounds() {
  const minPps = getMinPps()
  if (minPps === null) return
  if (fitToWindow.value) pixelsPerSecond.value = minPps
  else if (pixelsPerSecond.value < minPps) pixelsPerSecond.value = minPps
}

// Single entry point for every zoom change, so the fit flag can't be set in one
// path and missed in another. Returns whether the zoom was applied.
function setZoom(pps) {
  const minPps = getMinPps()
  // No measurable floor means no meaningful zoom — drop the request rather than
  // clamp against a guess. applyZoomBounds re-establishes the correct scale on
  // the next draw, once the canvas has a width.
  if (minPps === null) return false
  const clamped = Math.max(minPps, Math.min(MAX_PIXELS_PER_SECOND, pps))
  pixelsPerSecond.value = clamped
  // Relative epsilon: the floor is a float ratio, so zooming out to it rarely
  // lands on it exactly.
  fitToWindow.value = clamped <= minPps * 1.0001
  return true
}

// The spectral view (ui/waveformView.js): display only. Its tiles are made on
// a worker and each one that lands asks for a redraw, at most once a frame.
// Never in the phone layout: its switch and its Hz scale are not there, so a
// view chosen in the desktop layout on the same phone could not be left.
const { layout } = useFormFactor()
const spectral = computed(() => waveformView.value === 'spectral' && layout.value !== 'mobile')
let spectrogram = null
let tileFrame = 0
const spectralFailed = ref(false)
function onTileReady() {
  spectralFailed.value = !!spectrogram?.failed
  if (tileFrame) return
  tileFrame = requestAnimationFrame(() => {
    tileFrame = 0
    if (spectral.value) drawMain()
  })
}
function retrySpectral() {
  spectrogram?.retry()
  spectralFailed.value = false
  drawMain()
}
// A tile belongs to a file and a frequency axis (its family) and was made from
// the audio as it then was (the timeline, not the revision, which an undo
// followed by another edit reuses). After an edit the family's older tiles
// stay on screen until the new ones land.
const spectralFamily = computed(() => `${appState.activeDocumentId}|${spectralScale.value}`)
const spectralBase = computed(() => `${spectralFamily.value}|${audioKey(state.segments)}`)
// Tile columns per CSS pixel: 2 on a high-density screen, or the picture is
// drawn at half the screen's sharpness.
const tileDensity = () => ((window.devicePixelRatio || 1) >= 1.5 ? 2 : 1)

// What is under the pointer in the spectral view: frequency, level, time.
const readoutHz = hz => (hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`)
function readoutTime(seconds) {
  const ms = Math.round(seconds * 1000)
  const mins = Math.floor(ms / 60000)
  return `${mins}:${((ms - mins * 60000) / 1000).toFixed(3).padStart(6, '0')}`
}
const dbText = db => `${db.toFixed(0).replace('-', '−')} dB`
const spectralReadout = ref(null)
function updateSpectralReadout(x, y) {
  const file = state.currentFile
  if (!spectral.value || !file || !spectrogram || y < RULER_GUTTER_HEIGHT) { spectralReadout.value = null; return }
  const time = scrollLeft.value + x / pixelsPerSecond.value
  if (time < 0 || time >= totalDuration.value) { spectralReadout.value = null; return }
  const lanes = Math.min(file.channels ?? 1, 2)
  const laneHeight = (canvas.value.clientHeight - RULER_GUTTER_HEIGHT) / lanes
  const lane = Math.min(lanes - 1, Math.floor((y - RULER_GUTTER_HEIGHT) / laneHeight))
  const frac = 1 - ((y - RULER_GUTTER_HEIGHT) - lane * laneHeight) / laneHeight
  const db = spectrogram.levelAt(time, lane, frac)
  spectralReadout.value = {
    hz: readoutHz(fracToHz(spectralScale.value, file.sampleRate, frac)),
    // The tile's top byte is every level from its top up, as its bottom is
    // every level down from its floor.
    level: db === undefined ? ''
      : db === null ? `below ${dbText(SPEC_FLOOR_DB)}`
        : db >= SPEC_TOP_DB ? `${dbText(SPEC_TOP_DB)} or more`
          : dbText(db),
    time: readoutTime(time),
    channel: lanes > 1 ? (lane === 0 ? 'L' : 'R') : '',
  }
}

function drawSpectral(lanes) {
  spectrogram ??= createSpectrogramCache(onTileReady)
  const sampleRate = state.currentFile.sampleRate
  const density = tileDensity()
  const tiles = spectrogram.collect({
    family: spectralFamily.value,
    base: spectralBase.value,
    boost: spectralBoost.value,
    segments: toRaw(state.segments),
    sampleRate,
    channels: lanes,
    fftSize: specFftSize(sampleRate),
    scale: spectralScale.value,
    pixelsPerSecond: pixelsPerSecond.value * density,
    scrollLeft: scrollLeft.value,
    widthPx: containerWidth.value * density,
    totalDuration: totalDuration.value,
  })
  spectralFailed.value = spectrogram.failed
  return renderSpectrogram(canvas.value, {
    tiles,
    scrollLeft: scrollLeft.value,
    pixelsPerSecond: pixelsPerSecond.value,
    totalDuration: totalDuration.value,
    channelCount: lanes,
    topGutter: RULER_GUTTER_HEIGHT,
    gridFracs: spectralTicks(spectralScale.value, sampleRate, lanes).map(t => t.frac),
  })
}

function drawMain() {
  if (!canvas.value || !state.currentFile) return

  // Keep containerWidth in sync with the actual canvas size before any scroll/zoom calculation
  updateContainerWidth()
  applyZoomBounds()
  // Same staleness on the pan axis: a shorter timeline lowers the scroll range,
  // which can leave scrollLeft parked past the end of the audio.
  clampScroll()

  // Capped at 2: beyond stereo the lanes get too short to read anything from,
  // and the product's inputs are mono or stereo voice recordings.
  const lanes = Math.min(state.currentFile.channels ?? 1, 2)
  rulerStep = spectral.value ? drawSpectral(lanes) : renderWaveform(canvas.value, {
    segments: state.segments,
    peakCaches,
    sampleRate: state.currentFile.sampleRate,
    scrollLeft: scrollLeft.value,
    pixelsPerSecond: pixelsPerSecond.value,
    totalDuration: totalDuration.value,
    channelCount: lanes,
    topGutter: RULER_GUTTER_HEIGHT,
    verticalZoom: verticalZoom.value,
  })

  // Notify other components of view state. The zoom bounds travel with it so
  // the transport's slider can map its track onto the range that actually
  // exists for this file and viewport, rather than a hardcoded guess, and so
  // the overview's resize handles stop at the same ceiling the viewport
  // enforces. viewportWidthPx is sent raw: the overview used to recover it as
  // visibleDuration * pixelsPerSecond, which is the same number by a longer
  // route.
  const viewBounds = bounds()
  window.dispatchEvent(new CustomEvent('wavely:view-update', {
    detail: {
      // In the view's own coordinates, with its range: negative while the
      // touch edge margin before 0 s is in view (audio/viewGutter.js). The
      // scrollbar and overview send it back in the same coordinates.
      scrollLeft: scrollLeft.value,
      scrollMin: viewBounds.min,
      scrollMax: viewBounds.max,
      pixelsPerSecond: pixelsPerSecond.value,
      verticalZoom: verticalZoom.value,
      // For the scale beside the view: Hz marks instead of dB while spectral.
      spectral: spectral.value
        ? { scale: spectralScale.value, sampleRate: state.currentFile.sampleRate, lanes, topGutter: RULER_GUTTER_HEIGHT }
        : null,
      visibleDuration: containerWidth.value / pixelsPerSecond.value,
      // The part of the file actually on screen. With the touch edge margin in
      // view it is less than visibleDuration and offset from the mapped
      // scrollLeft, so the overview strip draws its window from this.
      visibleSpan: visibleSpan({
        scrollLeft: scrollLeft.value, widthPx: containerWidth.value,
        pps: pixelsPerSecond.value, duration: totalDuration.value,
      }),
      viewportWidthPx: containerWidth.value,
      minPixelsPerSecond: getMinPps(),
      maxPixelsPerSecond: MAX_PIXELS_PER_SECOND,
    },
  }))
}

function drawOverlay() {
  if (!overlayCanvas.value || !state.currentFile) return
  renderOverlay(overlayCanvas.value, {
    scrollLeft: scrollLeft.value,
    pixelsPerSecond: pixelsPerSecond.value,
    selection: state.selection,
    playhead: state.playhead,
    markers: displayMarkers.value,
    activeMarkerId: draggingMarker.value?.id ?? null,
    hoverMarkerId: hoverMarker.value?.id ?? null,
    hitLines: slicerPreview.active ? slicerPreview.cuts : [],
    shadeSpans: silencePreview.active ? silences.value : [],
    shadeActive: silenceIndex.value,
  })
}

function drawAll() {
  drawMain()
  drawOverlay()
}

// Convert pixel X to timeline seconds
function pxToTime(px) {
  return scrollLeft.value + px / pixelsPerSecond.value
}

// Where a selection edge at `time` lands with the user's snapping on
// (Edit > Selection Edges). `anchor` is the edge it is dragged from; without
// one this is a click, and the playhead is not a target: it would hold every
// click near it where it already is.
let rulerStep = 0
function snapped(time, anchor = null) {
  return snapTime(time, {
    settings: edgeSettings,
    pixelsPerSecond: pixelsPerSecond.value,
    rulerStep,
    playhead: state.isPlaying || anchor === null ? null : state.playhead,
    anchor,
    markers: state.markers,
    segments: state.segments,
    sampleRate: state.currentFile?.sampleRate ?? 0,
    duration: totalDuration.value,
  })
}

// Right-click opens the edit menu. It deliberately does not move the playhead
// or clear the selection — the menu's items act on whatever is already
// selected, so changing that out from under the click would be hostile.
function handleContextMenu(e) {
  e.preventDefault()
  // A touch long press opens the menu through its own timer (iOS never fires
  // contextmenu at all); Android's native one would open it a second time.
  if (lastPointerType === 'touch') return
  // On a flag it is that marker's menu; anywhere else, the edit menu.
  const rect = canvas.value.getBoundingClientRect()
  const flag = markerHandleAt(e.clientX - rect.left, e.clientY - rect.top)
  openContextMenu(e.clientX, e.clientY, { markerId: flag?.id ?? null })
}

/** The marker handle under a canvas point, for a mouse (lane and radius). */
function markerHandleAt(x, y) {
  if (!inMarkerLane(y, RULER_GUTTER_HEIGHT)) return null
  return hitMarker({
    markers: state.markers, xPx: x,
    scrollLeft: scrollLeft.value, pixelsPerSecond: pixelsPerSecond.value,
  })
}

// ── Renaming a marker on the waveform ───────────────────────────────────────
// A small field at the marker's flag, opened by a double click on the flag or
// "Rename" in its menu. The name is committed as one undo step on Enter or
// when the field loses focus; Escape leaves the name as it was.
const renameInput = ref(null)
const renameDraft = ref('')
const RENAME_FIELD_W = 170

const renameBox = computed(() => {
  const m = state.markers.find(k => k.id === renamingMarkerId.value)
  if (!m) return null
  const width = container.value?.clientWidth ?? 0
  const x = (m.start - scrollLeft.value) * pixelsPerSecond.value + 12
  // Kept on screen: a rename asked for from the menu may be for a flag at the
  // very edge of the view.
  return { id: m.id, left: Math.max(4, Math.min(x, width - RENAME_FIELD_W - 4)) }
})

watch(renamingMarkerId, async (id) => {
  const m = state.markers.find(k => k.id === id)
  if (!m) { if (id) endMarkerRename(); return }
  renameDraft.value = m.name ?? ''
  // Focused explicitly: `autofocus` is ignored on an element Vue inserts
  // later, and unfocused the first keystrokes go to the window's shortcuts.
  await nextTick()
  renameInput.value?.focus()
  renameInput.value?.select()
})

function commitMarkerRename() {
  const id = renamingMarkerId.value
  if (!id) return
  endMarkerRename()
  const m = state.markers.find(k => k.id === id)
  if (m && (m.name ?? '') !== renameDraft.value) renameMarkerById(id, renameDraft.value)
}

// ── Pointer routing ─────────────────────────────────────────────────────────
// One set of pointer handlers for mouse, pen and touch. Mouse and pen take the
// desktop path unchanged; a finger takes the touch path below. The pointer is
// captured on down, so moves and the release keep arriving here when the drag
// runs off the canvas — the job the window-level mouse listeners used to do.
let lastPointerType = 'mouse'

function handlePointerDown(e) {
  lastPointerType = e.pointerType
  try { canvas.value.setPointerCapture(e.pointerId) } catch { /* pointer already gone */ }
  if (e.pointerType === 'touch') { touchDown(e); return }
  handleMouseDown(e)
}

function handlePointerMove(e) {
  if (e.pointerType === 'touch') { touchMove(e); return }
  if (draggingMarker.value) handleMarkerMove(e)
  else if (isSelecting.value) handleMouseMove(e)
  else handleHover(e)
}

function handlePointerUp(e) {
  if (e.pointerType === 'touch') { touchUp(e, e.type === 'pointercancel'); return }
  // A cancelled drag abandons the marker where it was rather than committing
  // it wherever the pointer died: a cancel is not a drop.
  if (draggingMarker.value) handleMarkerUp(e.type === 'pointercancel')
  else if (isSelecting.value) handleMouseUp()
}

/**
 * Double click inside a range selects it, so it can be heard.
 *
 * ⚠ THE ONE WAY TO AUDITION A SLICE, and the reason this exists: a beat slicer
 * leaves dozens of ranges whose whole point is being listened to one at a
 * time, and hitting two boundaries by hand at a working zoom is not that.
 * Selecting is enough — Play already plays the selection (`playRange`), so
 * this needs no transport of its own.
 *
 * A double click outside every range is left alone: the first click of the
 * pair has already placed the playhead, which is what a double click on empty
 * waveform used to do and should keep doing.
 */
function handleDoubleClick(e) {
  if (!state.markers?.length) return
  const rect = canvas.value.getBoundingClientRect()
  const y = e.clientY - rect.top
  // The ruler gutter is the marker lane: a double click on a flag renames
  // that marker in place, and anywhere else in the lane does nothing.
  if (inMarkerLane(y, RULER_GUTTER_HEIGHT)) {
    const flag = markerHandleAt(e.clientX - rect.left, y)
    if (flag) beginMarkerRename(flag.id)
    return
  }
  const time = Math.max(0, Math.min(pxToTime(e.clientX - rect.left), totalDuration.value))
  const range = rangeAtTime(state.markers, time)
  if (!range) return
  setSelection(range.start, range.end)
}

function handleMarkerMove(e) {
  if (!draggingMarker.value) return
  const rect = canvas.value.getBoundingClientRect()
  const x = e.clientX - rect.left
  // Snapped live, not at the drop, so the flag shows where it will land —
  // the reach is 20 ms, far enough to see at a working zoom.
  const d = draggingMarker.value
  // ⚠ ONLY A HANDLE CAN BE THROWN OUT. A range held by its span is picked up
  // anywhere in the lane over it, and on a sliced loop the ranges cover the
  // whole file — so a press in the ruler dragged down into the waveform, the
  // way a selection is started, deleted a slice.
  markerDragOut.value = d.edge !== 'body' && isDropOut(e.clientY - rect.top, RULER_GUTTER_HEIGHT)
  let raw
  if (d.edge === 'body') {
    // ⚠ A RANGE HELD BY ITS SPAN MOVES WHOLE, AND ONLY ONCE THE POINTER HAS
    // REALLY MOVED. The lane over a range is also where you click to seek, so
    // a press that wobbles a pixel must stay a click (handleMarkerUp seeks).
    const left = isDropOut(e.clientY - rect.top, RULER_GUTTER_HEIGHT)
    if (!d.moved && Math.abs(x - d.x0) < BODY_DRAG_THRESHOLD_PX && !left) return
    d.moved = true
    // Carried out of the lane, the range goes back where it was: the drag is
    // called off, neither a delete nor a move. Back in the lane it follows
    // the pointer again.
    if (left) {
      draggingMarkerTime.value = d.at
      drawOverlay()
      return
    }
    // The range keeps its length, so its start stops where its end would
    // meet the end of the file.
    raw = Math.max(0, Math.min(pxToTime(x) - d.grabOffset, totalDuration.value - d.length))
  } else {
    raw = Math.max(0, Math.min(pxToTime(x), totalDuration.value))
  }
  const placed = snapMarkerTime(raw, {
    settings: edgeSettings,
    segments: state.segments,
    sampleRate: state.currentFile?.sampleRate ?? 0,
    duration: totalDuration.value,
  })
  // The snap comes after the bound above and can step past it: a range at
  // the very end snapped forward ran off the file.
  draggingMarkerTime.value = d.edge === 'body'
    ? Math.min(placed, Math.max(0, totalDuration.value - d.length))
    : placed
  drawOverlay()
}

function handleMarkerUp(cancelled = false) {
  const d = draggingMarker.value
  const out = markerDragOut.value
  draggingMarker.value = null
  markerDragOut.value = false
  if (!d) return
  // Thrown out of the lane: remove it. One undo step, as every marker edit is.
  if (out) {
    if (!cancelled) {
      deleteMarker(d.id)
      showToast('Marker removed')
    }
    drawOverlay()
    return
  }
  // Committed once, at the end of the gesture, so the drag is one undo step
  // and one snap rather than one of each per frame.
  //
  // ⚠ AND ONLY IF THE EDGE ACTUALLY MOVED. The drag begins on pointerdown,
  // so a plain CLICK on a flag — reading its time, or missing a neighbour —
  // arrives here having changed nothing, and committing it recorded an undo
  // step that does nothing. The history is capped at 50 and budgeted by
  // bytes, so those empty steps silently evict real work.
  if (!cancelled && draggingMarkerTime.value !== d.at) {
    if (d.edge === 'body') setMarkerTime(d.id, draggingMarkerTime.value)
    else setMarkerEdgeTime(d.id, d.edge, draggingMarkerTime.value)
  } else if (!cancelled && d.edge === 'body' && !d.moved && d.seek) {
    // A plain click in the lane over a range is still a seek, as it was
    // before a range could be picked up there.
    setPlayhead(d.clickTime)
    setSelection(d.clickTime, d.clickTime)
  }
  drawOverlay()
}

/**
 * Begin dragging what `grabbed` names — a handle, or a range by its span.
 * `x` is the pointer in canvas pixels. Shared by the mouse and touch paths.
 */
function beginMarkerDrag(grabbed, x, { seek = true } = {}) {
  const m = state.markers.find(k => k.id === grabbed.id)
  if (!m) return false
  if (grabbed.edge === 'body') {
    const clickTime = Math.max(0, Math.min(pxToTime(x), totalDuration.value))
    Object.assign(grabbed, {
      x0: x, moved: false, seek, clickTime: snapped(clickTime),
      grabOffset: clickTime - m.start, length: m.end - m.start,
    })
  }
  const at = grabbed.edge === 'end' ? m.end : m.start
  // `at` is where the edge (or, for a body drag, the start) began, kept so
  // the release can tell a drag from a click.
  draggingMarker.value = { ...grabbed, at }
  draggingMarkerTime.value = at
  return true
}

function handleMouseDown(e) {
  if (e.button !== 0) return
  const rect = canvas.value.getBoundingClientRect()
  const x = e.clientX - rect.left
  const y = e.clientY - rect.top

  // ⚠ THE RULER GUTTER IS THE MARKER LANE AND THE BODY IS THE SELECTION LANE,
  // split by y rather than by what is under the pointer. Below the gutter
  // every pointer event behaves exactly as it did before markers existed, so
  // a marker can never swallow a click meant to start a selection or grab a
  // selection edge.
  if (inMarkerLane(y, RULER_GUTTER_HEIGHT)) {
    const grabbed = hitMarker({
      markers: state.markers,
      xPx: x,
      scrollLeft: scrollLeft.value,
      pixelsPerSecond: pixelsPerSecond.value,
    })
      // A handle wins; failing that, the lane over a range picks the range
      // up whole.
      ?? hitMarkerBody({
        markers: state.markers, xPx: x,
        scrollLeft: scrollLeft.value, pixelsPerSecond: pixelsPerSecond.value,
      })
    // No window listeners: handlePointerDown has already captured the
    // pointer, so moves and the release arrive through handlePointerMove
    // and handlePointerUp even when the drag runs off the element.
    if (grabbed && beginMarkerDrag(grabbed, x)) return
  }
  // Clamped: with an edge margin (a touch laptop's mouse) the canvas extends
  // past the file's ends.
  const time = snapped(Math.max(0, Math.min(pxToTime(x), totalDuration.value)))

  // Grabbing an existing edge adjusts the selection instead of replacing it.
  // The opposite edge becomes the anchor, so from here the drag is the same
  // gesture as making a selection from scratch.
  const edge = hitSelectionEdge({
    selection: state.selection,
    xPx: x,
    scrollLeft: scrollLeft.value,
    pixelsPerSecond: pixelsPerSecond.value,
  })

  isSelecting.value = true
  selectionAnchorPx.value = x
  draggingEdge.value = edge

  if (edge) {
    selectionAnchor.value = selectionDragAnchor(state.selection, edge)
    // No threshold on an adjust: the selection already exists, so there is no
    // sliver to protect against, and a 3 px nudge of an edge is a legitimate
    // and common move.
    dragExceededThreshold.value = true
    edgeDragStart = state.selection?.start ?? null
  } else {
    selectionAnchor.value = time
    dragExceededThreshold.value = false
    setPlayhead(time)
    setSelection(time, time) // Clear / start fresh
  }
}

function handleMouseMove(e) {
  if (!isSelecting.value) return
  const rect = canvas.value.getBoundingClientRect()
  const x = e.clientX - rect.left

  // The threshold latches: once the gesture has been read as a drag it stays a
  // drag, so dragging out a selection and then pulling back to a two-pixel one
  // is still a selection. Only the opening move decides.
  if (!dragExceededThreshold.value) {
    if (Math.abs(x - selectionAnchorPx.value) < SELECTION_DRAG_THRESHOLD_PX) return
    dragExceededThreshold.value = true
  }

  const time = snapped(Math.max(0, Math.min(pxToTime(x), totalDuration.value)), selectionAnchor.value)

  setSelection(selectionAnchor.value, time)
  drawOverlay() // Peaks unchanged during selection drag — overlay only
}

function handleMouseUp() {
  if (isSelecting.value) endEdgeDrag()
  isSelecting.value = false
  draggingEdge.value = null
}

// Making a selection puts the playhead at its start; moving the start edge
// afterwards must take the playhead with it, or it is left behind where the
// old start was. It snaps on DROP, not during the drag: only the start the
// drag ends on matters (playheadAfterEdgeAdjust has the rules).
let edgeDragStart = null
function endEdgeDrag() {
  if (draggingEdge.value) {
    const to = playheadAfterEdgeAdjust(state.selection, edgeDragStart, state.isPlaying)
    if (to !== null) setPlayhead(to)
  }
  edgeDragStart = null
}

// ── Touch ───────────────────────────────────────────────────────────────────
// One finger: tap seeks (and clears the selection), drag selects — or adjusts
// an edge it started on — and a long press opens the edit menu. Two fingers:
// pinch zooms about their midpoint, and moving them together pans.
//
// Nothing commits on touch DOWN, unlike the mouse: seeking and clearing there
// would throw the selection away whenever a second finger arrived to pinch, or
// a long press meant to open the menu that acts on it. See touchGestures.js.
const touches = new Map() // pointerId → { x, y }, x relative to the canvas
// null | { kind: 'pending', id, x0, time, edge }
//      | { kind: 'select', id }
//      | { kind: 'pinch', startSpanPx, startPps, anchorTime }
//      | { kind: 'done' } — swallow the rest until every finger is up
let touchGesture = null
// The magnifier over a touch drag (WaveformLoupe): where the finger is, in the
// box, and the edge it is moving. Shown only while a finger selects.
const loupe = reactive({ active: false, x: 0, y: 0, time: 0, boxW: 0, boxH: 0 })
function showLoupe(p, time) {
  const box = container.value?.getBoundingClientRect()
  Object.assign(loupe, { active: true, x: p.x, y: p.y, time, boxW: box?.width ?? 0, boxH: box?.height ?? 0 })
}
function hideLoupe() {
  loupe.active = false
}
// The selection and playhead when the first finger went down, and whether it
// went down at the screen's side.
let touchBefore = null
// Puts back what a cancelled drag changed. The playhead only when the drag
// moved it (a new selection seeks to its start; an edge drag leaves it) and
// never while playing: playback owns it then, and the value saved at touch
// down is stale.
function restoreTouchBefore(movedPlayhead) {
  if (!touchBefore) return
  const sel = touchBefore.selection
  if (sel) setSelection(sel.start, sel.end)
  else setSelection(state.playhead, state.playhead)
  if (movedPlayhead && !state.isPlaying) setPlayhead(touchBefore.playhead)
  drawOverlay()
}
let longPressTimer = null
// Set when a long press opened the menu, until the finger lifts.
let longPressFired = false
let swallowTimer = null

// Lifting the finger after a long press still produces a compatibility
// mousedown and click, aimed at whatever is under the finger NOW — and the
// menu just opened there (on a short screen it flips up over the finger).
// Measured: lifting ran the item underneath, Split. So the first mousedown and
// click within a short window after that lift are swallowed before they reach
// anything.
const SWALLOW_MS = 400
function swallowGhostClick(e) {
  e.preventDefault()
  e.stopPropagation()
  if (e.type === 'click') stopSwallowing()
}
function startSwallowing() {
  stopSwallowing()
  window.addEventListener('mousedown', swallowGhostClick, true)
  window.addEventListener('click', swallowGhostClick, true)
  swallowTimer = setTimeout(stopSwallowing, SWALLOW_MS)
}
function stopSwallowing() {
  window.removeEventListener('mousedown', swallowGhostClick, true)
  window.removeEventListener('click', swallowGhostClick, true)
  if (swallowTimer) { clearTimeout(swallowTimer); swallowTimer = null }
}

function clearLongPress() {
  if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null }
}

function touchPoint(e) {
  const rect = canvas.value.getBoundingClientRect()
  return { x: e.clientX - rect.left, y: e.clientY - rect.top }
}

function touchDown(e) {
  touches.set(e.pointerId, touchPoint(e))

  if (touches.size === 1) {
    const { x } = touches.get(e.pointerId)
    const edge = hitSelectionEdge({
      selection: state.selection,
      xPx: x,
      scrollLeft: scrollLeft.value,
      pixelsPerSecond: pixelsPerSecond.value,
      grabPx: TOUCH_EDGE_GRAB_PX,
      innerGrabPx: TOUCH_EDGE_INNER_GRAB_PX,
    })
    // A flag under the finger: a drag moves it, a long press opens its menu.
    // A finger gets a wider, deeper target than the mouse (markerDrag.js).
    const { y } = touches.get(e.pointerId)
    const flag = y >= 0 && y <= TOUCH_MARKER_LANE_PX
      ? hitMarker({
          markers: state.markers, xPx: x, grabPx: TOUCH_MARKER_GRAB_PX,
          scrollLeft: scrollLeft.value, pixelsPerSecond: pixelsPerSecond.value,
        })
      : null
    touchGesture = {
      kind: 'pending',
      id: e.pointerId,
      flag,
      x0: x,
      time: snapped(Math.max(0, Math.min(pxToTime(x), totalDuration.value))),
      edge,
      // An edge can be taken from well inside the selection; the drag keeps
      // the finger's distance from it rather than jumping the edge under it.
      offset: edgeGrabOffset(state.selection, edge, pxToTime(x)),
    }
    // What a cancelled drag puts back (touchUp). Android cancels a touch
    // that started at the screen's side when it takes the swipe as Back.
    touchBefore = {
      selection: state.selection ? { start: state.selection.start, end: state.selection.end } : null,
      playhead: state.playhead,
      atScreenEdge: nearScreenEdgeOf(e.clientX),
    }
    const { clientX, clientY } = e
    longPressTimer = setTimeout(() => {
      longPressTimer = null
      if (touchGesture?.kind !== 'pending') return
      touchGesture = { kind: 'done' }
      longPressFired = true
      navigator.vibrate?.(10)
      openContextMenu(clientX, clientY, { markerId: flag?.id ?? null })
    }, LONG_PRESS_MS)
    return
  }

  if (touches.size === 2) {
    // A second finger turns whatever the first was doing into a pinch. A drag
    // already under way keeps the selection it made; a pending touch had not
    // committed anything, so there is nothing to undo.
    clearLongPress()
    hideLoupe()
    isSelecting.value = false
    draggingEdge.value = null
    // A marker drag commits only on release, and the pinch takes the gesture
    // over, so end it here uncommitted: left alone the marker stayed drawn
    // where the finger was, a place that was never saved.
    if (draggingMarker.value) handleMarkerUp(true)
    const [a, b] = [...touches.values()]
    const mid = pinchMidX(a, b)
    touchGesture = {
      kind: 'pinch',
      startSpanPx: pinchSpan(a, b),
      startPps: pixelsPerSecond.value,
      anchorTime: pxToTime(mid),
    }
  }
  // A third finger is ignored: the pinch keeps reading its first two.
}

function touchMove(e) {
  if (!touches.has(e.pointerId)) return
  const p = touchPoint(e)
  touches.set(e.pointerId, p)
  const g = touchGesture
  if (!g) return

  if (g.kind === 'pinch') {
    const [a, b] = [...touches.values()]
    const midPx = pinchMidX(a, b)
    const view = pinchView({ ...g, spanPx: pinchSpan(a, b), midPx })
    setZoom(view.pixelsPerSecond)
    // Re-solved against the zoom setZoom actually granted, so the anchor stays
    // under the fingers even when the pinch runs into a zoom bound.
    scrollLeft.value = clampedScroll(scrollForAnchor(g.anchorTime, midPx, pixelsPerSecond.value))
    drawAll()
    return
  }

  if (g.kind === 'pending' && e.pointerId === g.id) {
    if (Math.abs(p.x - g.x0) < TOUCH_DRAG_THRESHOLD_PX) return
    // Read as a drag: commit the way the mouse path does on down.
    clearLongPress()
    if (g.flag && beginMarkerDrag({ ...g.flag }, p.x)) {
      touchGesture = { kind: 'marker', id: g.id }
      handleMarkerMove(e)
      return
    }
    if (g.edge) {
      selectionAnchor.value = selectionDragAnchor(state.selection, g.edge)
      edgeDragStart = state.selection?.start ?? null
    } else {
      selectionAnchor.value = g.time
      setPlayhead(g.time)
    }
    draggingEdge.value = g.edge
    isSelecting.value = true
    touchGesture = { kind: 'select', id: g.id, offset: g.edge ? g.offset : 0, movedPlayhead: !g.edge }
  }

  if (touchGesture.kind === 'marker' && e.pointerId === touchGesture.id) {
    handleMarkerMove(e)
    showLoupe(p, draggingMarkerTime.value)
    return
  }

  if (touchGesture.kind === 'select' && e.pointerId === touchGesture.id) {
    const time = snapped(
      Math.max(0, Math.min(pxToTime(p.x) + touchGesture.offset, totalDuration.value)), selectionAnchor.value)
    setSelection(selectionAnchor.value, time)
    showLoupe(p, time)
    drawOverlay()
  }
}

function touchUp(e, cancelled) {
  if (!touches.delete(e.pointerId)) return
  const g = touchGesture

  // A tap: seek and clear, which is what a mouse click does on down. A
  // cancelled touch (the browser took it) commits nothing.
  if (g?.kind === 'pending' && e.pointerId === g.id) {
    clearLongPress()
    if (!cancelled) {
      setPlayhead(g.time)
      setSelection(g.time, g.time)
    }
    touchGesture = { kind: 'done' }
  } else if (g?.kind === 'select' && e.pointerId === g.id) {
    if (cancelled) {
      // The browser or the OS took the touch (on Android: an edge swipe read
      // as Back). Put the selection and playhead back as they were; the drag
      // so far was not the user's choice.
      restoreTouchBefore(g.movedPlayhead)
      edgeDragStart = null
    } else {
      endEdgeDrag()
    }
    touchGesture = { kind: 'done' }
  } else if (g?.kind === 'marker' && e.pointerId === g.id) {
    handleMarkerUp(cancelled)
    touchGesture = { kind: 'done' }
  } else if (g?.kind === 'pinch' && touches.size < 2) {
    // Lifting one finger of a pinch must not turn the other into a selection.
    touchGesture = { kind: 'done' }
  }

  // Tell the Back guard the Back that follows was not meant (platform/edgeSwipe.js).
  if (cancelled && touchBefore?.atScreenEdge && (g?.kind === 'pending' || g?.kind === 'select')) {
    noteEdgeSwipeCancelled()
  }

  if (touches.size === 0) {
    touchBefore = null
    clearLongPress()
    hideLoupe()
    if (longPressFired) { longPressFired = false; startSwallowing() }
    touchGesture = null
    isSelecting.value = false
    draggingEdge.value = null
  }
}

// Hover only — the drag itself is tracked on the window, so this fires between
// gestures. While a drag is in flight the cursor is held by draggingEdge, since
// the pointer routinely runs off the grabbed edge faster than the selection
// follows it.
function handleHover(e) {
  if (isSelecting.value || draggingMarker.value) return
  const rect = canvas.value.getBoundingClientRect()
  const x = e.clientX - rect.left
  const y = e.clientY - rect.top
  if (spectral.value && e.pointerType !== 'touch') updateSpectralReadout(x, y)

  const was = hoverMarker.value?.id ?? null
  // A handle, or failing that the range whose span the pointer is over in
  // the lane — the one a press here would pick up and move. Either lights
  // the marker, so what a drag will take hold of is shown before it starts.
  const at = {
    markers: state.markers, xPx: x,
    scrollLeft: scrollLeft.value, pixelsPerSecond: pixelsPerSecond.value,
  }
  hoverMarker.value = inMarkerLane(y, RULER_GUTTER_HEIGHT)
    ? (hitMarker(at) ?? hitMarkerBody(at))
    : null
  // A handle lights up under the pointer, so hovering repaints — but only
  // when it actually changed, or this redraws on every mousemove across the
  // whole canvas.
  if (was !== (hoverMarker.value?.id ?? null)) drawOverlay()

  // In the marker lane a selection edge is not grabbable, so it must not
  // offer its cursor either.
  hoverEdge.value = hoverMarker.value ? null : hitSelectionEdge({
    selection: state.selection,
    xPx: x,
    scrollLeft: scrollLeft.value,
    pixelsPerSecond: pixelsPerSecond.value,
  })
}

function handleHoverLeave() {
  spectralReadout.value = null
  hoverEdge.value = null
  if (hoverMarker.value) {
    hoverMarker.value = null
    drawOverlay()
  }
}

const cursorClass = computed(() => {
  if (draggingMarker.value || hoverMarker.value) return 'cursor-grab'
  return (draggingEdge.value || hoverEdge.value) ? 'cursor-ew-resize' : 'cursor-crosshair'
})

function setVerticalZoom(zoom) {
  const next = clampVerticalZoom(zoom)
  // The spectral view has no height to zoom.
  if (next === verticalZoom.value || spectral.value) return
  verticalZoom.value = next
  drawAll()
}
// Up / Down and Alt + wheel: the waveform's height, or the spectral view's
// brightness — the one vertical thing each view has to turn up.
const verticalZoomIn = () => (spectral.value ? stepSpectralBoost(1) : setVerticalZoom(stepVerticalZoom(verticalZoom.value, 1)))
const verticalZoomOut = () => (spectral.value ? stepSpectralBoost(-1) : setVerticalZoom(stepVerticalZoom(verticalZoom.value, -1)))
const verticalZoomReset = () => setVerticalZoom(VERTICAL_ZOOM_MIN)

function handleWheel(e) {
  e.preventDefault()

  // Alt + wheel → vertical zoom. Wheel up makes the waveform taller.
  if (e.altKey && e.deltaY !== 0) {
    if (spectral.value) { stepSpectralBoost(e.deltaY < 0 ? 1 : -1); return }
    setVerticalZoom(stepVerticalZoom(verticalZoom.value, e.deltaY < 0 ? 1 : -1, VERTICAL_ZOOM_WHEEL_STEP_DB))
    return
  }

  // Ctrl/Meta + wheel → zoom, anchored at the pointer. Plain wheel pans, which
  // is what a two-finger trackpad scroll — the most common gesture over this
  // surface — should do; it used to zoom instead.
  if ((e.ctrlKey || e.metaKey) && e.deltaY !== 0) {
    const zoomFactor = e.deltaY > 0 ? 1 / WHEEL_ZOOM_STEP : WHEEL_ZOOM_STEP
    const rect = canvas.value.getBoundingClientRect()

    // The pointer is the anchor here; every other zoom path uses the centre.
    zoomAt(pixelsPerSecond.value * zoomFactor, e.clientX - rect.left)
    drawAll()
    return
  }

  // Otherwise pan, taking whichever axis the device reports.
  const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY
  if (delta === 0) return
  scrollLeft.value = clampedScroll(scrollLeft.value + delta / pixelsPerSecond.value)
  drawAll()
}

function clampScroll() {
  scrollLeft.value = clampedScroll(scrollLeft.value)
}

// Zoom about a fixed point: whatever time sits under anchorPx stays under
// anchorPx afterwards. Without this the left edge is the implicit anchor, so
// zooming in walks the view toward the start of the file instead of magnifying
// what the user is looking at.
function zoomAt(pps, anchorPx) {
  const anchorTime = pxToTime(anchorPx)
  if (!setZoom(pps)) return
  scrollLeft.value = clampedScroll(anchorTime - anchorPx / pixelsPerSecond.value)
}

// Anchor for the zoom paths with no pointer position of their own — buttons,
// keyboard, and the transport slider.
//
// The selection is the anchor, not the playhead: click-to-seek moves the
// playhead on every click, so it tracks the last place the user clicked rather
// than what they're working on. A selection only exists after a deliberate drag
// (setSelection nulls itself when start === end), which makes it a real
// statement of intent.
//
// Anchoring on the midpoint of the *visible* part of the selection rather than
// its true midpoint covers the case where it runs past one or both edges: zoomed
// inside a long selection there is no visible midpoint to speak of, and a
// selection half off-screen would otherwise fall back to a centre that isn't
// inside it at all.
function zoomAnchorPx() {
  const center = containerWidth.value / 2
  const sel = state.selection
  if (!sel) return center

  const startPx = (sel.start - scrollLeft.value) * pixelsPerSecond.value
  const endPx = (sel.end - scrollLeft.value) * pixelsPerSecond.value
  if (endPx < 0 || startPx > containerWidth.value) return center

  return (Math.max(0, startPx) + Math.min(containerWidth.value, endPx)) / 2
}

// None of these clamp scroll themselves: drawMain re-establishes both bounds
// before rendering, so a clamp here would only be doing the same work twice.
function handleZoomIn() {
  zoomAt(pixelsPerSecond.value * ZOOM_STEP, zoomAnchorPx())
  drawAll()
}

function handleZoomOut() {
  zoomAt(pixelsPerSecond.value / ZOOM_STEP, zoomAnchorPx())
  drawAll()
}

function handleZoomSet(e) {
  zoomAt(e.detail.pixelsPerSecond, zoomAnchorPx())
  drawAll()
}

// Pan-only, from the scrollbar beneath the waveform. The scrollbar sends a
// position rather than a delta, so it can't accumulate drift over a long drag.
function handleScrollSet(e) {
  scrollLeft.value = clampedScroll(e.detail.scrollLeft)
  drawAll()
}

// Bring a moment into view (the Statistics window's "Go to"): centred when it
// is off screen, left alone when it already shows.
function handleRevealTime(e) {
  const { time } = e.detail
  const visible = containerWidth.value / pixelsPerSecond.value
  if (time >= scrollLeft.value && time <= scrollLeft.value + visible) return
  scrollLeft.value = clampedScroll(time - visible / 2)
  drawAll()
}

// Sets pan + zoom together (from the overview strip's drag/resize handles) so
// the two never briefly disagree — e.g. a stale scrollLeft clamped against
// the old pixelsPerSecond for one frame. setZoom has already run, so
// the scroll range reflects the new zoom. A resize sends an anchor (a time and
// the pixel it stays at) instead of a scroll, solved here against the zoom
// setZoom granted, so a zoom bound stops the dragged edge, not the held one.
function handleViewSet(e) {
  setZoom(e.detail.pixelsPerSecond)
  const { anchorTime, anchorPx } = e.detail
  scrollLeft.value = Number.isFinite(anchorTime) && Number.isFinite(anchorPx)
    ? clampedScroll(anchorTime - anchorPx / pixelsPerSecond.value)
    : clampedScroll(e.detail.scrollLeft)
  drawAll()
}

// Waveform content changed → redraw everything
watch(
  () => [state.segments, state.currentFile],
  () => drawAll(),
  { deep: true }
)

// ── Per-document view ───────────────────────────────────────────────────────
// Zoom and pan belong to the document being looked at, not to this component.
// Held here rather than on the document itself because they are properties of
// *this viewport* — its width decides what the numbers mean — and nothing
// outside the waveform reads them.
//
// Without this, switching tabs left the incoming document at whatever zoom the
// outgoing one had, and the refit below then threw that away too: every tab
// switch snapped back to the whole file, so a narrator comparing the same
// passage across two chapters had to re-zoom on every switch.
const viewByDoc = new Map()

function saveView(docId) {
  if (!docId) return
  viewByDoc.set(docId, {
    scrollLeft: scrollLeft.value,
    pixelsPerSecond: pixelsPerSecond.value,
    fitToWindow: fitToWindow.value,
    verticalZoom: verticalZoom.value,
  })
}

function fitView() {
  fitToWindow.value = true
  verticalZoom.value = VERTICAL_ZOOM_MIN
  // drawMain clamps it to the fitted range, which is one value (0, or −margin).
  scrollLeft.value = 0
}

function restoreView(docId) {
  const saved = viewByDoc.get(docId)
  // No saved view means a document opened while another was on screen — it has
  // never been laid out here, so it starts fitted like any freshly opened file.
  if (!saved) { fitView(); return }
  scrollLeft.value = saved.scrollLeft
  pixelsPerSecond.value = saved.pixelsPerSecond
  fitToWindow.value = saved.fitToWindow
  verticalZoom.value = saved.verticalZoom ?? VERTICAL_ZOOM_MIN
  // Both bounds are re-established by drawMain against the current width and
  // duration, so a view saved before a resize or an edit still lands legally.
}

// Documents that have been closed would otherwise sit here forever holding a
// view for an id that can never come back.
//
// The scan is unconditional. Comparing sizes first looked like a cheap way to
// skip it, but it only catches a net shrink: close one document and open
// another and the count is unchanged, so the closed one's entry survived every
// future prune. At these document counts the scan costs nothing.
function pruneViews() {
  const live = new Set(appState.documents.map(d => d.id))
  for (const id of viewByDoc.keys()) if (!live.has(id)) viewByDoc.delete(id)
}

let lastDocId = appState.activeDocumentId
let lastFile = state.currentFile

// Two different events arrive on this one watcher because they need opposite
// treatment and only their order distinguishes them: a *different document* is
// a view switch (save one, restore the other), while a *different file object
// on the same document* is a genuinely new recording, which refits.
//
// Deliberately not deep: loadFile replaces currentFile wholesale, while
// PresetsPanel mutates its channels/sampleRate in place after processing, and
// that shouldn't throw away the user's zoom.
watch(
  () => [appState.activeDocumentId, state.currentFile],
  ([docId, file]) => {
    if (docId !== lastDocId) {
      saveView(lastDocId)
      restoreView(docId)
      pruneViews()
    } else if (file !== lastFile) {
      fitView()
    }
    lastDocId = docId
    lastFile = file
    drawAll()
  },
  // Synchronous, because saving the outgoing view has to happen at the instant
  // the active document changes. On the default 'pre' flush this runs one
  // microtask later, by which time the segments watcher above has already
  // redrawn against the incoming document — and drawMain re-clamps zoom and
  // scroll as it draws, so what got saved was the new document's view, not the
  // one being left behind.
  { flush: 'sync' }
)

// Selection or playhead changed externally (e.g. toolbar operations, click-to-seek)
// → overlay only; peaks are unchanged
watch(() => state.selection, () => drawOverlay(), { deep: true })
watch(() => state.playhead, () => drawOverlay())

// Markers change from the panel, the keyboard, a label import and undo, none
// of which go through this component. Deep, because renaming one or dragging
// an edge replaces a field rather than the array.
watch(() => state.markers, () => drawOverlay(), { deep: true })

// The Beat Slicer's preview lines, which come and go with its panel.
watch(() => [slicerPreview.active, slicerPreview.cuts], () => drawOverlay())
watch(() => [silencePreview.active, silences.value, silenceIndex.value], () => drawOverlay())

// Peak cache updated → full redraw. Not drawMain alone: it re-establishes the
// zoom and scroll bounds, and a processed file that changed duration moves the
// fit scale, which would leave the overlay's selection and playhead painted at
// the previous scale.
watch(peakCacheVersion, () => drawAll())
// Zoomed in past the peak cache the waveform is drawn from samples, which may
// have been on disk: drawn again when they arrive. Once a frame at most (a
// long region loading brings in many chunks).
let residentRedraw = 0
watch(residentVersion, () => {
  if (residentRedraw) return
  residentRedraw = requestAnimationFrame(() => { residentRedraw = 0; drawAll() })
})
watch([spectral, spectralScale, spectralBoost], () => { spectralReadout.value = null; drawAll() })

// scrollLeft is always changed by an event handler that already calls drawAll(),
// so no separate watch is needed here.

// The window is not the only thing that resizes this canvas — opening or
// closing the context panel changes its width too, and without this the
// bitmap kept its old width and the waveform rendered stretched, with peaks
// no longer above the time grid they belong to.
//
// This also covers plain window resizes, so there is no window 'resize'
// listener: that fired a second, identical redraw for every window resize.
let resizeObserver = null

// Both canvases paint on demand, so a dropped GPU backing store would leave
// them blank until the next edit or tab switch.
useCanvasRecovery(() => [canvas.value, overlayCanvas.value], drawAll)

onMounted(() => {
  coarseQuery = window.matchMedia?.('(pointer: coarse)') ?? null
  updateGutter()
  coarseQuery?.addEventListener?.('change', onPointerKindChange)
  drawAll()
  if (typeof ResizeObserver !== 'undefined' && container.value) {
    resizeObserver = new ResizeObserver(() => drawAll())
    resizeObserver.observe(container.value)
  }
  window.addEventListener('wavely:zoom-in', handleZoomIn)
  window.addEventListener('wavely:zoom-out', handleZoomOut)
  window.addEventListener('wavely:zoom-set', handleZoomSet)
  window.addEventListener('wavely:vertical-zoom-in', verticalZoomIn)
  window.addEventListener('wavely:vertical-zoom-out', verticalZoomOut)
  window.addEventListener('wavely:view-set', handleViewSet)
  window.addEventListener('wavely:scroll-set', handleScrollSet)
  window.addEventListener('wavely:reveal-time', handleRevealTime)
})

onUnmounted(() => {
  cancelAnimationFrame(tileFrame)
  spectrogram?.dispose()
  spectrogram = null
  coarseQuery?.removeEventListener?.('change', onPointerKindChange)
  clearLongPress()
  stopSwallowing()
  resizeObserver?.disconnect()
  window.removeEventListener('wavely:zoom-in', handleZoomIn)
  window.removeEventListener('wavely:zoom-out', handleZoomOut)
  window.removeEventListener('wavely:zoom-set', handleZoomSet)
  window.removeEventListener('wavely:vertical-zoom-in', verticalZoomIn)
  window.removeEventListener('wavely:vertical-zoom-out', verticalZoomOut)
  window.removeEventListener('wavely:view-set', handleViewSet)
  window.removeEventListener('wavely:scroll-set', handleScrollSet)
  window.removeEventListener('wavely:reveal-time', handleRevealTime)
})
</script>

<template>
  <div
    ref="container"
    class="flex-1 relative overflow-hidden min-h-[120px] compact:min-h-[72px]"
    :class="cursorClass"
  >
    <div class="absolute inset-0">
      <!-- Both canvases are absolute inset-0 so they occupy the same compositing
           layer space. Main canvas draws waveform peaks; overlay canvas draws
           selection highlight + playhead. pointer-events-none lets mouse events
           fall through to the main canvas. -->
      <canvas
        ref="canvas"
        class="waveform-canvas absolute inset-0 w-full h-full"
        @pointerdown="handlePointerDown"
        @pointermove="handlePointerMove"
        @pointerup="handlePointerUp"
        @pointercancel="handlePointerUp"
        @pointerleave="handleHoverLeave"
        @wheel="handleWheel"
        @contextmenu="handleContextMenu"
        @dblclick="handleDoubleClick"
      ></canvas>
      <canvas
        ref="overlayCanvas"
        class="absolute inset-0 w-full h-full pointer-events-none"
      ></canvas>
      <input
        v-if="renameBox"
        ref="renameInput"
        v-model="renameDraft"
        class="marker-rename"
        :style="{ left: renameBox.left + 'px', top: (RULER_GUTTER_HEIGHT + 2) + 'px', width: RENAME_FIELD_W + 'px' }"
        placeholder="Name" aria-label="Marker name" spellcheck="false"
        @keydown.enter.prevent.stop="commitMarkerRename"
        @keydown.esc.prevent.stop="endMarkerRename"
        @keydown.stop
        @pointerdown.stop
        @blur="commitMarkerRename"
      >
      <!-- Vertical zoom. Not on a phone: no room, and pinch is the time zoom. -->
      <div v-if="state.currentFile" class="vz max-sm:hidden compact:hidden" :class="{ 'vz-on': spectral || isVerticallyZoomed(verticalZoom) }">
        <!-- LOG / LIN leads, so showing it grows the control to the LEFT and
             nothing right of it moves. -->
        <button
          v-if="spectral"
          type="button" class="vz-label" data-testid="spectral-scale"
          :title="spectralScale === 'log'
            ? 'Log frequency scale: more room for the low end. Click for linear.'
            : 'Linear frequency scale: more room for the top end. Click for log.'"
          @click="setSpectralScale(spectralScale === 'log' ? 'linear' : 'log')"
        >{{ spectralScale === 'log' ? 'LOG' : 'LIN' }}</button>
        <span v-if="spectral" class="vz-rule" aria-hidden="true"></span>
        <button
          type="button" class="vz-label" :class="{ 'vz-off': spectral }" data-testid="view-wave"
          title="Show the waveform" :aria-pressed="!spectral"
          @click="setWaveformView('wave')"
        >WAVE</button>
        <button
          type="button" class="vz-label" :class="{ 'vz-off': !spectral }" data-testid="view-spectral"
          title="Show frequencies over time: low at the bottom, brighter is louder" :aria-pressed="spectral"
          @click="setWaveformView('spectral')"
        >SPECTRAL</button>
        <span class="vz-rule" aria-hidden="true"></span>
        <!-- A FIXED-WIDTH group with the readout always in it, so − and + (and
             WAVE / SPECTRAL) never move under the pointer as the value changes
             or the view is switched. -->
        <span v-if="spectral" class="vz-adjust">
          <button
            type="button" class="vz-label vz-readout" :class="{ 'vz-off': spectralBoost <= 0 }" data-testid="spectral-boost-reset"
            :disabled="spectralBoost <= 0"
            title="Brightness: quiet sounds are drawn this much louder. Click for none."
            @click="setSpectralBoost(0)"
          >+{{ spectralBoost }} dB</button>
          <button
            type="button" class="vz-btn" data-testid="spectral-dimmer"
            :disabled="spectralBoost <= 0"
            title="Dimmer (Down)" aria-label="Dimmer"
            @click="stepSpectralBoost(-1)"
          >−</button>
          <button
            type="button" class="vz-btn" data-testid="spectral-brighter"
            :disabled="spectralBoost >= SPEC_BOOST_MAX_DB"
            title="Brighter: shows quieter sounds (Up, or Alt + wheel)" aria-label="Brighter"
            @click="stepSpectralBoost(1)"
          >+</button>
        </span>
        <span v-else class="vz-adjust">
          <button
            type="button" class="vz-label vz-readout" :class="{ 'vz-off': !isVerticallyZoomed(verticalZoom) }" data-testid="vzoom-reset"
            :disabled="!isVerticallyZoomed(verticalZoom)"
            title="Height zoom: the level that reaches the top edge. Click for true height."
            @click="verticalZoomReset"
          >{{ verticalZoomLabel(verticalZoom) }}</button>
          <button
            type="button" class="vz-btn" data-testid="vzoom-out"
            :disabled="verticalZoom <= VERTICAL_ZOOM_MIN"
            title="Shorter waveform (Down)" aria-label="Shorter waveform"
            @click="verticalZoomOut"
          >−</button>
          <button
            type="button" class="vz-btn" data-testid="vzoom-in"
            :disabled="verticalZoom >= VERTICAL_ZOOM_MAX"
            title="Taller waveform (Up, or Alt + wheel)" aria-label="Taller waveform"
            @click="verticalZoomIn"
          >+</button>
        </span>
      </div>
      <!-- What the colours mean. Brightness lowers the level the brightest colour stands for. -->
      <div
        v-if="spectral && state.currentFile" class="spec-key max-sm:hidden compact:hidden" data-testid="spectral-key"
        title="Colour is level: dark is quiet, bright is loud" aria-hidden="true"
      >
        <span>{{ SPEC_FLOOR_DB }}</span>
        <span class="spec-key-bar"></span>
        <span>{{ SPEC_TOP_DB - spectralBoost }} dB</span>
      </div>
      <div v-if="spectral && spectralReadout" class="spec-readout" data-testid="spectral-readout" aria-hidden="true">
        <span v-if="spectralReadout.channel" class="spec-dim">{{ spectralReadout.channel }}</span>
        <span>{{ spectralReadout.hz }}</span>
        <span v-if="spectralReadout.level">{{ spectralReadout.level }}</span>
        <span class="spec-dim">{{ spectralReadout.time }}</span>
      </div>
      <div v-if="spectral && spectralFailed" class="spec-failed" role="status" data-testid="spectral-failed">
        <span>The spectral view could not be drawn.</span>
        <button type="button" @click="retrySpectral">Try again</button>
        <button type="button" @click="setWaveformView('wave')">Show the waveform</button>
      </div>
      <WaveformLoupe
        v-if="loupe.active"
        :x="loupe.x"
        :y="loupe.y"
        :time="loupe.time"
        :pixels-per-second="pixelsPerSecond"
        :box-w="loupe.boxW"
        :box-h="loupe.boxH"
      />
    </div>
  </div>
</template>

<style scoped>
.marker-rename {
  position: absolute; z-index: 2; padding: 3px 7px; border-radius: 6px;
  background: #11161b; border: 1px solid rgba(255, 180, 84, .7);
  color: #eaf6f8; font: 500 11.5px Inter, system-ui, sans-serif; outline: none;
  box-shadow: 0 6px 18px rgba(0, 0, 0, .5);
}
.vz {
  position: absolute;
  right: 8px;
  bottom: 8px;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  /* Opaque: it sits on the audio, and a loud waveform showed through it. */
  background: #0a0d11;
  border: 1px solid rgba(255, 255, 255, 0.1);
  cursor: default;
}
.vz > * { opacity: 0.6; transition: opacity 0.12s; }
.vz:hover > *, .vz:focus-within > *, .vz-on > * { opacity: 1; }
.spec-key {
  position: absolute;
  top: 30px;
  right: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: #0a0d11;
  color: rgba(255, 255, 255, 0.6);
  font: 600 9.5px 'JetBrains Mono', monospace;
  cursor: default;
}
/* The tile palette's stops (audio/spectrogramCache.js). */
.spec-key-bar {
  width: 72px;
  height: 6px;
  border-radius: 3px;
  background: linear-gradient(90deg, #05080c 0%, #0c1c3e 20%, #0e6880 45%, #35d3e6 65%, #f0b03d 82%, #fff6dc 100%);
}
.spec-readout {
  position: absolute;
  top: 56px;
  right: 8px;
  display: flex;
  gap: 10px;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: #0a0d11;
  color: #7fe9f6;
  font: 600 10.5px 'JetBrains Mono', monospace;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
}
.spec-dim { color: rgba(255, 255, 255, 0.55); }
.spec-failed {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: #0a0d11;
  color: rgba(255, 255, 255, 0.85);
  font: 500 12.5px 'Inter', sans-serif;
  cursor: default;
}
.spec-failed button {
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #7fe9f6;
  font-weight: 600;
  cursor: pointer;
}
.spec-failed button:hover { background: rgba(255, 255, 255, 0.08); }
.vz-btn, .vz-label {
  height: 20px;
  border-radius: 5px;
  color: rgba(255, 255, 255, 0.8);
  font: 600 12px 'JetBrains Mono', monospace;
  cursor: pointer;
}
.vz-btn { width: 20px; line-height: 18px; }
.vz-label { padding: 0 6px; font-size: 10px; color: #7fe9f6; white-space: nowrap; }
.vz-btn:hover:not(:disabled), .vz-label:hover { background: rgba(255, 255, 255, 0.1); }
.vz-btn:disabled { opacity: 0.3; cursor: default; }
.vz-off { color: rgba(255, 255, 255, 0.45); }
.vz-adjust { display: inline-flex; align-items: center; width: 90px; }
.vz-readout { flex: 1; min-width: 0; text-align: center; font-variant-numeric: tabular-nums; }
.vz-readout:disabled { cursor: default; background: none; }
.vz-rule { width: 1px; height: 12px; margin: 0 2px; background: rgba(255, 255, 255, 0.14); }
/* Every touch gesture here is the app's own: without touch-action the browser
   claims a one-finger drag as a page scroll and a pinch as a page zoom, and
   cancels the pointer. The callout and user-select stop iOS from showing its
   long-press magnifier or callout over the canvas. */
.waveform-canvas {
  touch-action: none;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}
</style>
