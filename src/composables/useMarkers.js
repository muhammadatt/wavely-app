import { computed, nextTick, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useExport } from './useExport.js'
import { requestPlayback } from '../ui/transportBus.js'
import {
  formatAudacityLabels, parseAudacityLabels, toLabelFileName,
} from '../audio/labels.js'
import { downloadBlob } from '../audio/download.js'
import {
  DEFAULT_PREFIX, MAX_SLICES, prefixFromFileName, resolvePrefix, sanitizeFileName, slicePlan,
  sliceDocumentsFromPlan,
} from '../audio/slicePlan.js'
import { MARKER_EPSILON, isRange, markerEnd, markerLength, rangeAtTime } from '../audio/markers.js'

/**
 * Markers: the list, the two conversions, splitting and slice export.
 *
 * The panel is thin over this, as the other rail panels are over theirs.
 */

// Kept while the app is open. A narrator exporting chapter after chapter
// sets the prefix once; closing the rail between files must not forget it.
const prefixOverride = ref(null)
const seqStart = ref(1)

/**
 * The export plan, module-level.
 *
 * ⚠ useMarkers() IS PER-CALL, so a ref created inside it is private to the
 * caller. The panel opens the dialog and the dialog reads the rows, and with
 * per-call refs those are two different lists — the dialog came up empty. Any
 * state two callers share has to live out here, as the prefix already does.
 */
const exportRows = ref([])
const exportOpen = ref(false)

export function useMarkers() {
  const {
    state, hasFile, totalDuration, ranges,
    dropMarker, addRangeFromSelection, deleteMarker, clearMarkers,
    renameMarkerById, convertToRange, convertToPoint,
    setMarkers, setPlayhead, setSelection, hasSelection, showToast,
    editBlockedByProcessing, pinActiveDocument,
  } = useEditorState()
  const { exportDocuments, isExporting, exportProgress, exportSizeLimit } = useExport()

  const markers = computed(() => state.markers)
  const sliceCount = computed(() => ranges.value.length)
  const tooManySlices = computed(() => sliceCount.value > MAX_SLICES)

  const defaultPrefix = computed(() => prefixFromFileName(state.currentFile?.name))
  const prefix = computed({
    // resolvePrefix, not `??`: clearing the field leaves an empty string,
    // which `??` keeps — see its note. The archive and the files inside it
    // have to be named from the same value.
    get: () => resolvePrefix(prefixOverride.value, defaultPrefix.value),
    set: v => { prefixOverride.value = v },
  })

  // ── Placing ────────────────────────────────────────────────────────────────

  function addPoint() {
    // The precondition is checked here rather than read off a null return,
    // which means "nothing was added" and cannot say why.
    if (!hasFile.value || totalDuration.value <= 0) return
    // ⚠ ASK ABOUT PROCESSING BEFORE READING THE NULL. dropMarker returns null
    // both for "there is already one here" and for "an edit is refused right
    // now", so during a render this reported the wrong cause — and reported
    // it SECOND, under the correct toast editBlockedByProcessing raises
    // itself. Checked here, that toast is the only one.
    if (editBlockedByProcessing()) return
    if (dropMarker() === null) showToast('There is already a marker here')
  }

  function addRange() {
    if (!hasSelection.value) return
    if (addRangeFromSelection()) showToast('Range added')
  }

  // ── Renaming ───────────────────────────────────────────────────────────────

  const editingId = ref(null)
  const draftName = ref('')
  const nameInput = ref(null)
  const setNameInput = el => { nameInput.value = el }

  /**
   * ⚠ THE FIELD HAS TO BE FOCUSED EXPLICITLY. `autofocus` is honoured on a
   * page's initial parse, not on an element Vue inserts later, so the field
   * opened unfocused and the first keystrokes went to the WINDOW — a marker
   * named "Chapter" dropped a marker on its own "m", and Space started
   * playback mid-word.
   *
   * ⚠ AND IT NEEDS A FUNCTION REF: a named one inside a v-for collects into
   * an array even when a v-if leaves exactly one element rendered.
   */
  async function startRename(marker) {
    editingId.value = marker.id
    draftName.value = marker.name
    await nextTick()
    nameInput.value?.focus()
    nameInput.value?.select()
  }

  function commitRename() {
    const id = editingId.value
    if (!id) return
    editingId.value = null
    const marker = markers.value.find(m => m.id === id)
    if (marker && marker.name !== draftName.value) renameMarkerById(id, draftName.value)
  }

  const cancelRename = () => { editingId.value = null }

  /**
   * Select a range and play it from its start.
   *
   * ⚠ THE PANEL DID THIS, AND DID IT WRONG TWICE. It called
   * requestTogglePlayback, so clicking a row while anything was playing
   * STOPPED it rather than auditioning that row; and `playRange` starts from
   * the playhead when the playhead sits inside the selection, so clicking a
   * row whose range contained the playhead started midway through it. The
   * playhead is put at the start and the transport is asked for a plain Play.
   * Living here also keeps the decision out of the .vue, which the panel
   * guard requires.
   */
  function auditionRange(m) {
    if (!m || !isRange(m)) return false
    setSelection(m.start, m.end)
    setPlayhead(m.start)
    requestPlayback()
    return true
  }

  /**
   * Go to a marker from its row: a point takes the playhead, a range is
   * selected with the playhead at its start. Nothing plays — that is ▶.
   *
   * ⚠ A RANGE'S TIME USED TO ONLY MOVE THE PLAYHEAD, so the one way to select
   * a range from the list was the 20 px ▶, which also started playback.
   */
  function goToMarker(m) {
    if (!m) return false
    if (isRange(m)) setSelection(m.start, m.end)
    setPlayhead(m.start)
    return true
  }

  /**
   * The marker the playhead is in — the row the list lights, so a long list
   * has a "you are here". The smallest range holding the playhead wins, as a
   * double click on the waveform picks it; failing that, a point sitting on it.
   */
  const currentMarkerId = computed(() => {
    const t = state.playhead
    const range = rangeAtTime(state.markers, t)
    if (range) return range.id
    return state.markers.find(m => !isRange(m) && Math.abs(m.start - t) < MARKER_EPSILON)?.id ?? null
  })

  // ── Slice export ───────────────────────────────────────────────────────────

  /**
   * The files an export would write — the list the dialog shows.
   *
   * ⚠ RE-PLANNED WHENEVER THE RANGES OR THE NAMING CHANGE, but EDITS SURVIVE:
   * a name the user typed is carried across by marker id, so changing the
   * prefix after renaming two rows does not throw those two away.
   */
  function planExport() {
    // ⚠ RENAMING A ROW AND TICKING ONE ARE DIFFERENT INTENTIONS, and one flag
    // for both broke the Name field: ticking marked the row "edited", so a
    // re-plan kept its OLD name. Untick row 2, type a new prefix, and rows 1
    // and 3 renamed while 2 did not; worse, All / None flagged every row at
    // once and the field then did nothing at all. `nameEdited` is set only
    // where a name is typed. Inclusion is carried across on its own, because
    // a row you unticked should stay unticked through a rename.
    const kept = new Map(exportRows.value.map(r => [r.id, r]))
    // ⚠ AN EMPTY FIELD IS NOT ZERO. `v-model.number` leaves '' in place when
    // the input is cleared, and Number('') is 0 — so coercing first would
    // silently renumber the batch from 0 the moment the field was emptied.
    const raw = typeof seqStart.value === 'string' ? seqStart.value.trim() : seqStart.value
    const n = raw === '' || raw === null || raw === undefined
      ? NaN
      : Math.round(Number(raw))
    exportRows.value = slicePlan({
      markers: state.markers,
      currentFile: state.currentFile,
      prefix: prefix.value,
      // ⚠ Number.isFinite, not `|| 1`: zero is falsy, so an explicit 0 was
      // taken for "no value" and became 1 while the field went on showing 0.
      seqStart: Number.isFinite(n) && n >= 0 ? n : 1,
    }).map((row) => {
      const was = kept.get(row.id)
      if (!was) return { ...row, nameEdited: false }
      return {
        ...row,
        name: was.nameEdited ? was.name : row.name,
        include: was.include,
        nameEdited: !!was.nameEdited,
      }
    })
    return exportRows.value
  }

  function openExport() {
    if (sliceCount.value === 0) return
    if (tooManySlices.value) {
      showToast(`That is ${sliceCount.value} ranges — more than ${MAX_SLICES}`)
      return
    }
    planExport()
    exportOpen.value = true
  }

  function closeExport() { exportOpen.value = false }

  function setRowName(id, name) {
    const row = exportRows.value.find(r => r.id === id)
    if (!row) return
    row.name = name
    row.nameEdited = true
  }

  function setRowIncluded(id, include) {
    const row = exportRows.value.find(r => r.id === id)
    if (!row) return
    row.include = include
  }

  function setAllIncluded(include) {
    for (const row of exportRows.value) row.include = include
  }

  const includedCount = computed(() => exportRows.value.filter(r => r.include).length)
  /** Two rows writing the same file would overwrite each other in the zip. */
  const duplicateNames = computed(() => {
    const seen = new Map()
    for (const r of exportRows.value) {
      if (!r.include) continue
      const k = r.name.trim().toLowerCase()
      seen.set(k, (seen.get(k) ?? 0) + 1)
    }
    return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k))
  })

  async function exportRanges() {
    if (isExporting.value) return
    // ⚠ `sliceCount` is live and `exportRows` is a snapshot, so the two can
    // disagree — and this used to return with no toast and no state change, a
    // primary button that did nothing and said nothing. Every other refusal
    // below reports itself; so does this one.
    if (sliceCount.value === 0) {
      showToast('Those ranges are gone — nothing to export')
      closeExport()
      return
    }
    if (tooManySlices.value) {
      showToast(`That is ${sliceCount.value} ranges — more than ${MAX_SLICES}`)
      return
    }

    const rows = exportRows.value.length ? exportRows.value : planExport()
    const docs = sliceDocumentsFromPlan({
      segments: state.segments,
      currentFile: state.currentFile,
      rows,
    })
    if (docs.length === 0) {
      showToast('Nothing ticked to export')
      return
    }

    // The same refusal the files panel makes, for the same reason: a render
    // that gets past it produces an archive the zip writer cannot address.
    if (exportSizeLimit(docs)) {
      showToast('Those ranges are too large to export as one archive')
      return
    }

    // ⚠ Only close on success. exportDocuments answers false when every
    // render failed or the archive came out over the zip limit — and closing
    // regardless threw away the file list the user would correct and retry
    // from, on exactly the occasions they need it.
    const zipName = `${sanitizeFileName(prefix.value) || DEFAULT_PREFIX} ranges.zip`
    const delivered = await exportDocuments(docs, { zipName })
    if (delivered) exportOpen.value = false
  }

  // ── Label files ────────────────────────────────────────────────────────────

  const fileInput = ref(null)

  function exportLabels() {
    const text = formatAudacityLabels(markers.value)
    if (!text) { showToast('There are no markers to export'); return }
    downloadBlob(new Blob([text], { type: 'text/plain' }), toLabelFileName(state.currentFile?.name))
    showToast('Labels exported')
  }

  async function importLabels(event) {
    const file = event.target.files?.[0]
    // Cleared at once so picking the same file twice still fires a change
    // event — otherwise a re-import after an undo silently does nothing.
    event.target.value = ''
    if (!file) return

    // Same reason as addPoint: a refused edit must not be reported as rows
    // past the end of the file.
    if (editBlockedByProcessing()) return

    // ⚠ Pinned: reading the file is an await, and file tabs stay usable
    // while it runs — without this, switching files mid-read replaced the
    // NEWLY ACTIVE file's whole marker list with the other file's labels, and
    // an edit during the read left the coordinates tied to an older timeline.
    const pin = pinActiveDocument('Import labels')
    let text
    try {
      text = await file.text()
      pin.check()
    } catch (err) {
      showToast(err?.message ?? 'That file could not be read')
      return
    }

    const { markers: imported, skipped } = parseAudacityLabels(text)
    if (!imported.length) {
      showToast(skipped ? `No usable rows in that file (${skipped} skipped)` : 'That file has no labels')
      return
    }

    // ⚠ AN IMPORT ADDS TO WHAT IS THERE. It used to REPLACE the whole list
    // without saying so — an hour of hand-placed markers gone for a label
    // file opened to look at, recoverable only if you thought to Undo. Rows
    // matching a marker already present (same edges, same name) are skipped,
    // so importing a file twice, or re-importing your own export, adds
    // nothing. To start over, Clear all first.
    const same = (a, b) => Math.abs(a - b) < MARKER_EPSILON
    const before = markers.value
    // Against the end as setMarkers will CLIP it: a row running past the
    // end of this file lands at the file's end, and must match itself there.
    const clip = t => Math.min(t, totalDuration.value)
    const fresh = imported.filter(n => !before.some(m =>
      same(m.start, clip(n.start)) && same(markerEnd(m), clip(markerEnd(n)))
      && isRange(m) === isRange(n) && (m.name ?? '') === (n.name ?? '')))
    const already = imported.length - fresh.length
    if (!fresh.length) {
      showToast(`Those ${imported.length} markers are already here`)
      return
    }

    // setMarkers clamps to this timeline, so what it kept is the only honest
    // number to report — a label file from a longer recording loses its tail.
    const total = setMarkers([...before, ...fresh])
    if (!total) return
    const kept = Math.max(0, total - before.length)
    const past = fresh.length - kept
    const notes = []
    if (already) notes.push(`${already} already here`)
    if (skipped) notes.push(`skipped ${skipped} bad row${skipped === 1 ? '' : 's'}`)
    if (past > 0) notes.push(`${past} past the end of this file`)
    showToast(`Added ${kept} marker${kept === 1 ? '' : 's'}${notes.length ? ` — ${notes.join(', ')}` : ''}`)
  }

  return {
    state, hasFile, hasSelection, totalDuration,
    markers, sliceCount, tooManySlices,
    isRange, markerEnd, markerLength,
    prefix, seqStart,
    addPoint, addRange,
    deleteMarker, clearMarkers, convertToRange, convertToPoint,
    setPlayhead, setSelection, auditionRange, goToMarker, currentMarkerId,
    editingId, draftName, setNameInput, startRename, commitRename, cancelRename,
    exportRanges, isExporting, exportProgress,
    exportOpen, exportRows, openExport, closeExport, planExport,
    setRowName, setRowIncluded, setAllIncluded, includedCount, duplicateNames,
    fileInput, exportLabels, importLabels,
  }
}
