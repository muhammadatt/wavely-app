/**
 * The spectral view's tiles: asked for by the drawing code, made on a worker,
 * kept as small canvases.
 *
 * One tile is in the worker at a time and the waiting list is rebuilt on every
 * draw (`collect`), so a zoom drag or a scroll never queues work for tiles
 * that have left the screen. Until a tile lands, tiles made at another zoom
 * are drawn stretched over its span, so zooming does not flash to black.
 */
import { SPEC_ROWS } from './dsp/spectrogram.js'
import {
  TILE_COLS, framesPerColumn, visibleTiles, tileSpan, frameStarts, gatherFrames,
} from './spectrogramTiles.js'

// ~260 kB a channel each: 25 MB of stereo tiles at most.
const MAX_TILES = 48

/** Dark to blue to teal to amber to near white. */
const STOPS = [
  [0, 5, 8, 12], [0.2, 12, 28, 62], [0.45, 14, 104, 128],
  [0.65, 53, 211, 230], [0.82, 240, 176, 61], [1, 255, 246, 220],
]
export function spectrogramPalette() {
  const lut = new Uint8Array(256 * 3)
  for (let i = 0; i < 256; i++) {
    const t = i / 255
    let s = 0
    while (s < STOPS.length - 2 && t > STOPS[s + 1][0]) s++
    const a = STOPS[s]
    const b = STOPS[s + 1]
    const u = Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0])))
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(a[c + 1] + (b[c + 1] - a[c + 1]) * u)
  }
  return lut
}

function toCanvas(bytes, lut) {
  const canvas = document.createElement('canvas')
  canvas.width = TILE_COLS
  canvas.height = SPEC_ROWS
  const ctx = canvas.getContext('2d')
  const image = ctx.createImageData(TILE_COLS, SPEC_ROWS)
  const px = image.data
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i] * 3
    px[i * 4] = lut[v]
    px[i * 4 + 1] = lut[v + 1]
    px[i * 4 + 2] = lut[v + 2]
    px[i * 4 + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

/**
 * @param {() => void} onReady called when a tile lands, to redraw
 */
export function createSpectrogramCache(onReady) {
  const lut = spectrogramPalette()
  const cache = new Map() // key → { base, start, end, canvases, used }
  let worker = null
  let inFlight = null
  let queue = []
  let nextId = 0
  let clock = 0
  let disposed = false

  function getWorker() {
    if (!worker) {
      worker = new Worker(new URL('../workers/spectrogramWorker.js', import.meta.url), { type: 'module' })
      worker.onmessage = onMessage
      worker.onerror = () => { inFlight = null }
    }
    return worker
  }

  function onMessage(e) {
    const job = inFlight
    if (!job || e.data.id !== job.id) return
    inFlight = null
    if (disposed) return
    if (e.data.tiles) {
      cache.set(job.key, {
        base: job.base, start: job.start, end: job.end, used: ++clock,
        canvases: e.data.tiles.map(bytes => toCanvas(bytes, lut)),
      })
      if (cache.size > MAX_TILES) {
        const oldest = [...cache.entries()].sort((a, b) => a[1].used - b[1].used)
        for (const [key] of oldest.slice(0, cache.size - MAX_TILES)) cache.delete(key)
      }
      onReady()
    }
    pump()
  }

  function pump() {
    if (inFlight || disposed) return
    const job = queue.shift()
    if (!job) return
    const { view } = job
    const starts = frameStarts(job.index, view.pixelsPerSecond, view.sampleRate, view.fftSize, job.framesPerCol)
    const frames = []
    for (let ch = 0; ch < view.channels; ch++) {
      frames.push(gatherFrames(view.segments, view.sampleRate, ch, starts, view.fftSize))
    }
    inFlight = { ...job, id: ++nextId }
    getWorker().postMessage({
      id: inFlight.id, frames, cols: TILE_COLS, framesPerCol: job.framesPerCol,
      fftSize: view.fftSize, sampleRate: view.sampleRate, scale: view.scale, rows: SPEC_ROWS,
    }, frames.map(f => f.buffer))
  }

  /**
   * What to draw for a view, back to front: `[{ start, end, canvases }]`.
   * Asks for whatever is missing.
   *
   * @param view `{ base, segments, sampleRate, channels, fftSize, scale,
   *   pixelsPerSecond, scrollLeft, widthPx, totalDuration }`. `base` names the
   *   audio and the frequency axis; tiles with another base are never drawn.
   */
  function collect(view) {
    const wanted = visibleTiles(view.scrollLeft, view.widthPx, view.pixelsPerSecond, view.totalDuration)
    const framesPerCol = framesPerColumn(view.pixelsPerSecond, view.sampleRate, view.fftSize)
    const fresh = []
    const missing = []
    queue = []
    for (const index of wanted) {
      const key = `${view.base}|${view.pixelsPerSecond}|${index}`
      const hit = cache.get(key)
      const span = tileSpan(index, view.pixelsPerSecond)
      if (hit) {
        hit.used = ++clock
        fresh.push(hit)
      } else {
        missing.push(span)
        if (inFlight?.key !== key) queue.push({ key, index, framesPerCol, view, base: view.base, ...span })
      }
    }
    const stale = []
    if (missing.length) {
      for (const tile of cache.values()) {
        if (tile.base !== view.base || fresh.includes(tile)) continue
        if (missing.some(m => tile.start < m.end && tile.end > m.start)) stale.push(tile)
      }
      // The widest (most zoomed-out) first, so a sharper stale tile sits on top.
      stale.sort((a, b) => (b.end - b.start) - (a.end - a.start))
    }
    pump()
    return [...stale, ...fresh]
  }

  function dispose() {
    disposed = true
    queue = []
    cache.clear()
    worker?.terminate()
    worker = null
  }

  return { collect, dispose }
}
