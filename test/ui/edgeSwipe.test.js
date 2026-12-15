/**
 * A drag the OS took as the system Back (platform/edgeSwipe.js), and the
 * waveform's edge margin and inward edge grab that keep it from happening
 * (audio/viewGutter.js, audio/selectionDrag.js).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  nearScreenEdge, nearScreenEdgeOf, noteEdgeSwipeCancelled, clearEdgeSwipe, takeEdgeSwipe, EDGE_SWIPE_WINDOW_MS,
} from '../../src/platform/edgeSwipe.js'
import {
  fitPixelsPerSecond, scrollBounds, clampScroll, visibleSpan, resizeView, TOUCH_EDGE_GUTTER_PX,
} from '../../src/audio/viewGutter.js'
import { hitSelectionEdge } from '../../src/audio/selectionDrag.js'
import { TOUCH_EDGE_GRAB_PX, TOUCH_EDGE_INNER_GRAB_PX, edgeGrabOffset } from '../../src/audio/touchGestures.js'

// ── Cancelled edge drags ─────────────────────────────────────────────────────

test('a touch near either screen side counts, one in the middle does not', () => {
  assert.equal(nearScreenEdge(10, 400), true)
  assert.equal(nearScreenEdge(395, 400), true)
  assert.equal(nearScreenEdge(200, 400), false)
})

test('on a pinch-zoomed page the screen\'s sides are the visual viewport\'s', () => {
  // Zoomed in 2x and panned: the screen shows layout x 300–500.
  const win = { innerWidth: 200, visualViewport: { width: 200, offsetLeft: 300 } }
  assert.equal(nearScreenEdgeOf(310, win), true)
  assert.equal(nearScreenEdgeOf(495, win), true)
  assert.equal(nearScreenEdgeOf(400, win), false)
  assert.equal(nearScreenEdgeOf(10, { innerWidth: 400 }), true, 'no visualViewport: innerWidth')
})

test('a cancelled edge drag absorbs ONE Back, and only within the window', () => {
  clearEdgeSwipe()
  assert.equal(takeEdgeSwipe(1000), false)
  noteEdgeSwipeCancelled(1000)
  assert.equal(takeEdgeSwipe(1000 + 100), true)
  assert.equal(takeEdgeSwipe(1000 + 200), false, 'consumed')
  noteEdgeSwipeCancelled(5000)
  assert.equal(takeEdgeSwipe(5000 + EDGE_SWIPE_WINDOW_MS + 1), false, 'stale')
  noteEdgeSwipeCancelled(9000)
  clearEdgeSwipe() // the user touched something else
  assert.equal(takeEdgeSwipe(9001), false)
})

// ── Edge margin ──────────────────────────────────────────────────────────────

const W = 400
const DUR = 10
const G = TOUCH_EDGE_GUTTER_PX

test('with no margin (a mouse) the arithmetic is the old one', () => {
  assert.equal(fitPixelsPerSecond({ duration: DUR, widthPx: W }), W / DUR)
  const pps = 200
  const b = scrollBounds({ duration: DUR, widthPx: W, pps })
  assert.deepEqual(b, { min: 0, max: DUR - W / pps })
  // Fitted: nothing to scroll.
  assert.deepEqual(scrollBounds({ duration: DUR, widthPx: W, pps: W / DUR }), { min: 0, max: 0 })
})

test('a file longer than the canvas is wide in pixels still fits (no 1 px/s floor)', () => {
  // 45 min on a 1700 px waveform needs ~0.63 px/s. A floor of 1 left the
  // widest view at 1700 s, so zooming out stopped short of the whole file.
  const dur = 45 * 60
  const width = 1700
  const pps = fitPixelsPerSecond({ duration: dur, widthPx: width })
  assert.ok(pps < 1)
  assert.ok(Math.abs(width / pps - dur) < 1e-6, 'the whole file is in view')
  assert.deepEqual(scrollBounds({ duration: dur, widthPx: width, pps }), { min: 0, max: 0 })
  const span = visibleSpan({ scrollLeft: 0, widthPx: width, pps, duration: dur })
  assert.ok(Math.abs(span.end - dur) < 1e-6)
})

test('a long file fits with the touch edge margin too', () => {
  const dur = 45 * 60
  const width = 1700
  const pps = fitPixelsPerSecond({ duration: dur, widthPx: width, gutterPx: G })
  assert.ok(pps < 1)
  assert.ok(Math.abs((width - 2 * G) / pps - dur) < 1e-6, 'the whole file is in view')
  const b = scrollBounds({ duration: dur, widthPx: width, pps, gutterPx: G })
  assert.ok(Math.abs(b.max - b.min) < 1e-9, 'one scroll position')
  assert.ok(Math.abs((0 - b.min) * pps - G) < 1e-6, 'start drawn the margin in')
  assert.ok(Math.abs(width - (dur - b.min) * pps - G) < 1e-6, 'end drawn the margin in')
})

test('fitted with a margin, the file is drawn the margin in from both sides', () => {
  const pps = fitPixelsPerSecond({ duration: DUR, widthPx: W, gutterPx: G })
  assert.equal(pps, (W - 2 * G) / DUR)
  const b = scrollBounds({ duration: DUR, widthPx: W, pps, gutterPx: G })
  assert.ok(Math.abs(b.max - b.min) < 1e-9, 'one scroll position')
  const startPx = (0 - b.min) * pps
  const endPx = (DUR - b.min) * pps
  assert.ok(Math.abs(startPx - G) < 1e-6)
  assert.ok(Math.abs(W - endPx - G) < 1e-6)
})

test('zoomed in, the view scrolls until the end sits the margin in from the right', () => {
  const pps = 200
  const b = scrollBounds({ duration: DUR, widthPx: W, pps, gutterPx: G })
  assert.ok(Math.abs((0 - b.min) * pps - G) < 1e-9)
  assert.ok(Math.abs(W - (DUR - b.max) * pps - G) < 1e-9)
  assert.equal(clampScroll(-100, b), b.min)
  assert.equal(clampScroll(100, b), b.max)
})

test('just past the fitted zoom the view can still pan, so the scroll range is not empty', () => {
  // Copilot's case: 10 s in 400 px at 36 px/s (fitted is 31.2). The file alone
  // is narrower than the canvas, but with the margins there is room to pan.
  const b = scrollBounds({ duration: DUR, widthPx: W, pps: 36, gutterPx: G })
  assert.ok(Math.abs(b.min - (-G / 36)) < 1e-9)
  assert.ok(Math.abs(b.max - (DUR + G / 36 - W / 36)) < 1e-9)
  assert.ok(b.max - b.min > 1, 'over a second of travel for the scrollbar and overview')
})

test('the span on screen leaves out the margin, so the overview marks only what is shown', () => {
  const pps = 200
  const b = scrollBounds({ duration: DUR, widthPx: W, pps, gutterPx: G })
  // Scrolled to the end: the last (W − G) / pps seconds are on screen, not W / pps.
  const end = visibleSpan({ scrollLeft: b.max, widthPx: W, pps, duration: DUR })
  assert.equal(end.end, DUR)
  assert.ok(Math.abs((end.end - end.start) - (W - G) / pps) < 1e-9)
  // Scrolled to the start: the same at 0.
  const start = visibleSpan({ scrollLeft: b.min, widthPx: W, pps, duration: DUR })
  assert.equal(start.start, 0)
  assert.ok(Math.abs(start.end - (W - G) / pps) < 1e-9)
  // Mid-file, and with no margin anywhere, it is the whole view.
  assert.deepEqual(visibleSpan({ scrollLeft: 3, widthPx: W, pps, duration: DUR }), { start: 3, end: 3 + W / pps })
})

// ── Overview handle drags ────────────────────────────────────────────────────

function viewAt(pps, scrollLeft, gutterPx = G) {
  return { scrollLeft, pps, widthPx: W, duration: DUR, shown: visibleSpan({ scrollLeft, widthPx: W, pps, duration: DUR }), gutterPx }
}
// The window the overview would draw after the view a resize asks for.
function shownAfter({ pixelsPerSecond: pps, anchorTime, anchorPx }, gutterPx = G) {
  const b = scrollBounds({ duration: DUR, widthPx: W, pps, gutterPx })
  const s = clampScroll(anchorTime - anchorPx / pps, b)
  return visibleSpan({ scrollLeft: s, widthPx: W, pps, duration: DUR })
}
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps

test('a handle drag with no movement changes nothing, fitted with a margin', () => {
  const pps = fitPixelsPerSecond({ duration: DUR, widthPx: W, gutterPx: G })
  const v = viewAt(pps, -G / pps)
  for (const edge of ['left', 'right']) {
    const r = resizeView({ ...v, edge, newTime: edge === 'right' ? v.shown.end : v.shown.start })
    assert.ok(near(r.pixelsPerSecond, pps), `${edge}: zoom unchanged`)
    const after = shownAfter(r)
    assert.ok(near(after.start, 0) && near(after.end, DUR), `${edge}: window unchanged`)
  }
})

test('a handle moves its own edge to the finger and holds the other', () => {
  const pps = fitPixelsPerSecond({ duration: DUR, widthPx: W, gutterPx: G })
  const v = viewAt(pps, -G / pps)
  const right = shownAfter(resizeView({ ...v, edge: 'right', newTime: 6 }))
  assert.ok(near(right.start, 0) && near(right.end, 6), `right: ${right.start}–${right.end}`)
  const left = shownAfter(resizeView({ ...v, edge: 'left', newTime: 4 }))
  assert.ok(near(left.start, 4) && near(left.end, DUR), `left: ${left.start}–${left.end}`)
  // Zoomed in mid-file.
  const m = viewAt(200, 3)
  const r2 = shownAfter(resizeView({ ...m, edge: 'right', newTime: 4.5 }))
  assert.ok(near(r2.start, 3) && near(r2.end, 4.5))
  const l2 = shownAfter(resizeView({ ...m, edge: 'left', newTime: 2 }))
  assert.ok(near(l2.start, 2) && near(l2.end, 3 + W / 200))
})

test('with no margin the handles do the old arithmetic', () => {
  const m = viewAt(200, 3, 0)
  const r = resizeView({ ...m, edge: 'right', newTime: 4.5 })
  assert.deepEqual(r, { pixelsPerSecond: W / 1.5, anchorTime: 3, anchorPx: 0 })
  const l = resizeView({ ...m, edge: 'left', newTime: 2 })
  assert.ok(near(l.pixelsPerSecond, W / (3 + W / 200 - 2)) && l.anchorPx === W)
})

test('a canvas too narrow for the margin drops it', () => {
  assert.equal(fitPixelsPerSecond({ duration: DUR, widthPx: 2.5 * G, gutterPx: G }), 2.5 * G / DUR)
})

// ── Inward edge grab ─────────────────────────────────────────────────────────

const SEL = { start: 2, end: 5 } // 200 px and 500 px at 100 px/s
const touchHit = xPx => hitSelectionEdge({
  selection: SEL, xPx, scrollLeft: 0, pixelsPerSecond: 100,
  grabPx: TOUCH_EDGE_GRAB_PX, innerGrabPx: TOUCH_EDGE_INNER_GRAB_PX,
})

test('a finger takes an edge from further inside the selection than outside it', () => {
  assert.equal(touchHit(500 - TOUCH_EDGE_INNER_GRAB_PX), 'end')
  assert.equal(touchHit(500 + TOUCH_EDGE_GRAB_PX), 'end')
  assert.equal(touchHit(500 + TOUCH_EDGE_GRAB_PX + 1), null, 'the outer side is unchanged')
  assert.equal(touchHit(200 + TOUCH_EDGE_INNER_GRAB_PX), 'start')
  assert.equal(touchHit(200 - TOUCH_EDGE_GRAB_PX - 1), null)
  assert.equal(touchHit(350), null, 'the middle still starts a fresh selection')
})

test('on a short selection the inner reach shrinks to a third of it', () => {
  const sel = { start: 2, end: 2.6 } // 60 px wide
  const h = xPx => hitSelectionEdge({
    selection: sel, xPx, scrollLeft: 0, pixelsPerSecond: 100,
    grabPx: TOUCH_EDGE_GRAB_PX, innerGrabPx: TOUCH_EDGE_INNER_GRAB_PX,
  })
  // Inner reach 20 px (a third of 60), never under the outer 18.
  assert.equal(h(260 - 20), 'end')
  assert.equal(h(260 - 21), null)
  assert.equal(h(230), null, 'the middle of a short selection still starts a fresh one')
})

test('the drag keeps the finger\'s distance from the edge it grabbed', () => {
  assert.equal(edgeGrabOffset(SEL, 'end', 4.7), 5 - 4.7)
  assert.equal(edgeGrabOffset(SEL, 'start', 2.3), 2 - 2.3)
  assert.equal(edgeGrabOffset(SEL, null, 3), 0)
})
