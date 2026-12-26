/**
 * Which buffers a file plays, and which must stay in memory
 * (design: docs/disk-backed-audio.md, section 5.1).
 *
 * Segments name their audio by id and hold none of it
 * (docs/disk-backed-audio-stage-2.md, step 1; audio/sources.js), so moving a
 * buffer in or out of memory changes nothing in a timeline, an undo step or a
 * clipboard. What decides residency is this list of ids.
 *
 * Pure: no store, no framework.
 */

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
