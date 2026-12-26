/**
 * Where the spectral view's tiles sit, and the audio each is made from.
 *
 * The view is cut into tiles of TILE_COLS columns on a grid fixed to the
 * timeline (column k covers [k, k + 1) / pixelsPerSecond), so scrolling reuses
 * tiles and a column always shows the same moments. Pure: no DOM, no worker.
 */
import { getSegmentDuration, sourceChannelData } from './operations.js'
import { isSilence, sourceBuffer } from './sources.js'

export const TILE_COLS = 256
/** A zoomed-out column spans far more audio than one frame; it samples this many at most. */
export const MAX_FRAMES_PER_COL = 4

/** Frames per column: one when frames already overlap, more as the column outgrows them. */
export function framesPerColumn(pixelsPerSecond, sampleRate, fftSize) {
  const perColumn = sampleRate / pixelsPerSecond
  return Math.max(1, Math.min(MAX_FRAMES_PER_COL, Math.round(perColumn / (fftSize / 2))))
}

/** The tile indices that cover what is on screen, within the file. */
export function visibleTiles(scrollLeft, widthPx, pixelsPerSecond, totalDuration) {
  const from = Math.max(0, scrollLeft)
  const to = Math.min(totalDuration, scrollLeft + widthPx / pixelsPerSecond)
  if (!(to > from) || !(pixelsPerSecond > 0)) return []
  const seconds = TILE_COLS / pixelsPerSecond
  const first = Math.floor(from / seconds)
  const last = Math.floor((to - 1e-9) / seconds)
  const out = []
  for (let i = first; i <= last; i++) out.push(i)
  return out
}

export function tileSpan(index, pixelsPerSecond) {
  const seconds = TILE_COLS / pixelsPerSecond
  return { start: index * seconds, end: (index + 1) * seconds }
}

/** The first sample of every frame of a tile, a column's frames together. */
export function frameStarts(index, pixelsPerSecond, sampleRate, fftSize, framesPerCol) {
  const starts = new Float64Array(TILE_COLS * framesPerCol)
  for (let c = 0; c < TILE_COLS; c++) {
    for (let j = 0; j < framesPerCol; j++) {
      const centre = (index * TILE_COLS + c + (j + 0.5) / framesPerCol) / pixelsPerSecond
      starts[c * framesPerCol + j] = Math.round(centre * sampleRate) - fftSize / 2
    }
  }
  return starts
}

/**
 * Copy `length` samples of the timeline's channel `ch`, from `startSample`,
 * into `out` at `offset`. Silence and anything outside the file stay as they
 * are in `out` (zeros in a fresh array).
 */
export function readTimeline(segments, sampleRate, ch, startSample, out, offset, length) {
  const endSample = startSample + length
  for (const seg of segments) {
    const segStart = Math.round(seg.outputStart * sampleRate)
    const segEnd = segStart + Math.round(getSegmentDuration(seg) * sampleRate)
    if (segEnd <= startSample) continue
    if (segStart >= endSample) break
    if (isSilence(seg)) continue
    const from = Math.max(startSample, segStart)
    const to = Math.min(endSample, segEnd)
    const src = sourceChannelData(sourceBuffer(seg.sourceBufferId), ch)
    const srcAt = Math.round(seg.sourceStart * sampleRate) + (from - segStart)
    const n = Math.min(to - from, src.length - srcAt)
    if (n > 0) out.set(src.subarray(srcAt, srcAt + n), offset + (from - startSample))
  }
}

/** Every frame of a tile for one channel, end to end. */
export function gatherFrames(segments, sampleRate, ch, starts, fftSize) {
  const out = new Float32Array(starts.length * fftSize)
  for (let f = 0; f < starts.length; f++) {
    readTimeline(segments, sampleRate, ch, starts[f], out, f * fftSize, fftSize)
  }
  return out
}

/**
 * Which audio a tile was made from, to the sample. serverJobRecord's
 * `timelineKey` rounds to the millisecond, so an edge moved a few samples (to
 * a zero crossing) left the old tiles marked as current.
 */
export function audioKey(segments) {
  return JSON.stringify((segments ?? []).map(s => isSilence(s) || s.silence
    ? ['s', s.duration]
    : [s.sourceBufferId, s.sourceStart, s.sourceEnd]))
}
