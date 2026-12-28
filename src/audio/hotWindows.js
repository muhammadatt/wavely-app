/**
 * What must stay in memory, by POSITION (design:
 * docs/disk-backed-audio-stage-2.md, section 4.3; step 4).
 *
 * Stage 1 kept whole buffers hot: every one the active file plays. A file of
 * any length then sat in memory whole. Here the answer is a few CHUNKS per
 * open timeline:
 *
 *   playhead         from one chunk's length behind to two ahead: Play starts
 *                    at once, and scrubbing or a ±5 s skip does not wait
 *   selection edges  the audio round each edge: cut, paste, silence and the
 *                    crossfade an edit bakes into its joins stay synchronous
 *   loop             the whole loop when it is short, else where it starts:
 *                    a loop wrap must never wait
 *   current clip     the audio round each of its pieces' edges, for the join
 *                    a paste makes
 *
 * Everything else may leave memory when the budget calls for it, and comes
 * back through `withRegionAudio` (audio/regionAudio.js) or the playback
 * scheduler's holds. These windows are a floor: never evicted.
 *
 * Pure: no store, no framework. `shapeOf(id)` gives a source's
 * `{ sampleRate, length, chunkFrames, chunks }` (the store's `shape`).
 */
import { getSegmentDuration } from './operations.js'

/** Kept round a selection edge and a clip's edges: the join crossfade (5 ms) with room to spare, seconds. */
export const EDGE_MARGIN_S = 0.25
/** A loop up to this long is kept whole, seconds. */
export const LOOP_WHOLE_MAX_S = 120
/** Chunk lengths kept behind and ahead of the playhead. */
export const PLAYHEAD_BEHIND_CHUNKS = 1
export const PLAYHEAD_AHEAD_CHUNKS = 2

/**
 * Add to `out` (source id → Set of chunk numbers) the chunks that source
 * seconds [from, to] of `id` lie in, clamped to the source.
 */
function addSourceRange(out, shapeOf, id, from, to) {
  const shape = shapeOf(id)
  if (!shape || !(shape.length > 0)) return
  const a = Math.max(0, Math.floor(from * shape.sampleRate))
  const b = Math.min(shape.length - 1, Math.ceil(to * shape.sampleRate))
  if (b < a) return
  let set = out.get(id)
  if (!set) out.set(id, set = new Set())
  const last = Math.min(shape.chunks - 1, Math.floor(b / shape.chunkFrames))
  for (let n = Math.floor(a / shape.chunkFrames); n <= last; n++) set.add(n)
}

/**
 * The chunks timeline [start, end] plays, with `beyond` seconds of each
 * source past the ends of the range (the audio a join's crossfade reaches
 * for lies outside the segment it borders).
 */
export function addTimelineRange(out, shapeOf, segments, start, end, beyond = 0) {
  for (const seg of segments ?? []) {
    if (!seg.sourceBufferId) continue
    const segEnd = seg.outputStart + getSegmentDuration(seg)
    if (segEnd < start || seg.outputStart > end) continue
    const from = seg.sourceStart + (Math.max(start, seg.outputStart) - seg.outputStart)
    const to = seg.sourceStart + (Math.min(end, segEnd) - seg.outputStart)
    addSourceRange(out, shapeOf, seg.sourceBufferId, from - beyond, to + beyond)
  }
  return out
}

/** How long one chunk plays for on this timeline, seconds (by the first source it names). */
function chunkSeconds(segments, shapeOf) {
  for (const seg of segments ?? []) {
    const shape = seg.sourceBufferId ? shapeOf(seg.sourceBufferId) : null
    if (shape) return shape.chunkFrames / shape.sampleRate
  }
  return 0
}

/** The windows of one timeline that is open for work. */
export function addTimelineWindows(out, shapeOf, { segments, playhead = 0, selection = null, isLooping = false }) {
  const span = chunkSeconds(segments, shapeOf)
  if (!span) return out
  let duration = 0
  for (const seg of segments) duration = Math.max(duration, seg.outputStart + getSegmentDuration(seg))

  addTimelineRange(out, shapeOf, segments, playhead - PLAYHEAD_BEHIND_CHUNKS * span, playhead + PLAYHEAD_AHEAD_CHUNKS * span, EDGE_MARGIN_S)
  if (selection) {
    for (const t of [selection.start, selection.end]) {
      addTimelineRange(out, shapeOf, segments, t - EDGE_MARGIN_S, t + EDGE_MARGIN_S, EDGE_MARGIN_S)
    }
  }
  if (isLooping) {
    const from = selection ? selection.start : 0
    const to = selection ? selection.end : duration
    if (to - from <= LOOP_WHOLE_MAX_S) addTimelineRange(out, shapeOf, segments, from, to)
    else addTimelineRange(out, shapeOf, segments, from, from + PLAYHEAD_AHEAD_CHUNKS * span)
  }
  return out
}

/**
 * What the editor must keep in memory now.
 *
 * @param {object} editor
 * @param {object[]} editor.documents  each { id, segments, playhead, selection, isLooping }
 * @param {string|null} editor.activeDocumentId
 * @param {object[]} editor.clips  each { id, segments }
 * @param {string|null} editor.clipId
 * @param {(id: string) => object|null} editor.shapeOf
 * @returns {{ sources: Set<string>, chunks: Map<string, Set<number>> }}
 *   whole sources (none today: kept for a caller that needs one whole), and single chunks of others
 */
export function hotWindows({ documents, activeDocumentId, clips = [], clipId = null, shapeOf }) {
  const sources = new Set()
  const chunks = new Map()
  addTimelineWindows(chunks, shapeOf, documents.find(doc => doc.id === activeDocumentId) ?? { segments: [] })
  const clip = clips.find(c => c.id === clipId)
  for (const seg of clip?.segments ?? []) {
    if (!seg.sourceBufferId) continue
    for (const t of [seg.sourceStart, seg.sourceEnd]) addSourceRange(chunks, shapeOf, seg.sourceBufferId, t - EDGE_MARGIN_S, t + EDGE_MARGIN_S)
  }
  for (const id of sources) chunks.delete(id)
  return { sources, chunks }
}
