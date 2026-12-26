/**
 * Segments and the buffers they play, for the buffer store's placeholder swap
 * (design: docs/disk-backed-audio.md, section 3).
 *
 * A segment carries its AudioBuffer as `sourceBuffer`. When the store moves a
 * buffer out of memory, every segment that plays it must let go of it too, or
 * nothing is freed: its `sourceBuffer` becomes the store's placeholder (same
 * rate, channels and length; reading samples throws EvictedBufferError). When
 * the buffer is loaded again the real one goes back.
 *
 * Pure: no store, no framework. useEditorState owns the lists and the events.
 */

/**
 * Give every segment that plays `bufferId` this object as its buffer: the
 * store's placeholder on eviction, the AudioBuffer on load.
 *
 * @param {Iterable<object[]>} lists  segment lists: timelines, undo steps, clipboards
 * @returns {number} segments changed
 */
export function swapSegmentBuffers(lists, bufferId, object) {
  let changed = 0
  for (const list of lists) {
    for (const seg of list) {
      if (seg.sourceBufferId !== bufferId || seg.sourceBuffer === null) continue
      if (seg.sourceBuffer === object) continue
      seg.sourceBuffer = object
      changed++
    }
  }
  return changed
}

/** Whether a segment's audio is out of memory (its buffer is a placeholder). */
export function isEvictedSegment(seg) {
  return seg?.sourceBuffer?.evicted === true
}

/** Ids of the buffers these lists play that are out of memory. */
export function evictedBufferIds(lists) {
  const ids = new Set()
  for (const list of lists) {
    for (const seg of list) if (isEvictedSegment(seg)) ids.add(seg.sourceBufferId)
  }
  return ids
}

const addIds = (segments, ids) => {
  for (const seg of segments ?? []) if (seg.sourceBufferId) ids.add(seg.sourceBufferId)
}

/**
 * The buffers that must stay in memory (design section 5.1): the active file's
 * timeline, every file with processing in flight, the newest undo and redo
 * step of the active file, and the current clipboard.
 *
 * @param {object} editor
 * @param {object[]} editor.documents  each { id, segments, isProcessing }
 * @param {string|null} editor.activeDocumentId
 * @param {Map<string, { undo: object[], redo: object[] }>} editor.history  by document id
 * @param {object[]} editor.clips  each { id, segments }
 * @param {string|null} editor.clipId
 * @returns {Set<string>}
 */
export function hotBufferIds({ documents, activeDocumentId, history, clips, clipId }) {
  const ids = new Set()
  for (const doc of documents) {
    if (doc.id === activeDocumentId || doc.isProcessing) addIds(doc.segments, ids)
  }
  const h = history.get(activeDocumentId)
  if (h) {
    addIds(h.undo[h.undo.length - 1]?.segments, ids)
    addIds(h.redo[h.redo.length - 1]?.segments, ids)
  }
  addIds(clips.find(c => c.id === clipId)?.segments, ids)
  return ids
}
