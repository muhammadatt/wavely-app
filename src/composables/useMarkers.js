import { computed, nextTick, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useExport } from './useExport.js'
import {
  formatAudacityLabels, parseAudacityLabels, toLabelFileName,
} from '../audio/labels.js'
import { downloadBlob } from '../audio/download.js'
import {
  sliceDocuments, prefixFromFileName, resolvePrefix, MAX_SLICES,
} from '../audio/slicePlan.js'
import { isRange, markerEnd, markerLength } from '../audio/markers.js'

/**
 * Markers: the list, the two conversions, splitting and slice export.
 *
 * The panel is thin over this, as the other rail panels are over theirs.
 */

// Kept while the app is open. A narrator exporting chapter after chapter
// sets the prefix once; closing the rail between files must not forget it.
const prefixOverride = ref(null)
const seqStart = ref(1)

export function useMarkers() {
  const {
    state, hasFile, totalDuration, ranges,
    dropMarker, addRangeFromSelection, deleteMarker, clearMarkers,
    renameMarkerById, convertToRange, convertToPoint,
    performSplitAtMarkers, setMarkers, setPlayhead, setSelection, hasSelection, showToast,
    editBlockedByProcessing,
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

  // ── Splitting ──────────────────────────────────────────────────────────────

  function splitAtMarkers() {
    const n = performSplitAtMarkers()
    showToast(n ? `Split at ${n} point${n === 1 ? '' : 's'}` : 'Nothing to split')
  }

  // ── Slice export ───────────────────────────────────────────────────────────

  async function exportRanges() {
    if (isExporting.value || sliceCount.value === 0) return
    if (tooManySlices.value) {
      showToast(`That is ${sliceCount.value} ranges — more than ${MAX_SLICES}`)
      return
    }

    const docs = sliceDocuments({
      segments: state.segments,
      markers: state.markers,
      currentFile: state.currentFile,
      prefix: prefix.value,
      seqStart: Math.max(0, Math.round(seqStart.value) || 1),
    })
    if (docs.length === 0) return

    // The same refusal the files panel makes, for the same reason: a render
    // that gets past it produces an archive the zip writer cannot address.
    if (exportSizeLimit(docs)) {
      showToast('Those ranges are too large to export as one archive')
      return
    }

    await exportDocuments(docs, { zipName: `${prefix.value} ranges.zip` })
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

    const { markers: imported, skipped } = parseAudacityLabels(await file.text())
    if (!imported.length) {
      showToast(skipped ? `No usable rows in that file (${skipped} skipped)` : 'That file has no labels')
      return
    }

    // setMarkers clamps to this timeline, so what it kept is the only honest
    // number to report — a label file from a longer recording loses its tail.
    const kept = setMarkers(imported)
    const past = imported.length - kept
    const notes = []
    if (skipped) notes.push(`skipped ${skipped} bad row${skipped === 1 ? '' : 's'}`)
    if (past) notes.push(`${past} past the end of this file`)
    showToast(`Imported ${kept} marker${kept === 1 ? '' : 's'}${notes.length ? ` — ${notes.join(', ')}` : ''}`)
  }

  return {
    state, hasFile, hasSelection, totalDuration,
    markers, sliceCount, tooManySlices,
    isRange, markerEnd, markerLength,
    prefix, seqStart,
    addPoint, addRange,
    deleteMarker, clearMarkers, convertToRange, convertToPoint,
    setPlayhead, setSelection,
    editingId, draftName, setNameInput, startRename, commitRename, cancelRename,
    splitAtMarkers,
    exportRanges, isExporting, exportProgress,
    fileInput, exportLabels, importLabels,
  }
}
