/**
 * The spectral view's tiles: asked for by the drawing code, made on a worker,
 * kept as bytes (for the pointer readout and the brightness) and as small
 * canvases (for drawing).
 *
 * One tile is in the worker at a time and the waiting list is rebuilt on every
 * draw (`collect`), so a zoom drag or a scroll never queues work for tiles
 * that have left the screen. Until a tile lands, older tiles of the same file
 * are drawn over its span — ones made at another zoom, stretched, and after an
 * edit the ones made from the audio as it was — so neither zooming nor editing
 * flashes to black.
 */
import { SPEC_ROWS, boostBytes, byteToDb } from './dsp/spectrogram.js'
import {
  TILE_COLS, framesPerColumn, visibleTiles, tileSpan, frameStarts, gatherFrames,
} from './spectrogramTiles.js'
import { withRegionAudio } from './regionAudio.js'

// ~330 kB a channel each (canvas + bytes): 42 MB of stereo tiles at most.
const MAX_TILES = 64
/** Tries per tile before the view says it could not be drawn. */
const MAX_ATTEMPTS = 2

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

function paint(canvas, bytes, lut, lift) {
  const ctx = canvas.getContext('2d')
  const image = ctx.createImageData(TILE_COLS, SPEC_ROWS)
  const px = image.data
  for (let i = 0; i < bytes.length; i++) {
    // The floor stays the floor: brightness lifts what was measured, not silence.
    const v = (bytes[i] === 0 ? 0 : Math.min(255, bytes[i] + lift)) * 3
    px[i * 4] = lut[v]
    px[i * 4 + 1] = lut[v + 1]
    px[i * 4 + 2] = lut[v + 2]
    px[i * 4 + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
}

function newCanvas() {
  const canvas = document.createElement('canvas')
  canvas.width = TILE_COLS
  canvas.height = SPEC_ROWS
  return canvas
}

/**
 * @param {() => void} onChange called when a tile lands or the view fails, to redraw
 */
export function createSpectrogramCache(onChange) {
  const lut = spectrogramPalette()
  const cache = new Map() // key → { family, base, start, end, bytes, canvases, boost, used }
  const attempts = new Map() // key → failed tries
  let worker = null
  let inFlight = null
  let queue = []
  let nextId = 0
  let clock = 0
  let disposed = false
  let failed = false
  let shown = [] // the up-to-date tiles of the last draw, for levelAt

  function getWorker() {
    if (!worker) {
      worker = new Worker(new URL('../workers/spectrogramWorker.js', import.meta.url), { type: 'module' })
      worker.onmessage = onMessage
      worker.onerror = () => {
        // A worker that threw may not answer again: start a new one.
        worker?.terminate()
        worker = null
        jobFailed()
      }
    }
    return worker
  }

  function jobFailed() {
    const job = inFlight
    inFlight = null
    if (!job || disposed) return
    const tries = (attempts.get(job.key) ?? 0) + 1
    attempts.set(job.key, tries)
    if (tries >= MAX_ATTEMPTS) {
      failed = true
      queue = []
      onChange()
      return
    }
    queue.unshift(job)
    pump()
  }

  function onMessage(e) {
    const job = inFlight
    if (!job || e.data.id !== job.id) return
    if (!e.data.tiles) { jobFailed(); return }
    inFlight = null
    if (disposed) return
    attempts.delete(job.key)
    cache.set(job.key, {
      family: job.family, base: job.base, start: job.start, end: job.end, used: ++clock,
      bytes: e.data.tiles, canvases: null, boost: null,
    })
    if (cache.size > MAX_TILES) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].used - b[1].used)
      for (const [key] of oldest.slice(0, cache.size - MAX_TILES)) cache.delete(key)
    }
    onChange()
    pump()
  }

  function pump() {
    if (inFlight || disposed || failed) return
    const job = queue.shift()
    if (!job) return
    const { view } = job
    const starts = frameStarts(job.index, view.pixelsPerSecond, view.sampleRate, view.fftSize, job.framesPerCol)
    const mine = inFlight = { ...job, id: ++nextId }
    const send = () => {
      // Dropped or replaced while its audio loaded.
      if (inFlight !== mine || disposed) return
      const frames = []
      for (let ch = 0; ch < view.channels; ch++) {
        frames.push(gatherFrames(view.segments, view.sampleRate, ch, starts, view.fftSize))
      }
      getWorker().postMessage({
        id: mine.id, frames, cols: TILE_COLS, framesPerCol: job.framesPerCol,
        fftSize: view.fftSize, sampleRate: view.sampleRate, scale: view.scale, rows: SPEC_ROWS,
      }, frames.map(f => f.buffer))
    }
    // A tile far from the playhead may be on disk: its frames are read once
    // they are in memory. In memory already, this runs `send` at once.
    let first = Infinity
    let last = -Infinity
    for (const at of starts) {
      if (at < first) first = at
      if (at > last) last = at
    }
    const waited = withRegionAudio(
      view.segments, first / view.sampleRate, (last + view.fftSize) / view.sampleRate, send, { why: 'spectrogram' })
    if (waited?.then) waited.catch(() => { if (inFlight === mine) jobFailed() })
  }

  /** The tile's canvases at this brightness, repainted when it changed. */
  function coloured(tile, boost) {
    if (tile.boost !== boost) {
      const lift = boostBytes(boost)
      tile.canvases ??= tile.bytes.map(newCanvas)
      tile.bytes.forEach((bytes, i) => paint(tile.canvases[i], bytes, lut, lift))
      tile.boost = boost
    }
    return tile
  }

  /**
   * What to draw for a view, back to front: `[{ start, end, canvases }]`.
   * Asks for whatever is missing.
   *
   * @param view `{ family, base, segments, sampleRate, channels, fftSize,
   *   scale, boost, pixelsPerSecond, scrollLeft, widthPx, totalDuration }`.
   *   `family` names the file and the frequency axis, `base` adds the audio as
   *   it is now. Only tiles of this base count as up to date; older tiles of
   *   the family stand in until they land. `pixelsPerSecond` and `widthPx` are
   *   in tile columns, which may be finer than CSS pixels.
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
        if (inFlight?.key !== key) {
          queue.push({ key, index, framesPerCol, view, family: view.family, base: view.base, ...span })
        }
      }
    }
    const stale = []
    if (missing.length) {
      for (const tile of cache.values()) {
        if (tile.family !== view.family || fresh.includes(tile)) continue
        if (missing.some(m => tile.start < m.end && tile.end > m.start)) stale.push(tile)
      }
      // The audio as it was under the audio as it is; within each, the widest
      // (most zoomed-out) first, so a sharper tile sits on top.
      stale.sort((a, b) =>
        ((a.base === view.base) - (b.base === view.base)) || ((b.end - b.start) - (a.end - a.start)))
    }
    shown = fresh
    pump()
    return [...stale, ...fresh].map(tile => coloured(tile, view.boost ?? 0))
  }

  /**
   * The level drawn at a moment and a height, in dB: null at the floor,
   * undefined where no up-to-date tile is on screen yet.
   * @param frac 0 = the bottom of the frequency axis, 1 = the top
   */
  function levelAt(time, channel, frac) {
    for (const tile of shown) {
      if (time < tile.start || time >= tile.end) continue
      const col = Math.min(TILE_COLS - 1, Math.floor(((time - tile.start) / (tile.end - tile.start)) * TILE_COLS))
      const row = Math.min(SPEC_ROWS - 1, Math.max(0, Math.floor((1 - frac) * SPEC_ROWS)))
      const bytes = tile.bytes[Math.min(channel, tile.bytes.length - 1)]
      return byteToDb(bytes[row * TILE_COLS + col])
    }
    return undefined
  }

  /** After a failure: try again from the next draw. */
  function retry() {
    failed = false
    attempts.clear()
  }

  function dispose() {
    disposed = true
    queue = []
    cache.clear()
    shown = []
    worker?.terminate()
    worker = null
  }

  return { collect, levelAt, retry, dispose, get failed() { return failed } }
}
