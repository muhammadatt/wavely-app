import { getSegmentDuration } from './operations.js'
import { forEachRun, isSilence, samplesResident, sourceInfo, sourceSamples, wantSamples } from './sources.js'

/**
 * Waveform Canvas Renderer
 *
 * Draws waveform peaks, selection overlay, and playhead onto a canvas.
 * Handles devicePixelRatio for retina displays.
 */

const CUT_OFF_RIM = 'rgba(255, 255, 255, 0.7)'
const WAVEFORM_FILL = '#5df0b0'
// Selection reads by dimming everything outside it rather than by tinting the
// inside. A 7% cyan wash over a bright waveform on near-black was close to
// invisible; veiling the unselected audio gives the contrast instead.
const SELECTION_COLOR = 'rgba(53, 211, 230, 0.10)'
const SELECTION_BORDER_COLOR = 'rgba(126, 240, 255, 0.9)'
const UNSELECTED_VEIL_COLOR = 'rgba(5, 7, 9, 0.55)'
// The edge margin outside the file (touch screens, audio/viewGutter.js).
const OUTSIDE_FILE_FILL = 'rgba(0, 0, 0, 0.35)'
const PLAYHEAD_COLOR = '#ff5a4d'
const ZERO_LINE_COLOR = 'rgba(255, 255, 255, 0.07)'
const LANE_DIVIDER_COLOR = 'rgba(255, 255, 255, 0.14)'
// Clears the ruler labels, which sit on a 13px baseline in a 10px font. Callers
// that want a ruler-safe waveform pass this as topGutter, so the two stay tied
// together rather than drifting apart in separate files.
export const RULER_GUTTER_HEIGHT = 18

// Markers are amber: neither the selection (cyan) nor the playhead (red). A
// boundary the user placed is a third kind of thing from "what is selected"
// and "where playback is".
const MARKER_COLOR = '#ffb454'
const MARKER_HAIRLINE_COLOR = 'rgba(255, 180, 84, 0.38)'
const MARKER_LABEL_COLOR = 'rgba(255, 214, 160, 0.95)'
/** The Beat Slicer's preview lines: white, so they are not mistaken for markers. */
const SHADE_FILL = 'rgba(255, 132, 102, 0.16)'
const SHADE_EDGE = 'rgba(255, 132, 102, 0.55)'
const SHADE_ACTIVE_FILL = 'rgba(255, 132, 102, 0.34)'
const SHADE_ACTIVE_EDGE = 'rgba(255, 160, 136, 0.95)'
const HIT_LINE_COLOR = 'rgba(255, 255, 255, 0.55)'
// A range's two handles are told apart by colour, as Cool Edit's are: "one
// yellow and one blue" (manual p. 89). Here the end takes the cooler amber so
// the pair still reads as one object rather than two unrelated marks.
const RANGE_START_COLOR = '#ffb454'
const RANGE_END_COLOR = '#ffd79a'
const RANGE_FILL_COLOR = 'rgba(255, 180, 84, 0.08)'

/** Flag width in the gutter, either side of the marker's own line. */
const MARKER_FLAG_HALF_W = 5
/** The mark where two ranges meet: a small notch at the foot of the gutter. */
const CUT_NOTCH_HALF_W = 4
const CUT_NOTCH_H = 5
/** Below this much clear space to the next marker, a name is not drawn. */
const MARKER_LABEL_MIN_PX = 34
/** How far under the gutter the name's baseline sits. */
const MARKER_LABEL_DROP = 9
/** Backing so a name stays legible over the waveform it is printed on. */
const MARKER_LABEL_PLATE_COLOR = 'rgba(10, 13, 17, 0.72)'
const LANE_LABEL_COLOR = 'rgba(255, 255, 255, 0.38)'
// Stereo is the case worth labelling; anything wider falls back to numbers.
const LANE_LABELS = ['L', 'R']

/**
 * Compute peaks for a segment for each pixel column.
 *
 * The peak cache is precomputed once at a fixed resolution (samplesPerPx)
 * for cheap full-file/overview rendering. It's coarser than what's needed
 * once the user zooms in past that resolution — reading it at that point
 * just stretches the same low-res buckets across pixels, which reads as
 * blocky rather than a true sample-accurate close-up. So: read peaks
 * straight from the decoded AudioBuffer whenever the current zoom asks for
 * more detail than the cache has (samplesPerPx below the cache's own), and
 * fall back to the cache otherwise — the visible sample range at that point
 * is small enough that scanning it directly every frame is still cheap.
 */
function getSegmentPeaksForRange(segment, peakCaches, startPx, endPx, samplesPerPx, sampleRate, channelIndex = 0) {
  if (isSilence(segment)) {
    // Silence — return flat line
    const count = endPx - startPx
    const result = []
    for (let i = 0; i < count; i++) {
      result.push({ min: 0, max: 0 })
    }
    return result
  }

  const bufferId = segment.sourceBufferId
  const cache = peakCaches.get(bufferId)
  const sourceStartSample = Math.floor(segment.sourceStart * sampleRate)

  // A buffer can hold fewer channels than the timeline has lanes — a
  // server-processed mono result dropped into a stereo file, say. Fall back to
  // its last channel so that segment still draws in both lanes rather than
  // vanishing from the right one.
  const bufferCh = Math.min(channelIndex, sourceInfo(bufferId).channels - 1)

  // Closer in than the cache resolves, the samples themselves are read. They
  // may be on disk (a view scrolled far from the playhead): the cache is drawn
  // meanwhile, blocky, and the samples are asked for — the view draws again
  // when they are in (the store's 'loaded' event).
  const wantsRaw = !cache || samplesPerPx < cache.samplesPerPx
  let useRaw = wantsRaw
  if (wantsRaw && cache && endPx > startPx) {
    const base = Math.max(0, sourceStartSample + Math.floor(startPx * samplesPerPx))
    const top = sourceStartSample + Math.floor(endPx * samplesPerPx) + 1
    if (!samplesResident(bufferId, base, top)) {
      wantSamples(bufferId, base, top)
      useRaw = false
    }
  }
  if (useRaw) {
    // Only the samples these columns cover: a source is stored in chunks, and
    // a zoomed-in view spans a sliver of one (or the join of two).
    const totalSamples = sourceInfo(bufferId).length
    const base = Math.max(0, sourceStartSample + Math.floor(startPx * samplesPerPx))
    const top = Math.max(sourceStartSample + Math.floor((endPx - 1) * samplesPerPx) + 1, sourceStartSample + Math.floor(endPx * samplesPerPx))
    const channelData = endPx > startPx ? sourceSamples(bufferId, bufferCh, base, top) : new Float32Array(0)
    const result = []
    for (let px = startPx; px < endPx; px++) {
      const sampleStart = sourceStartSample + Math.floor(px * samplesPerPx)
      // Always cover at least one raw sample, even when samplesPerPx < 1
      // (multiple pixels per sample, at the very deepest zoom).
      const sampleEnd = Math.max(sampleStart + 1, sourceStartSample + Math.floor((px + 1) * samplesPerPx))

      let min = Number.POSITIVE_INFINITY
      let max = Number.NEGATIVE_INFINITY
      let hasData = false
      const s0 = Math.max(0, sampleStart)
      const s1 = Math.min(totalSamples, sampleEnd)
      for (let j = s0; j < s1; j++) {
        const v = channelData[j - base]
        if (v < min) min = v
        if (v > max) max = v
        hasData = true
      }

      result.push(hasData ? { min, max } : { min: 0, max: 0 })
    }
    return result
  }

  const result = []
  const cachePeaks = cache.channels[Math.min(channelIndex, cache.channels.length - 1)]

  for (let px = startPx; px < endPx; px++) {
    // px is the pixel offset within the segment — use it directly to map to
    // the correct source samples.  The old code subtracted startPx, which
    // always reset to 0 and caused the waveform to render from the segment
    // start regardless of scroll position.
    const sampleStart = sourceStartSample + Math.floor(px * samplesPerPx)
    const sampleEnd = sourceStartSample + Math.floor((px + 1) * samplesPerPx)

    // Map to peak cache indices
    const cacheSPP = cache.samplesPerPx
    const cacheStart = Math.floor(sampleStart / cacheSPP)
    const cacheEnd = Math.ceil(sampleEnd / cacheSPP)

    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    let hasData = false
    for (let ci = cacheStart; ci < cacheEnd && ci * 2 + 1 < cachePeaks.length; ci++) {
      if (ci < 0) continue
      const cMin = cachePeaks[ci * 2]
      const cMax = cachePeaks[ci * 2 + 1]
      if (cMin < min) min = cMin
      if (cMax > max) max = cMax
      hasData = true
    }

    if (!hasData) {
      result.push({ min: 0, max: 0 })
    } else {
      result.push({ min, max })
    }
  }

  return result
}

/**
 * Main render function — draws waveform peaks only.
 * Selection and playhead are handled separately by renderOverlay().
 *
 * @param {HTMLCanvasElement} canvas
 * @param {Object} options
 * @param {Array} options.segments
 * @param {Map} options.peakCaches
 * @param {number} options.sampleRate
 * @param {number} options.scrollLeft - horizontal scroll in seconds
 * @param {number} options.pixelsPerSecond - zoom level
 * @param {number} options.totalDuration
 */
export function renderWaveform(canvas, options) {
  const {
    segments,
    peakCaches: peakCacheMap,
    sampleRate,
    scrollLeft = 0,
    pixelsPerSecond = 100,
    totalDuration = 0,
    // Lanes to draw. Defaults to 1 so the overview strip and any other caller
    // keeps its single-lane look without opting in.
    channelCount = 1,
    // Height reserved above the lanes for the ruler labels. The waveform is
    // drawn after the grid, so at full scale its fill painted straight over the
    // timestamps; the lanes now start below them instead. Defaults to 0 to
    // leave the short overview strip at its full height.
    topGutter = 0,
    // The overview strip is for navigation, not measurement — the main canvas
    // carries the ruler, and repeating it in a strip a few pixels tall reads as
    // clutter.
    showTimeGrid = true,
    // Vertical zoom (audio/verticalZoom.js): the waveform is drawn this many
    // times taller and cut off at its lane's edges.
    verticalZoom = 1,
  } = options

  const dpr = window.devicePixelRatio || 1
  const logicalWidth = canvas.clientWidth
  const logicalHeight = canvas.clientHeight

  // Set canvas actual size for retina
  canvas.width = logicalWidth * dpr
  canvas.height = logicalHeight * dpr

  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)

  // Clear
  ctx.clearRect(0, 0, logicalWidth, logicalHeight)

  // Each channel gets an equal horizontal band, so a stereo file reads as two
  // stacked lanes sharing one time axis.
  const lanes = Math.max(1, channelCount)
  const laneTop = Math.min(topGutter, logicalHeight)
  const laneHeight = (logicalHeight - laneTop) / lanes
  const laneCenterY = i => laneTop + laneHeight * i + laneHeight / 2
  const fullScale = laneHeight / 2 - 2 // Leave 2px padding
  const amplitude = fullScale * verticalZoom
  // Zoomed, a peak is held at the lane's edge rather than drawn into the next
  // lane or over the ruler.
  const laneY = (centerY, v) => centerY + Math.max(-fullScale, Math.min(fullScale, v * amplitude))

  // Time grid — drawn first so the waveform fill paints over it, matching
  // the reference design's layering (grid behind the waveform, inside the
  // same box, rather than a separate ruler strip above it). Spans the full
  // height: the time axis is shared by every lane.
  const rulerStep = showTimeGrid
    ? drawTimeGrid(ctx, logicalWidth, logicalHeight, scrollLeft, pixelsPerSecond, totalDuration)
    : 0

  // The edge margin past either end of the file (audio/viewGutter.js: touch
  // screens only, so a selection edge at the file's end is not in Android's
  // edge-swipe Back zone). Shaded so the file's ends read as ends. Never drawn
  // with no margin: the view then never shows time outside the file.
  if (totalDuration > 0) {
    ctx.fillStyle = OUTSIDE_FILE_FILL
    const startPx = -scrollLeft * pixelsPerSecond
    const endPx = (totalDuration - scrollLeft) * pixelsPerSecond
    if (startPx > 0.5) ctx.fillRect(0, 0, Math.min(startPx, logicalWidth), logicalHeight)
    if (endPx < logicalWidth - 0.5) ctx.fillRect(Math.max(0, endPx), 0, logicalWidth - Math.max(0, endPx), logicalHeight)
  }

  // Zero line per lane
  ctx.strokeStyle = ZERO_LINE_COLOR
  ctx.lineWidth = 1
  for (let i = 0; i < lanes; i++) {
    ctx.beginPath()
    ctx.moveTo(0, laneCenterY(i))
    ctx.lineTo(logicalWidth, laneCenterY(i))
    ctx.stroke()
  }

  // Divider between lanes, brighter than the zero lines so the split between
  // channels doesn't read as another zero crossing.
  if (lanes > 1) {
    ctx.strokeStyle = LANE_DIVIDER_COLOR
    for (let i = 1; i < lanes; i++) {
      ctx.beginPath()
      ctx.moveTo(0, laneTop + laneHeight * i)
      ctx.lineTo(logicalWidth, laneTop + laneHeight * i)
      ctx.stroke()
    }
  }

  if (segments.length === 0 || !sampleRate) return rulerStep

  const samplesPerPx = sampleRate / pixelsPerSecond

  // Draw waveform for each segment
  for (const seg of segments) {
    const dur = getSegmentDuration(seg)
    const segStartPx = (seg.outputStart - scrollLeft) * pixelsPerSecond
    const segWidthPx = dur * pixelsPerSecond

    // Skip segments not visible
    if (segStartPx + segWidthPx < 0 || segStartPx > logicalWidth) continue

    const visibleStartPx = Math.max(0, segStartPx)
    const visibleEndPx = Math.min(logicalWidth, segStartPx + segWidthPx)

    const offsetInSegStartPx = visibleStartPx - segStartPx
    const offsetInSegEndPx = visibleEndPx - segStartPx

    for (let lane = 0; lane < lanes; lane++) {
      const peaks = getSegmentPeaksForRange(
        seg, peakCacheMap,
        Math.floor(offsetInSegStartPx),
        Math.ceil(offsetInSegEndPx),
        samplesPerPx, sampleRate, lane
      )

      if (peaks.length === 0) continue

      const centerY = laneCenterY(lane)

      // Filled body — solid, opaque, mid-tone
      ctx.beginPath()
      for (let i = 0; i < peaks.length; i++) {
        const x = visibleStartPx + i
        const yTop = laneY(centerY, peaks[i].max)
        if (i === 0) ctx.moveTo(x, yTop)
        else ctx.lineTo(x, yTop)
      }
      // Run the last column out to the segment's end, a hair into the next one:
      // the points alone stop a pixel short, which left a dark line at every
      // join and drew a segment narrower than a pixel as nothing.
      const last = peaks[peaks.length - 1]
      const xEnd = Math.min(logicalWidth, Math.max(visibleStartPx + peaks.length - 1, visibleEndPx + 0.5))
      ctx.lineTo(xEnd, laneY(centerY, last.max))
      ctx.lineTo(xEnd, laneY(centerY, last.min))
      for (let i = peaks.length - 1; i >= 0; i--) {
        const x = visibleStartPx + i
        const yBottom = laneY(centerY, peaks[i].min)
        ctx.lineTo(x, yBottom)
      }
      ctx.closePath()
      ctx.fillStyle = WAVEFORM_FILL
      ctx.fill()

      // Zoomed: a pale rim on the lane's edge wherever the waveform runs past
      // it, so a cut-off peak is not read as the audio's real top.
      if (verticalZoom > 1) {
        ctx.fillStyle = CUT_OFF_RIM
        for (const [edge, pick, y] of [[-1, 'min', centerY - fullScale], [1, 'max', centerY + fullScale - 2]]) {
          let from = -1
          for (let i = 0; i <= peaks.length; i++) {
            const over = i < peaks.length && peaks[i][pick] * amplitude * edge > fullScale
            if (over && from < 0) from = i
            else if (!over && from >= 0) { ctx.fillRect(visibleStartPx + from, y, i - from, 2); from = -1 }
          }
        }
      }
    }
  }

  // Lane labels last, so they sit above the waveform fill rather than under it.
  if (lanes > 1) drawLaneLabels(ctx, lanes, laneTop, laneHeight)

  return rulerStep
}

/**
 * The spectral view: the same box, ruler and lanes as renderWaveform, with a
 * spectrogram in each lane where the waveform would be.
 *
 * @param {Object} options
 * @param {Array} options.tiles `[{ start, end, canvases }]` in seconds, back
 *   to front (audio/spectrogramCache.js). A tile is stretched over its span, so
 *   one made at another zoom still lands on the right audio.
 * @param {number[]} options.gridFracs where to rule faint frequency lines,
 *   0 = a lane's bottom, 1 = its top
 */
export function renderSpectrogram(canvas, options) {
  const {
    tiles = [], scrollLeft = 0, pixelsPerSecond = 100, totalDuration = 0,
    channelCount = 1, topGutter = 0, gridFracs = [],
  } = options
  const dpr = window.devicePixelRatio || 1
  const logicalWidth = canvas.clientWidth
  const logicalHeight = canvas.clientHeight
  canvas.width = logicalWidth * dpr
  canvas.height = logicalHeight * dpr
  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, logicalWidth, logicalHeight)

  const lanes = Math.max(1, channelCount)
  const laneTop = Math.min(topGutter, logicalHeight)
  const laneHeight = (logicalHeight - laneTop) / lanes

  const rulerStep = drawTimeGrid(ctx, logicalWidth, logicalHeight, scrollLeft, pixelsPerSecond, totalDuration)

  const fileStartPx = Math.max(0, -scrollLeft * pixelsPerSecond)
  const fileEndPx = Math.min(logicalWidth, (totalDuration - scrollLeft) * pixelsPerSecond)
  if (fileEndPx > fileStartPx) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(fileStartPx, laneTop, fileEndPx - fileStartPx, logicalHeight - laneTop)
    ctx.clip()
    ctx.fillStyle = '#05080c'
    ctx.fillRect(fileStartPx, laneTop, fileEndPx - fileStartPx, logicalHeight - laneTop)
    ctx.imageSmoothingEnabled = true
    for (const tile of tiles) {
      const x = (tile.start - scrollLeft) * pixelsPerSecond
      const w = (tile.end - tile.start) * pixelsPerSecond
      if (x + w < 0 || x > logicalWidth) continue
      for (let lane = 0; lane < lanes; lane++) {
        const image = tile.canvases[Math.min(lane, tile.canvases.length - 1)]
        // A hair wider than its span, so no seam shows between two tiles.
        ctx.drawImage(image, x, laneTop + laneHeight * lane, w + 0.5, laneHeight)
      }
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.07)'
    for (let lane = 0; lane < lanes; lane++) {
      for (const frac of gridFracs) {
        ctx.fillRect(fileStartPx, Math.round(laneTop + laneHeight * (lane + 1 - frac)), fileEndPx - fileStartPx, 1)
      }
    }
    ctx.restore()
  }

  if (totalDuration > 0) {
    ctx.fillStyle = OUTSIDE_FILE_FILL
    const startPx = -scrollLeft * pixelsPerSecond
    const endPx = (totalDuration - scrollLeft) * pixelsPerSecond
    if (startPx > 0.5) ctx.fillRect(0, 0, Math.min(startPx, logicalWidth), logicalHeight)
    if (endPx < logicalWidth - 0.5) ctx.fillRect(Math.max(0, endPx), 0, logicalWidth - Math.max(0, endPx), logicalHeight)
  }

  if (lanes > 1) {
    ctx.strokeStyle = LANE_DIVIDER_COLOR
    ctx.lineWidth = 1
    for (let i = 1; i < lanes; i++) {
      ctx.beginPath()
      ctx.moveTo(0, laneTop + laneHeight * i)
      ctx.lineTo(logicalWidth, laneTop + laneHeight * i)
      ctx.stroke()
    }
    drawLaneLabels(ctx, lanes, laneTop, laneHeight)
  }
  return rulerStep
}

/**
 * Small L / R tag in the bottom-left of each lane. Bottom rather than top so it
 * never collides with the time-grid labels, which sit along the top edge.
 */
function drawLaneLabels(ctx, lanes, laneTop, laneHeight) {
  ctx.font = "700 9px 'JetBrains Mono', monospace"
  ctx.textAlign = 'left'
  ctx.fillStyle = LANE_LABEL_COLOR
  for (let i = 0; i < lanes; i++) {
    const label = lanes === 2 ? LANE_LABELS[i] : String(i + 1)
    ctx.fillText(label, 5, laneTop + laneHeight * (i + 1) - 5)
  }
}

/**
 * Overlay render function — draws selection highlight and playhead only.
 * Call this independently to update transient state without re-rendering peaks.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {Object} options
 * @param {number} options.scrollLeft - horizontal scroll in seconds
 * @param {number} options.pixelsPerSecond - zoom level
 * @param {Object|null} options.selection - { start, end } in seconds
 * @param {number} options.playhead - playhead position in seconds
 */
export function renderOverlay(canvas, options) {
  const {
    scrollLeft = 0,
    pixelsPerSecond = 100,
    selection = null,
    playhead = 0,
    markers = [],
    activeMarkerId = null,
    hoverMarkerId = null,
    hitLines = [],
    shadeSpans = [],
    shadeActive = -1,
  } = options

  const dpr = window.devicePixelRatio || 1
  const logicalWidth = canvas.clientWidth
  const logicalHeight = canvas.clientHeight

  canvas.width = logicalWidth * dpr
  canvas.height = logicalHeight * dpr

  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, logicalWidth, logicalHeight)

  // Draw selection overlay
  if (selection) {
    const selStartPx = (selection.start - scrollLeft) * pixelsPerSecond
    const selEndPx = (selection.end - scrollLeft) * pixelsPerSecond
    const selWidth = selEndPx - selStartPx

    if (selEndPx > 0 && selStartPx < logicalWidth) {
      // Veil the audio on either side, then lift the selection itself.
      ctx.fillStyle = UNSELECTED_VEIL_COLOR
      if (selStartPx > 0) ctx.fillRect(0, 0, Math.min(selStartPx, logicalWidth), logicalHeight)
      if (selEndPx < logicalWidth) ctx.fillRect(selEndPx, 0, logicalWidth - selEndPx, logicalHeight)

      ctx.fillStyle = SELECTION_COLOR
      ctx.fillRect(selStartPx, 0, selWidth, logicalHeight)

      // Solid edges, not dashed — a dashed boundary reads as provisional, and
      // these are the handles the user is about to cut on.
      ctx.strokeStyle = SELECTION_BORDER_COLOR
      ctx.lineWidth = 1.5

      ctx.beginPath()
      ctx.moveTo(selStartPx, 0)
      ctx.lineTo(selStartPx, logicalHeight)
      ctx.stroke()

      ctx.beginPath()
      ctx.moveTo(selEndPx, 0)
      ctx.lineTo(selEndPx, logicalHeight)
      ctx.stroke()
    }
  }

  // Remove Silences' preview: what Delete WOULD take. A coral wash with a
  // dashed edge — provisional, as the slicer's lines are — in the body only.
  // The one Hear is playing is stronger.
  if (shadeSpans?.length) {
    ctx.save()
    ctx.setLineDash([3, 3])
    ctx.lineWidth = 1
    shadeSpans.forEach((span, i) => {
      const x0 = Math.round(timeX(span.start, scrollLeft, pixelsPerSecond))
      const x1 = Math.round(timeX(span.end, scrollLeft, pixelsPerSecond))
      if (x1 < 0 || x0 > logicalWidth) return
      const on = i === shadeActive
      ctx.fillStyle = on ? SHADE_ACTIVE_FILL : SHADE_FILL
      // At least 2 px, so a short silence in a long file is still a mark.
      ctx.fillRect(x0, RULER_GUTTER_HEIGHT, Math.max(2, x1 - x0), logicalHeight - RULER_GUTTER_HEIGHT)
      ctx.strokeStyle = on ? SHADE_ACTIVE_EDGE : SHADE_EDGE
      ctx.beginPath()
      for (const x of [x0 + 0.5, x1 - 0.5]) {
        ctx.moveTo(x, RULER_GUTTER_HEIGHT)
        ctx.lineTo(x, logicalHeight)
      }
      if (x1 - x0 > 2) ctx.stroke()
    })
    ctx.restore()
  }

  // The Beat Slicer's preview: where a slice WOULD cut. Dashed and in the
  // body only — a dashed line reads as provisional, which is what these are,
  // and keeping them out of the gutter leaves the marker flags to the markers.
  if (hitLines?.length) {
    ctx.save()
    ctx.strokeStyle = HIT_LINE_COLOR
    ctx.lineWidth = 1
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    for (const t of hitLines) {
      const x = Math.round(timeX(t, scrollLeft, pixelsPerSecond)) + 0.5
      if (x < 0 || x > logicalWidth) continue
      ctx.moveTo(x, RULER_GUTTER_HEIGHT)
      ctx.lineTo(x, logicalHeight)
    }
    ctx.stroke()
    ctx.restore()
  }

  // Markers sit between the selection and the playhead in draw order: over
  // the selection veil, so a marked boundary stays visible inside a
  // selection, and under the playhead, which is never hidden by one.
  drawMarkers(ctx, {
    markers, scrollLeft, pixelsPerSecond, logicalWidth, logicalHeight,
    activeMarkerId, hoverMarkerId,
  })

  // Draw playhead
  const playheadPx = (playhead - scrollLeft) * pixelsPerSecond
  if (playheadPx >= 0 && playheadPx <= logicalWidth) {
    ctx.strokeStyle = PLAYHEAD_COLOR
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(playheadPx, 0)
    ctx.lineTo(playheadPx, logicalHeight)
    ctx.stroke()

    // Playhead triangle head
    ctx.fillStyle = PLAYHEAD_COLOR
    ctx.beginPath()
    ctx.moveTo(playheadPx - 6, 0)
    ctx.lineTo(playheadPx + 6, 0)
    ctx.lineTo(playheadPx, 8)
    ctx.closePath()
    ctx.fill()
  }
}


/** x for a time, in logical pixels. */
const timeX = (t, scrollLeft, pixelsPerSecond) => (t - scrollLeft) * pixelsPerSecond

/**
 * Points and ranges.
 *
 * A point is one flag on one hairline. A range is a tinted band between two
 * flags — the band is what makes it read as a piece of audio rather than two
 * unrelated marks, which is the whole difference the model introduced.
 *
 * ⚠ A NAME IS DROPPED BEFORE IT COLLIDES, NOT CLIPPED. Zoomed out on a file
 * with thirty chapter markers every name overlaps its neighbour and the
 * result is an unreadable smear — the same failure the ruler's tick ladder
 * exists to avoid. The panel's list is where names are always legible.
 */
function drawMarkers(ctx, {
  markers, scrollLeft, pixelsPerSecond, logicalWidth, logicalHeight,
  activeMarkerId, hoverMarkerId,
}) {
  if (!markers?.length) return

  ctx.save()
  ctx.font = '10px Inter, system-ui, sans-serif'
  ctx.textBaseline = 'middle'

  // Bands first, so every flag sits on top of every band.
  for (const m of markers) {
    if (m.end === null || m.end === undefined) continue
    const x0 = timeX(m.start, scrollLeft, pixelsPerSecond)
    const x1 = timeX(m.end, scrollLeft, pixelsPerSecond)
    if (x1 <= 0 || x0 >= logicalWidth) continue
    const left = Math.max(0, x0)
    ctx.fillStyle = RANGE_FILL_COLOR
    ctx.fillRect(left, RULER_GUTTER_HEIGHT, Math.min(x1, logicalWidth) - left,
      logicalHeight - RULER_GUTTER_HEIGHT)
  }

  // ⚠ WHERE ONE RANGE ENDS EXACTLY WHERE ANOTHER STARTS, ONE SMALL NOTCH IS
  // DRAWN instead of two pennants. A sliced loop tiles, so every cut carried
  // an end flag and a start flag back to back — 20 px of amber per cut, which
  // at 24 slices covered the ruler's time labels ("0:01.5" read as "0 ■ 5").
  // Both edges are still there to grab (markerDrag.js hit-tests the markers,
  // not the flags), and hovering a range draws its own two pennants again.
  const rangeStartPx = new Set()
  const rangeEndPx = new Set()
  for (const m of markers) {
    if (m.end === null || m.end === undefined) continue
    rangeStartPx.add(Math.round(timeX(m.start, scrollLeft, pixelsPerSecond)))
    rangeEndPx.add(Math.round(timeX(m.end, scrollLeft, pixelsPerSecond)))
  }

  for (let i = 0; i < markers.length; i++) {
    const m = markers[i]
    const isRange = m.end !== null && m.end !== undefined
    const emphasised = m.id === activeMarkerId || m.id === hoverMarkerId

    const edges = isRange
      ? [{ t: m.start, colour: RANGE_START_COLOR, points: 1 },
         { t: m.end, colour: RANGE_END_COLOR, points: -1 }]
      : [{ t: m.start, colour: MARKER_COLOR, points: 1 }]

    for (const { t, colour, points } of edges) {
      const x = timeX(t, scrollLeft, pixelsPerSecond)
      // Cull on the flag's own extent, or a marker just off-screen loses half
      // its flag rather than all of it.
      if (x < -MARKER_FLAG_HALF_W * 2 || x > logicalWidth + MARKER_FLAG_HALF_W * 2) continue

      ctx.strokeStyle = emphasised ? colour : MARKER_HAIRLINE_COLOR
      ctx.lineWidth = emphasised ? 1.5 : 1
      ctx.beginPath()
      ctx.moveTo(x, RULER_GUTTER_HEIGHT)
      ctx.lineTo(x, logicalHeight)
      ctx.stroke()

      // A pennant pointing INTO the range it belongs to, so the pair brackets
      // its audio and a point's flag always reads forward.
      // An end that meets another range's start shares that start's mark —
      // unless this is the marker under the pointer, whose own edges show.
      const px = Math.round(x)
      if (points < 0 && !emphasised && rangeStartPx.has(px)) continue
      // And that shared mark is a NOTCH at the foot of the gutter, not a
      // pennant: even one pennant per cut still sat on the time labels.
      if (points > 0 && !emphasised && rangeEndPx.has(px)) {
        ctx.fillStyle = colour
        ctx.beginPath()
        ctx.moveTo(x - CUT_NOTCH_HALF_W, RULER_GUTTER_HEIGHT - CUT_NOTCH_H)
        ctx.lineTo(x + CUT_NOTCH_HALF_W, RULER_GUTTER_HEIGHT - CUT_NOTCH_H)
        ctx.lineTo(x, RULER_GUTTER_HEIGHT)
        ctx.closePath()
        ctx.fill()
        continue
      }

      const w = MARKER_FLAG_HALF_W * 2 * points
      ctx.fillStyle = colour
      ctx.beginPath()
      ctx.moveTo(x, 1)
      ctx.lineTo(x + w, 1)
      ctx.lineTo(x + w, RULER_GUTTER_HEIGHT - 7)
      ctx.lineTo(x, RULER_GUTTER_HEIGHT - 3)
      ctx.closePath()
      ctx.fill()
    }

    if (!m.name) continue
    const x = timeX(m.start, scrollLeft, pixelsPerSecond)
    if (x > logicalWidth) continue
    // ⚠ THE NAME SITS BELOW THE GUTTER, NOT IN IT. The ruler draws its time
    // labels in that same 18 px strip on the main canvas, and a marker name
    // there lands on top of one — screenshotted, "Take One" printed straight
    // through "0:04.0". The flag stays in the gutter, where it is grabbable;
    // the text drops into the top of the waveform on its own dark plate.
    // A range's name may use its own width; a point's must stop at the next
    // marker along.
    const until = isRange
      ? timeX(m.end, scrollLeft, pixelsPerSecond)
      : (i + 1 < markers.length ? timeX(markers[i + 1].start, scrollLeft, pixelsPerSecond) : logicalWidth)
    const from = x + MARKER_FLAG_HALF_W * 2 + 4
    const room = Math.min(until, logicalWidth) - from
    if (room < MARKER_LABEL_MIN_PX || ctx.measureText(m.name).width > room) continue

    const textY = RULER_GUTTER_HEIGHT + MARKER_LABEL_DROP
    const w = ctx.measureText(m.name).width
    ctx.fillStyle = MARKER_LABEL_PLATE_COLOR
    ctx.fillRect(from - 3, textY - 7, w + 6, 14)
    ctx.fillStyle = MARKER_LABEL_COLOR
    ctx.fillText(m.name, from, textY)
  }

  ctx.restore()
}

/**
 * Tick intervals the ruler is allowed to use, in seconds. Every step is a
 * value a listener would actually count in — tenths, seconds, quarter minutes,
 * minutes, then quarter hours — so a label always lands on a round time no
 * matter how far out the file is zoomed.
 */
const TICK_INTERVALS = [
  0.01, 0.02, 0.05, 0.1, 0.2, 0.5,
  1, 2, 5, 10, 15, 30,
  60, 120, 300, 600, 900, 1800, 3600,
]

/**
 * Smallest interval from the ladder whose ticks are at least `minSpacingPx`
 * apart at this zoom.
 *
 * The old ladder keyed off zoom alone and bottomed out at 10 s, which is a
 * label every 5 px once a 30-minute file is fitted to the window — the labels
 * collided into an unreadable smear. Choosing from the required spacing instead
 * means the ruler thins itself out for as long as the file needs, and the
 * spacing is measured from the widest label actually being drawn, so it holds
 * as labels grow a minutes field and then an hours field.
 *
 * Exported for the unit tests; the renderer is the only other caller.
 */
export function chooseTickInterval(pixelsPerSecond, minSpacingPx) {
  if (!(pixelsPerSecond > 0) || !(minSpacingPx > 0)) return 1
  for (const interval of TICK_INTERVALS) {
    if (interval * pixelsPerSecond >= minSpacingPx) return interval
  }
  // Past an hour per tick, keep doubling rather than let the labels collide.
  let interval = TICK_INTERVALS[TICK_INTERVALS.length - 1]
  while (interval * pixelsPerSecond < minSpacingPx) interval *= 2
  return interval
}

/**
 * Format a ruler label. `tickInterval` sets the precision: sub-second grids get
 * decimals, and the hours field appears only once the file is long enough to
 * need it, so short files keep the compact `m:ss` they had.
 *
 * Exported for the unit tests.
 */
export function formatRulerTime(seconds, tickInterval = 1) {
  // Hide 0:00 so the first visible label is the first real elapsed time.
  if (seconds <= 0) return ''

  const decimals = tickInterval < 0.1 ? 2 : tickInterval < 1 ? 1 : 0
  // Round onto the label's own precision first, so the fields below can't be
  // derived from a value that displays as :60.
  const scale = 10 ** decimals
  const t = Math.round(seconds * scale) / scale

  const hrs = Math.floor(t / 3600)
  const mins = Math.floor((t - hrs * 3600) / 60)
  const secs = t - hrs * 3600 - mins * 60

  const secStr = decimals > 0
    ? secs.toFixed(decimals).padStart(decimals + 3, '0')
    : String(Math.floor(secs)).padStart(2, '0')

  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${secStr}`
  return `${mins}:${secStr}`
}

/**
 * Draw vertical time-grid lines + labels inside the waveform box, near the
 * top edge — the reference design overlays these on the waveform itself
 * rather than in a separate ruler strip. Returns the seconds between marks.
 */
function drawTimeGrid(ctx, logicalWidth, logicalHeight, scrollLeft, pixelsPerSecond, totalDuration = Infinity) {
  ctx.fillStyle = 'rgba(255,255,255,.32)'
  ctx.font = "600 10px 'JetBrains Mono', monospace"

  const EDGE_PAD = 4
  // Gap between neighbouring labels. Small enough that the ruler stays dense on
  // short files, large enough that two labels never touch.
  const LABEL_GAP = 14

  const endTime = scrollLeft + logicalWidth / pixelsPerSecond

  // Measure the widest label this view will produce — the last one on screen,
  // which carries the most fields — rather than assuming a width. Two passes:
  // the first picks an interval from a provisional width, the second re-picks
  // it once the label's real precision is known, since dropping to a coarser
  // interval can also drop the decimals and narrow the label.
  let tickInterval = 1
  for (let pass = 0; pass < 2; pass++) {
    const sample = formatRulerTime(Math.max(endTime, tickInterval), tickInterval) || '0:00'
    tickInterval = chooseTickInterval(pixelsPerSecond, ctx.measureText(sample).width + LABEL_GAP)
  }

  const startTime = Math.floor(scrollLeft / tickInterval) * tickInterval

  // Right edge of the last label drawn. The interval keeps ticks far enough
  // apart for centred labels, but a label whose tick sits on a canvas edge is
  // shifted inward by up to half its width and can still run into its
  // neighbour, so each label is checked against what was actually drawn.
  let lastLabelRight = -Infinity

  for (let i = 0; ; i++) {
    // Stepping by index rather than accumulating keeps sub-second intervals
    // from drifting off their round values across a screenful of ticks.
    const t = startTime + i * tickInterval
    if (t > endTime + tickInterval) break

    const x = (t - scrollLeft) * pixelsPerSecond
    if (x < -50 || x > logicalWidth + 50) continue
    // No ticks in the edge margin outside the file (negative times, or past its end).
    if (t < -1e-9 || (totalDuration > 0 && t > totalDuration + 1e-9)) continue

    // Full-height gridline, subtle — the waveform fill paints over it
    ctx.strokeStyle = 'rgba(255,255,255,.05)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, logicalHeight)
    ctx.stroke()

    // Label near the top edge. Centring every label clips the ones whose tick
    // sits on a canvas edge — at scroll 0 the "0s" label lost its digit and
    // showed as a bare "s" — so labels near an edge flip to hugging it.
    // Ticks are drawn slightly past both edges so their gridlines reach the
    // corners, but a label belongs to a tick the user can see. Hugging the edge
    // for a tick that is off-canvas produced a half-clipped timestamp at the
    // left edge that read as a different, wrong time.
    if (x < 0 || x > logicalWidth) continue

    const label = formatRulerTime(t, tickInterval)
    if (!label) continue
    const width = ctx.measureText(label).width
    const half = width / 2

    let left
    let align
    let drawX
    if (x - half < EDGE_PAD) {
      align = 'left'; drawX = x + EDGE_PAD; left = drawX
    } else if (x + half > logicalWidth - EDGE_PAD) {
      align = 'right'; drawX = x - EDGE_PAD; left = drawX - width
    } else {
      align = 'center'; drawX = x; left = x - half
    }

    // Drop the label rather than let two of them touch. Only an edge-hugged
    // label can trip this, and dropping it costs nothing — its gridline is
    // still there, and the tick beside it is the same round number one
    // interval along.
    if (left < lastLabelRight + LABEL_GAP) continue

    ctx.textAlign = align
    ctx.fillText(label, drawX, 13)
    lastLabelRight = left + width
  }

  return tickInterval
}

/**
 * The timeline's loudest |sample| per column, for an overview drawn as bars:
 * `columns` equal slices of [0, totalDuration), every channel. `waveColumns`'
 * min / max folded to one magnitude, so the two can never disagree.
 */
export function peakColumns(segments, peakCacheMap, sampleRate, totalDuration, columns) {
  const wave = waveColumns(segments, peakCacheMap, sampleRate, totalDuration, columns)
  const out = new Float32Array(columns)
  for (let c = 0; c < columns; c++) out[c] = Math.max(-wave[c * 2], wave[c * 2 + 1])
  return out
}

/**
 * The timeline's signed min / max per column, interleaved (`[min0, max0, min1,
 * …]`), for a whole-file waveform (Spectral Denoise's noise strip): `columns`
 * equal slices of [0, totalDuration), the lowest min and highest max over every
 * channel, from the peak caches (the decoded buffer where a segment has none or
 * the cache is coarser than a column). Silence and empty columns read 0 / 0.
 *
 * Each column reads exactly the source samples it covers, CLAMPED to its
 * segment: a segment starting mid-column must not read the audio before its
 * `sourceStart` (cut or trimmed away, but still in the buffer), and its first
 * samples belong to the column they fall in, not the next one.
 */
export function waveColumns(segments, peakCacheMap, sampleRate, totalDuration, columns) {
  const out = new Float32Array(Math.max(0, columns) * 2)
  if (!(totalDuration > 0) || !sampleRate || columns <= 0) return out
  const colDur = totalDuration / columns
  for (const seg of segments) {
    if (isSilence(seg)) continue
    const buf = sourceInfo(seg.sourceBufferId)
    const segStart = seg.outputStart
    const segEnd = segStart + getSegmentDuration(seg)
    if (!(segEnd > segStart)) continue
    const c0 = Math.max(0, Math.floor(segStart / colDur))
    const c1 = Math.min(columns, Math.ceil(segEnd / colDur))
    const srcStart = Math.floor(seg.sourceStart * sampleRate)
    const srcEnd = Math.min(buf.length, srcStart + Math.round((segEnd - segStart) * sampleRate))
    const cache = peakCacheMap.get(seg.sourceBufferId)
    for (let c = c0; c < c1; c++) {
      const t0 = Math.max(segStart, c * colDur)
      const t1 = Math.min(segEnd, (c + 1) * colDur)
      if (!(t1 > t0)) continue
      const s0 = Math.max(srcStart, srcStart + Math.floor((t0 - segStart) * sampleRate))
      const s1 = Math.min(srcEnd, srcStart + Math.ceil((t1 - segStart) * sampleRate))
      if (s1 <= s0) continue
      sourceRange(seg.sourceBufferId, buf.channels, cache, s0, s1, out, c * 2)
    }
  }
  return out
}

/** min / max of [s0, s1) over every channel of source `id`, widened into out[at], out[at + 1]: the cache's buckets inside the range, raw samples at its ragged ends. */
function sourceRange(id, channels, cache, s0, s1, out, at) {
  let lo = out[at]
  let hi = out[at + 1]
  const scan = (data, from, to) => {
    for (let j = from; j < to; j++) {
      const v = data[j]
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  }
  for (let ch = 0; ch < channels; ch++) {
    const spp = cache?.samplesPerPx
    const peaks = cache?.channels?.[Math.min(ch, cache.channels.length - 1)]
    // The ragged ends of a column are read from the samples when they are in
    // memory. When they are on disk, the cache's buckets that cover them stand
    // in (up to one bucket wider than the truth): a whole-file picture must
    // not load the whole file.
    const raw = (a, b) => {
      if (b <= a) return
      if (!peaks || !(spp >= 1) || samplesResident(id, a, b)) { forEachRun(id, ch, a, b, scan); return }
      const last = Math.min(peaks.length / 2 - 1, Math.floor((b - 1) / spp))
      for (let k = Math.max(0, Math.floor(a / spp)); k <= last; k++) {
        if (peaks[k * 2] < lo) lo = peaks[k * 2]
        if (peaks[k * 2 + 1] > hi) hi = peaks[k * 2 + 1]
      }
    }
    if (!peaks || !(spp >= 1) || s1 - s0 < 2 * spp) { raw(s0, s1); continue }
    // Whole buckets wholly inside the range from the cache; the partial ones raw.
    const b0 = Math.ceil(s0 / spp)
    const b1 = Math.floor(s1 / spp)
    raw(s0, Math.min(s1, Math.floor(b0 * spp)))
    for (let b = b0; b < b1 && b * 2 + 1 < peaks.length; b++) {
      if (peaks[b * 2] < lo) lo = peaks[b * 2]
      if (peaks[b * 2 + 1] > hi) hi = peaks[b * 2 + 1]
    }
    raw(Math.max(s0, Math.floor(b1 * spp)), s1)
  }
  out[at] = lo
  out[at + 1] = hi
}
