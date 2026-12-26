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

/** Buffers a file plays, and with `history` the ones its undo and redo steps hold. */
export function documentBufferIds(doc, history = null) {
  const ids = new Set()
  if (!doc) return ids
  addIds(doc.segments, ids)
  for (const e of history?.undo ?? []) addIds(e.segments, ids)
  for (const e of history?.redo ?? []) addIds(e.segments, ids)
  return ids
}

/**
 * The buffers that must stay in memory (design section 5.1): the active
 * file's timeline, every file with processing in flight, the file a switch is
 * loading, undo and redo steps of the active file, and clipboards.
 *
 * How far history and clipboards reach is the caller's choice. The design's
 * end state is the NEWEST undo and redo step and the CURRENT clipboard (the
 * defaults). Until undo and choosing a clipboard can wait for a load (step 5),
 * the editor passes `'all'` for both, so only background files are cold.
 *
 * @param {object} editor
 * @param {object[]} editor.documents  each { id, segments, isProcessing }
 * @param {string|null} editor.activeDocumentId
 * @param {string|null} [editor.loadingDocumentId]  the file a switch is loading
 * @param {Map<string, { undo: object[], redo: object[] }>} editor.history  by document id
 * @param {object[]} editor.clips  each { id, segments }
 * @param {string|null} editor.clipId
 * @param {'newest'|'all'} [editor.historyReach]
 * @param {'current'|'all'} [editor.clipReach]
 * @returns {Set<string>}
 */
export function hotBufferIds({
  documents, activeDocumentId, loadingDocumentId = null, history, clips, clipId,
  historyReach = 'newest', clipReach = 'current',
}) {
  const ids = new Set()
  for (const doc of documents) {
    if (doc.id === activeDocumentId || doc.id === loadingDocumentId || doc.isProcessing) addIds(doc.segments, ids)
  }
  for (const docId of new Set([activeDocumentId, loadingDocumentId])) {
    const h = history.get(docId)
    if (!h) continue
    if (historyReach === 'all') {
      for (const e of h.undo) addIds(e.segments, ids)
      for (const e of h.redo) addIds(e.segments, ids)
    } else if (docId === activeDocumentId) {
      addIds(h.undo[h.undo.length - 1]?.segments, ids)
      addIds(h.redo[h.redo.length - 1]?.segments, ids)
    }
  }
  for (const c of clips) if (clipReach === 'all' || c.id === clipId) addIds(c.segments, ids)
  return ids
}
