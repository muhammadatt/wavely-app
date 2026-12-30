import { holdRegionAudio } from '../audio/regionAudio.js'
import { isRenderedSource } from '../audio/renderedSource.js'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { computePeakCache } from '../audio/processing.js'

/** How far round a region's edge the join crossfade reads, with room, seconds. */
const EDGE_S = 0.05

/**
 * Render a region and commit it as one undo step — the shape every simple
 * apply shares (Peak / Loudness Normalize, Volume, Fade), written once so each
 * one gets the document pin right.
 *
 * In order:
 *   1. refuse while this file is already processing (one apply at a time: a
 *      second would render from the uncommitted timeline);
 *   2. PIN the document (`pinActiveDocument`) and hand the pin to
 *      `startProcessing`, which holds the file active until the apply ends;
 *   3. render, from the timeline as it is NOW (read before the first await);
 *   4. compute the new buffer's peak cache;
 *   5. `pin.check()` — refuse, with a toast, if the user switched files or the
 *      file was edited meanwhile; nothing is committed;
 *   6. commit: replace the region, recording the selection the apply ran on.
 *
 * A whole-file render that changes the file's channel count says so with
 * `fileChannels`, set in the same step as the replace.
 *
 * `smoothEdges` crossfades the region's two edges with the audio round it
 * (audio/joins.js), for a render that does not meet it there.
 *
 * `render({ segments, start, end, ctx, sampleRate, channels })` resolves
 * `{ buffer, ...anything }`; the whole object comes back on success, null on
 * refusal or failure (which has already been reported).
 *
 * @param {object} o
 * @param {string} o.what    sentence subject for refusals ("The fade in")
 * @param {string} o.label   the undo step's label ("the fade in")
 * @param {string} o.busy    the processing overlay's message
 * @param {number} o.start
 * @param {number} o.end
 * @param {(r: object) => Promise<{ buffer: AudioBuffer }>} o.render
 * @param {boolean} [o.smoothEdges]
 * @param {string | ((err: Error) => string)} [o.failed]  the toast on an error
 * @param {object} [deps]  the editor and peak-cache functions (tests pass fakes)
 */
export async function applyToRegion(
  { what, label, busy, start, end, render, failed, smoothEdges = false },
  deps = defaultDeps(),
) {
  const { editor, peakCache } = deps
  const { state } = editor
  if (!(end > start) || !state.currentFile) return null
  if (editor.editBlockedByProcessing()) return null

  const pin = editor.pinActiveDocument(what)
  editor.startProcessing(busy, pin.docId, pin)
  // The crossfade at each edge reads a few milliseconds just outside the
  // region, which the render itself does not: held from here to the commit.
  const edges = smoothEdges
    ? [start, end].map(t => holdRegionAudio(state.segments, t - EDGE_S, t + EDGE_S, { beyond: EDGE_S, why: 'apply edges' }))
    : []
  try {
    await Promise.all(edges.map(h => h.ready))
    const { sampleRate, channels } = state.currentFile
    const out = await render({
      segments: state.segments, start, end, ctx: editor.getAudioContext(), sampleRate, channels,
    })
    const cache = await peakCache(out.buffer, 256)
    // A streamed result is on disk, and the crossfade reads its two ends too.
    if (smoothEdges && isRenderedSource(out.buffer)) {
      const { id, duration } = out.buffer
      const whole = [{ id: 'rendered', sourceBufferId: id, sourceStart: 0, sourceEnd: duration, outputStart: 0 }]
      for (const [from, to] of [[0, EDGE_S], [duration - EDGE_S, duration]]) {
        edges.push(holdRegionAudio(whole, Math.max(0, from), to, { why: 'apply edges' }))
      }
      await Promise.all(edges.map(h => h.ready))
    }
    pin.check()
    const bufferId = editor.replaceRegion(start, end, out.buffer, label, pin.docId, pin.selection)
    if (out.fileChannels) editor.setFileChannels(out.fileChannels, pin.docId)
    editor.setPeakCache(bufferId, cache)
    if (smoothEdges) editor.smoothJoinsAt([start, end], pin.docId)
    return out
  } catch (err) {
    console.error(`${what} failed:`, err)
    editor.showToast(err instanceof DocumentSwitchedError
      ? err.message
      : (typeof failed === 'function' ? failed(err) : failed) ?? `${what} failed`)
    return null
  } finally {
    for (const h of edges) h.release()
    editor.endProcessing(pin.docId)
  }
}

function defaultDeps() {
  return { editor: useEditorState(), peakCache: computePeakCache }
}
