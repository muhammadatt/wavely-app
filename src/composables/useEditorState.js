import { reactive, computed, ref, readonly, watch } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import {
  audioSegment,
  cloneSegments,
  getTimelineDuration,
  deleteRegion,
  trimToSelection,
  trimBefore,
  trimAfter,
  silenceRegion,
  insertSilence,
  selectionAfterInsert,
  splitAtPlayhead,
  segmentsWithin,
  insertSegments,
  replaceRegionWithBuffer,
} from '../audio/operations.js'
import {
  createMarker,
  addMarker as addMarkerTo,
  removeMarker,
  renameMarker,
  moveMarker,
  setMarkerEdge,
  makeRange,
  makePoint,
  mergeMarkers,
  rangesOf,
  isRange,
  markersAfterDelete,
  markersAfterTrimTo,
  markersAfterInsert,
  clampMarkers,
  normalizeMarkers,
  replaceSlices,
  MARKER_EPSILON,
} from '../audio/markers.js'
import { zeroCrossingIfLoaded } from '../audio/zeroCross.js'
import { stopPlayback } from '../audio/playback.js'
import { getDefaultOutputProfile, isOutputProfileLocked } from '../audio/presets.js'
import { createAudioContext, onContextStopped, resumeIfStopped } from '../platform/audioSession.js'
import { memoryBudget, shouldStreamRegion } from '../platform/memoryBudget.js'
import { setRegionStreamPolicy } from '../audio/regionStream.js'
import { setRenderedSourceHost, isRenderedSource, isPendingRendered, adoptRendered, sweepRendered, renderedFromStored } from '../audio/renderedSource.js'
import { createSourceStore } from '../platform/sourceStore.js'
import { hotWindows } from '../audio/hotWindows.js'
import { holdRegionAudio, setAfterLongRead } from '../audio/regionAudio.js'
import { setSourceStore, sourceInfo, holdChunks, setLostAudioHandler } from '../audio/sources.js'
import { setSourcePeakLookup } from '../audio/analysisWindow.js'
import { setApplyProgressListener } from '../audio/applyProgress.js'
import { createResidency } from '../platform/residency.js'
import { importStreamed, rewriteLostChunks } from '../audio/import/importFile.js'
import { decodeAudioFile } from '../audio/loader.js'
import { historyTrim, segmentBufferIds, unreferencedBufferIds } from '../audio/historyBudget.js'
import { restoreSegments } from '../audio/sessionSnapshot.js'
import { clipToMono } from '../audio/monoClip.js'
import { addClip, clipFileName, clipsWithinBudget, MAX_KEPT_CLIPS, compactClips } from '../audio/clips.js'
import { smoothJoins, toSample } from '../audio/joins.js'
import { edgeSettings } from './edgeSettings.js'

const UNDO_STACK_CAP = 50

/**
 * Multi-document model.
 *
 * A *document* is one timeline over one or more source buffers, with its own
 * selection, playhead, undo history, preset choice and processing job. The app
 * holds an ordered list of documents plus one active id.
 *
 * `state` (exported below) is a Proxy that forwards per-document fields to the
 * active document and everything else to `appState`. That keeps the shape every
 * component already reads — `state.segments`, `state.currentFile`, … — working
 * unchanged while the data underneath became per-document.
 */

// Fields that live on a document rather than on the app.
const DOC_FIELDS = new Set([
  'segments', 'selection', 'playhead', 'isPlaying', 'isLooping',
  'currentFile', 'selectedPreset', 'selectedOutputProfile', 'processingReport',
  'isProcessing', 'heldBy', 'processingMessage', 'processingStage', 'processingProgress',
  'undoCount', 'redoCount', 'status', 'name',
  'revision', 'savedRevision', 'markers',
])

// Returned for document fields when no document is open. The empty segments
// array is shared and never mutated — handing out a fresh [] on every read
// would retrigger every watcher that depends on it.
const EMPTY_SEGMENTS = Object.freeze([])
const EMPTY_MARKERS = Object.freeze([])
const DOC_FIELD_FALLBACKS = {
  segments: EMPTY_SEGMENTS,
  markers: EMPTY_MARKERS,
  selection: null,
  playhead: 0,
  isPlaying: false,
  isLooping: false,
  currentFile: null,
  selectedPreset: 'general_clean',
  selectedOutputProfile: 'podcast',
  processingReport: null,
  isProcessing: false,
  heldBy: null,
  processingMessage: '',
  processingStage: '',
  processingProgress: 0,
  undoCount: 0,
  redoCount: 0,
  status: 'empty',
  name: '',
  revision: 0,
  savedRevision: 0,
}

// App-level state — everything that is not per-document.
const appState = reactive({
  documents: [],
  activeDocumentId: null,
  // The file a switch is waiting on while its audio loads from disk, else null
  // (setActiveDocument). The active file stays active, and usable, meanwhile.
  // 'undo' | 'redo' while the active file waits for that step's audio to load
  // from disk (the step applies when it arrives).

  // The clipboards (audio/clips.js), newest first, and the id of the one Paste
  // inserts. Deliberately app-level: copying a region in one document and
  // pasting it into another is a real workflow (lifting room tone between
  // chapters), and it falls out for free by keeping this global.
  clips: [],
  clipId: null,

  // UI chrome — persists across document switches
  // Category id from src/ui/registry.js, or null. Also *is* "rail is open" —
  // there is no separate flag. Never compare against a literal here; the
  // registry owns the set of ids.
  activeTool: null,
  // Operation id the rail has drilled into, or null for the category list.
  railOperation: null,
  commandPaletteOpen: false,
  // Viewport coords of an open waveform context menu, or null. Position is
  // state rather than a component ref because the menu renders at the app root,
  // above the rail and the floating windows.
  contextMenu: null,
  // { docId } while the Save dialog is open for that document, else null.
  saveDialog: null,
  filesPanelOpen: false,
  // Set by Ctrl+E: the files panel opens with the active document already
  // ticked, so exporting the file in front of you is one keystroke and a click.
  filesPanelTickActive: false,
  toasts: [],
})

// Source store — all the decoded audio the editor holds, by buffer (source) id,
// each source cut into chunks (platform/sourceStore.js over bufferStore.js;
// design in docs/disk-backed-audio.md and -stage-2.md). App-level and
// shared across documents; ownership is tracked separately so closing a
// document can free the buffers no other document still references. It starts
// in memory only; `residency` (below) gives it a disk once memory runs short.
// DEV BUILDS ONLY: `localStorage['wavely:chunk-frames']` sets the chunk length,
// so `npm run smoke` and the autosave check run the whole editor on sources cut
// into many small chunks (a real chunk is 11 s, longer than their clips).
const devChunkFrames = import.meta.env?.DEV && typeof localStorage !== 'undefined'
  ? Math.floor(Number(localStorage.getItem('wavely:chunk-frames'))) || undefined
  : undefined
// Tests of the editor on many-chunk sources set this before importing the module.
const chunkFramesOverride = globalThis.__wavelyTestChunkFrames ?? devChunkFrames
const bufferStore = createSourceStore({ hotOnPut: true, ...(chunkFramesOverride > 0 ? { chunkFrames: chunkFramesOverride } : {}) })
// Segments name their audio by id; every reader resolves it here (audio/sources.js).
setSourceStore(bufferStore)
// A region's peak is read from these where a source has one (analysisWindow.js).
setSourcePeakLookup(id => peakCaches.get(id) ?? null)
// A long render says how far it has got (audio/applyProgress.js). One file
// renders at a time in practice; the bar never runs backwards.
setApplyProgressListener((fraction) => {
  for (const doc of appState.documents) {
    if (doc.isProcessing && fraction > (doc.processingProgress || 0)) doc.processingProgress = fraction
  }
})

// Bumped whenever a buffer moves in or out of memory. Nothing in a segment
// changes then, so a computed that depends on residency reads this.
const residentVersion = ref(0)

// Read-only view of the store for code that only looks buffers up. `get` is
// the whole AudioBuffer of a source stored as one chunk: it throws an
// EvictedBufferError for audio that is out of memory, and for a source in
// several chunks (read those through audio/sources.js).
const bufferPool = {
  get: id => bufferStore.buffer(id),
  has: id => bufferStore.has(id),
  keys: () => bufferStore.ids(),
}

// Bytes of decoded audio in memory, mirrored from the store's counters. Read
// by the import check (memoryBudget.js) before a file is decoded; a phone's tab
// is killed, not warned, when it runs out. poolSet / poolDelete are the ONLY
// ways buffers enter and leave the store. A buffer leaves when its document
// closes, or when nothing reaches it any more (releaseUnreferencedBuffers,
// after each undo step).
const poolBytes = ref(0)
// Bytes of audio with a copy on disk (in memory as well, or not).
const diskBytes = ref(0)
bufferStore.on('stats', (stats) => {
  poolBytes.value = stats.residentBytes
  diskBytes.value = stats.diskBytes
  if (stats.diskState !== 'unavailable') diskOpened.value = true
})

function poolSet(id, buffer) {
  bufferStore.put(id, buffer)
  residency.refresh()
}

function poolDelete(id) {
  if (!bufferStore.delete(id)) return
  bufferSourceFiles.delete(id)
  streamedSources.delete(id)
}

/** Decoded size of a pooled buffer, in memory or not; 0 when unknown. */
function poolBytesOf(id) {
  return bufferStore.meta(id)?.bytes ?? 0
}

// Map<bufferId, File> — the file an opened document's original buffer was
// decoded from. Session autosave stores these bytes rather than the decoded
// samples (a WAV is half their size, an MP3 a tenth) and decodes them again on
// restore. A File from a picker or a drop is backed by the disk, so holding it
// costs nothing.
const bufferSourceFiles = new Map()

// Sources opened by the streaming decoders (audio/import): written to disk a
// chunk at a time and never in memory whole. A lost chunk of one is decoded
// again the same way, and session autosave restores it the same way, so its
// samples are the ones first imported.
const streamedSources = new Set()

// What a streamed import runs on: the decode worker and the buffers its
// chunks land in. Tests put an in-process worker here (Node has neither).
let importEnv = {}

/** Replace the streamed import's worker / buffer makers. Returns the previous ones. */
export function setImportEnv(env) {
  const prev = importEnv
  importEnv = env ?? {}
  return prev
}

// Peak caches — Map<bufferId, { samplesPerPx, peaks }>
const peakCaches = new Map()
const peakCacheVersion = ref(0)

// Map<docId, Set<bufferId>> — which buffers each document brought into the pool.
const docBuffers = new Map()

// Map<docId, FileSystemFileHandle> — where each document last saved to.
//
// Held outside the reactive tree deliberately: a handle is a host object with
// internal slots, and calling createWritable() through a Vue proxy of one
// throws "Illegal invocation". Same reason the buffer pool lives out here.
const docSaveTargets = new Map()

// Map<docId, { bitDepth, sampleRate, fileName }> — the settings the last Save
// used, so a later Save (button / Ctrl+S) writes the same format silently.
const docSaveSettings = new Map()

// Map<docId, FileSystemFileHandle> — the file the document was opened from, when
// it came through the file-open API or a drag-drop that yielded a handle. Read
// access only until the user confirms a Save that replaces it. Outside the
// reactive tree for the same reason as docSaveTargets.
const docSourceHandles = new Map()

// Monotonic across every document, so a revision number identifies a timeline
// state uniquely and for the life of the session. A per-document counter would
// do for dirty-checking, but a global one means a stale revision can never
// collide with a live one after an undo/redo shuffle.
let revisionSeq = 0
// Bumped every time the active document changes, so a pinned job can tell
// "never left" from "left and came back" (pinActiveDocument).
let activationSeq = 0

// Map<docId, { undo: HistoryEntry[], redo: HistoryEntry[] }>, where a
// HistoryEntry is `{ segments, label, revision }` — the timeline as it stood
// *before* an operation, tagged with the name of the operation that displaced
// it. The label is what lets undo say which edit it just took back rather than
// only that something was undone; an entry with no label falls back to a bare
// "Undone". The revision travels with the segments so undoing back to the state
// that was last saved reports the document clean again — comparing stack depth
// instead cannot do that, because the 50-entry cap shifts the bottom off.
// Held outside the reactive tree: these are up to 50 full segment-array clones
// per document, and deep-reactive wrapping them is pure cost — nothing renders
// from history directly. The reactive `undoCount`/`redoCount` on the document
// are what drive canUndo/canRedo.
const docHistory = new Map()

/** How far round a join's time an edit reads (the 5 ms crossfade, with room), seconds. */
const EDIT_REACH_S = 0.05

// Files already told that their undo history was trimmed (see noteHistoryTrim).
const historyTrimNoticed = new Set()

// Sticky preset choice. A narrator mastering 20 chapters wants one preset
// across all of them, so a new document inherits the last explicit choice
// rather than resetting to the global default.
let lastPreset = 'general_clean'
let lastOutputProfile = 'podcast'

// AudioContext — created on first user gesture
let audioContext = null

const activeDocument = computed(
  () => appState.documents.find(d => d.id === appState.activeDocumentId) ?? null
)

// The compatibility proxy described above.
const state = new Proxy({}, {
  get(_target, key) {
    if (DOC_FIELDS.has(key)) {
      const doc = activeDocument.value
      return doc ? doc[key] : DOC_FIELD_FALLBACKS[key]
    }
    return appState[key]
  },
  set(_target, key, value) {
    if (DOC_FIELDS.has(key)) {
      const doc = activeDocument.value
      if (doc) doc[key] = value
      return true
    }
    appState[key] = value
    return true
  },
  has(_target, key) {
    return DOC_FIELDS.has(key) || key in appState
  },
  ownKeys() {
    return [...new Set([...Object.keys(appState), ...DOC_FIELDS])]
  },
  getOwnPropertyDescriptor() {
    return { enumerable: true, configurable: true }
  },
})

/**
 * History entries carry the selection that went with their timeline, and undo /
 * redo put it back. Undo used to CLEAR the selection, which made the common
 * loop — apply, Undo, change a setting, apply again to the same span —
 * impossible without re-selecting by hand (and Noise Reduction's held result,
 * keyed on the exact span, unreachable). Keeping the CURRENT selection instead
 * would be wrong: after a cut or paste is undone the timeline shifts, and a
 * selection made on the edited timeline would cover different audio. A saved
 * selection always belongs to the segments saved with it.
 */
function copySelection(sel) {
  return sel ? { start: sel.start, end: sel.end } : null
}

/** One history entry: the document's timeline and the selection that goes with it. */
function snapshot(doc, label, selection = doc.selection) {
  return {
    segments: cloneSegments(doc.segments),
    // Markers are part of the timeline's state: an undo that put the audio
    // back but left the markers where the edit moved them would leave every
    // name pointing at the wrong audio.
    markers: [...doc.markers],
    selection: copySelection(selection),
    label,
    revision: doc.revision,
    // Mastering and Convert Channels change these; undo must put them back, or
    // the file reports (and saves) a channel count its audio no longer has.
    channels: doc.currentFile?.channels,
    sampleRate: doc.currentFile?.sampleRate,
  }
}

/**
 * How much decoded audio ONE file's undo history may keep alive on its own
 * (historyBudget.js): half this device's memory budget — 512 MiB on a phone
 * with no reported memory, 2 GiB on a desktop. Reasoned, not measured.
 */
export const HISTORY_BUDGET_SHARE = 0.5
let historyBudgetBytes = Math.floor(memoryBudget() * HISTORY_BUDGET_SHARE)

/** Tests set a small budget; returns the previous one so they can put it back. */
export function setHistoryBudgetBytes(bytes) {
  const prev = historyBudgetBytes
  historyBudgetBytes = bytes
  return prev
}

/**
 * With a working disk, older undo steps live there, so the allowance is the
 * disk's: 8 GiB, or a quarter of the storage this browser offers the site
 * when that is less (openAudioDisk reads it). Never under the memory
 * allowance. Reasoned, not measured.
 */
export const DISK_HISTORY_BUDGET_MAX = 8 * 1024 ** 3
export const DISK_HISTORY_QUOTA_SHARE = 0.25
let diskHistoryBudgetBytes = DISK_HISTORY_BUDGET_MAX

/** Tests set a small budget; returns the previous one so they can put it back. */
export function setDiskHistoryBudgetBytes(bytes) {
  const prev = diskHistoryBudgetBytes
  diskHistoryBudgetBytes = bytes
  return prev
}

/**
 * What one file's undo history may hold right now. While the disk takes
 * writes it is the disk's allowance; with no disk, or once it is full or has
 * failed, the memory one, exactly as before audio could leave memory.
 */
function historyBudgetNow() {
  if (bufferStore.stats.diskState !== 'ok') return historyBudgetBytes
  return Math.max(historyBudgetBytes, diskHistoryBudgetBytes)
}

/**
 * Buffers that cost history nothing: every open file's timeline, the current
 * clipboard and the kept ones. Older clipboards share history's allowance
 * (enforceClipBudget), or the two could fill the device's budget between them.
 */
function liveBufferIds() {
  const ids = new Set()
  for (const d of appState.documents) segmentBufferIds(d.segments, ids)
  for (const c of appState.clips) {
    if (c.id === appState.clipId || c.kept) segmentBufferIds(c.segments, ids)
  }
  return ids
}

/** Every segment list the editor holds: clipboards, timelines, undo and redo steps. */
function allSegmentLists() {
  const lists = appState.clips.map(c => c.segments)
  for (const d of appState.documents) lists.push(d.segments)
  for (const h of docHistory.values()) {
    for (const e of h.undo) lists.push(e.segments)
    for (const e of h.redo) lists.push(e.segments)
  }
  return lists
}

/**
 * What must stay in memory right now (audio/hotWindows.js): a few chunks of
 * the active file — round its playhead, its selection's edges and its loop —
 * the edges of the current clipboard, and whole, the audio of any file with
 * processing in flight. Everything else may be on disk; what reads it loads it
 * first (audio/regionAudio.js, the playback scheduler).
 */
function hotBufferIds() {
  return hotWindows({
    documents: appState.documents,
    activeDocumentId: appState.activeDocumentId,
    clips: appState.clips,
    clipId: appState.clipId,
    shapeOf: id => bufferStore.shape(id),
  })
}

/**
 * How much decoded audio stays in memory before other files' audio is moved
 * to disk: half the device's memory budget (512 MiB on a phone that reports no
 * memory, 2 GiB on a desktop). Reasoned, not measured.
 */
export const RESIDENT_BUDGET_SHARE = 0.5

// The disk itself, once open: a streamed Save writes its file beside the audio there.
let audioDisk = null

/** This tab's audio on disk (platform/spillStore.js), opened the first time memory runs short. */
async function openAudioDisk() {
  if (typeof window === 'undefined') return null
  const { openSpillStore } = await import('../platform/spillStore.js')
  const disk = await openSpillStore({ sessionId: uuidv4() })
  audioDisk = disk
  if (disk) {
    try {
      const { quota } = await navigator.storage.estimate()
      if (quota > 0) diskHistoryBudgetBytes = Math.min(DISK_HISTORY_BUDGET_MAX, Math.floor(quota * DISK_HISTORY_QUOTA_SHARE))
    } catch { /* keep the default */ }
  }
  return disk
}

// Decides when other files' audio leaves memory (platform/residency.js). Under
// half the resident budget it does nothing at all, and opens no disk.
const residency = createResidency({
  store: bufferStore,
  hotIds: hotBufferIds,
  budgetBytes: Math.floor(memoryBudget() * RESIDENT_BUDGET_SHARE),
  openDisk: openAudioDisk,
  onDiskTrouble: (state) => {
    // Nothing is lost: what could not be written is still in memory. Undo goes
    // back to its memory allowance, which may let older steps go.
    console.warn(`Audio disk cache stopped (${state}):`, bufferStore.lastDiskError)
    diskTroubleHandler?.(state)
  },
})

// Set by the composable: trims every file's history to the memory allowance.
let diskTroubleHandler = null

/** Tests set a small budget; returns the previous one so they can put it back. */
export function setResidentBudgetBytes(bytes) {
  const prev = residency.budgetBytes
  residency.setBudget(bytes)
  return prev
}

async function redecodeLostBuffer(id) {
  const file = bufferSourceFiles.get(id)
  const meta = bufferStore.meta(id)
  if (!file || !meta || !audioContext) return false
  if (streamedSources.has(id)) {
    try {
      return await rewriteLostChunks(file, { store: bufferStore, id, ...importEnv })
    } catch (err) {
      console.warn(`Couldn't decode the original of buffer ${id} again:`, err)
      return false
    }
  }
  try {
    const buffer = await decodeAudioFile(file, audioContext, importEnv)
    if (buffer.length !== meta.length || buffer.numberOfChannels !== meta.channels || buffer.sampleRate !== meta.sampleRate) return false
    if (!bufferStore.has(id)) return false
    poolSet(id, buffer)
    return true
  } catch (err) {
    console.warn(`Couldn't decode the original of buffer ${id} again:`, err)
    return false
  }
}

// A streamed render writes its output into the store before anything
// references it (audio/renderedSource.js); this is how one is deleted.
setRenderedSourceHost({
  remove: (id) => {
    poolDelete(id)
    peakCaches.delete(id)
  },
})

/**
 * Dev builds: `localStorage['wavely:stream-apply'] = '1'` streams every
 * region render, whatever its length, so the path can be driven with short
 * files (`npm run smoke`, `npm run apply:check`).
 */
function forceStreamApply() {
  try {
    return !!import.meta.env?.DEV && globalThis.localStorage?.getItem('wavely:stream-apply') === '1'
  } catch {
    return false
  }
}

// A region too long to hold is worked on a window at a time, its result
// written straight to disk (audio/regionStream.js). That needs the disk.
setAfterLongRead(() => residency.refresh())
setRegionStreamPolicy({
  budgetBytes: () => memoryBudget(),
  // A long read loads chunk after chunk; this lets the cold ones leave again.
  afterRead: () => residency.refresh(),
  shouldStream: async (bytes) => {
    if (!forceStreamApply() && !shouldStreamRegion({ bytes, budgetBytes: memoryBudget() })) return false
    return (await residency.ensureDisk()) && bufferStore.stats.diskState === 'ok'
  },
  // A file being made for the user (audio/streamedSave.js); null with no disk of ours.
  openOutput: () => (audioDisk?.output ? audioDisk.output(uuidv4()) : null),
})

// Set by the composable: what to do about a source that cannot be brought back.
let lostAudioGone = null

// A chunk's disk copy is gone. The file it was opened from is decoded again
// when we still hold it; otherwise whatever only history or a clipboard held
// of it is dropped, and the read that asked fails.
setLostAudioHandler(async (id) => {
  if (await redecodeLostBuffer(id)) return true
  lostAudioGone?.(id)
  return false
})

/**
 * Tell the store what is hot, and bring the hot chunks that are on disk back:
 * being hot keeps a chunk once it is in memory, it does not load it. Runs when
 * the playhead crosses into another chunk, the selection or the loop changes,
 * or another file or clipboard becomes current.
 */
function warmWindows() {
  residency.syncHot()
  if (bufferStore.stats.diskState === 'unavailable') return
  for (const [id, numbers] of hotBufferIds().chunks) {
    for (const n of numbers) {
      if (bufferStore.chunkResident(id, n)) continue
      const held = holdChunks(id, n, n, 'window')
      held.ready.then(held.release, (err) => {
        held.release()
        console.warn('Could not load audio near the playhead:', err)
      })
    }
  }
  residency.refresh()
}

// Which chunks the windows cover, as a string, so the watcher below runs only
// when the answer changes (the playhead moves every frame while playing).
// Nothing ever left memory before a disk was opened: no work until then.
const diskOpened = ref(false)
function windowKey() {
  if (!diskOpened.value) return ''
  const { sources, chunks } = hotBufferIds()
  let key = [...sources].join(',')
  for (const [id, numbers] of chunks) key += `|${id}:${[...numbers].join(',')}`
  return key
}
watch(windowKey, warmWindows, { flush: 'sync' })

// A segment names its audio by id and holds none of it, so moving a chunk out
// of memory or back touches no timeline, undo step or clipboard.
bufferStore.on('evicted', () => { residentVersion.value++ })
bufferStore.on('loaded', () => { residentVersion.value++ })

if (import.meta.env?.DEV && typeof window !== 'undefined') {
  import('../platform/bufferDebug.js').then(m => m.installBufferDebug({
    store: bufferStore, residency, allSegmentLists, activeSegments: () => activeDocument.value?.segments ?? [],
    isStreamed: id => streamedSources.has(id),
  }))
  import('../platform/oversamplerBench.js').then(m => m.installOversamplerBench())
}

/**
 * Drop pool buffers nothing reaches any more — no timeline, no history step of
 * any file, not a clipboard — so the browser can reclaim them. Until this
 * existed a buffer left the pool only when its file closed, so every apply's
 * output stayed in memory after undo had long forgotten it.
 */
function releaseUnreferencedBuffers() {
  for (const id of unreferencedBufferIds([...bufferPool.keys()], allSegmentLists())) {
    // A streamed render's output, written and about to be committed.
    if (isPendingRendered(id)) continue
    poolDelete(id)
    peakCaches.delete(id)
    for (const owned of docBuffers.values()) owned.delete(id)
  }
}

/**
 * Push an undo entry for an edit about to happen to `doc`, and invalidate redo.
 * History is then trimmed from the oldest step to its byte budget (the newest
 * step always stays) and to UNDO_STACK_CAP steps. Returns how many steps the
 * byte budget dropped, so the caller can say so.
 */
function recordUndo(doc, label, selection = doc.selection) {
  const h = historyFor(doc.id)
  h.undo.push(snapshot(doc, label, selection))
  if (h.undo.length > UNDO_STACK_CAP) h.undo.shift()
  h.redo.length = 0
  const drop = enforceHistoryBudget(doc)
  doc.revision = ++revisionSeq
  doc.redoCount = 0
  return drop
}

/**
 * Trim `doc`'s undo history to its byte budget and release what that frees.
 * Run when a step is recorded AND again once an apply has committed: before
 * the commit, the buffer being replaced is still on the timeline and counts as
 * live, so a check at record time alone lets history run one step over.
 * Returns how many steps were dropped.
 */
function enforceHistoryBudget(doc) {
  const h = historyFor(doc.id)
  const { drop } = historyTrim({
    undo: h.undo,
    redo: h.redo,
    liveIds: liveBufferIds(),
    bytesOf: id => poolBytesOf(id),
    budgetBytes: historyBudgetNow(),
  })
  if (drop > 0) h.undo.splice(0, drop)
  enforceClipBudget()
  releaseUnreferencedBuffers()
  doc.undoCount = h.undo.length
  return drop
}

/** Buffers a file plays, and with them the ones any file's undo history holds. */
function fileBufferIds() {
  const playing = new Set()
  for (const d of appState.documents) segmentBufferIds(d.segments, playing)
  const held = new Set(playing)
  for (const h of docHistory.values()) {
    for (const e of h.undo) segmentBufferIds(e.segments, held)
    for (const e of h.redo) segmentBufferIds(e.segments, held)
  }
  return { playing, held }
}

/**
 * Bytes of MEMORY that only the clipboards hold: what clearing them frees.
 * A clipboard whose audio is on disk holds none.
 */
function clipOnlyBytes() {
  const { held } = fileBufferIds()
  const ids = new Set()
  for (const c of appState.clips) segmentBufferIds(c.segments, ids)
  let bytes = 0
  for (const id of ids) {
    if (held.has(id)) continue
    // What is in memory of it, to the nearest chunk.
    const m = bufferStore.meta(id)
    if (m?.residentChunks) bytes += Math.round(m.bytes * m.residentChunks / m.chunks)
  }
  return bytes
}

/**
 * Move everything nothing is using to disk NOW, whatever the budget, to make
 * room for a file about to be opened. What stays is what cannot leave: the
 * chunks round the active file's playhead and selection, the current
 * clipboard's edges, and pins. With no disk it changes nothing.
 * @returns {Promise<number>} bytes of audio still in memory
 */
async function freeMemory() {
  await residency.evictCold()
  return poolBytes.value
}

/**
 * Cut the clipboards down to the audio they play, then let go of the oldest
 * once they pass what undo history has left of the allowance the two share.
 */
function enforceClipBudget() {
  if (!appState.clips.length) return
  const { playing, held } = fileBufferIds()
  if (typeof AudioBuffer !== 'undefined') {
    const added = compactClips(appState.clips, {
      heldIds: held,
      makeBuffer: (numberOfChannels, length, sampleRate) => new AudioBuffer({ numberOfChannels, length, sampleRate }),
    })
    for (const { id, buffer, peaks } of added) {
      poolSet(id, buffer)
      peakCaches.set(id, peaks)
    }
    if (added.length) peakCacheVersion.value++
  }
  let history = 0
  for (const id of held) if (!playing.has(id)) history += poolBytesOf(id)
  const fitted = clipsWithinBudget(appState.clips, {
    currentId: appState.clipId,
    liveIds: held,
    bytesOf: id => poolBytesOf(id),
    budgetBytes: Math.max(0, historyBudgetNow() - history),
  })
  if (fitted.length < appState.clips.length) appState.clips = fitted
}

function historyFor(docId) {
  let h = docHistory.get(docId)
  if (!h) {
    h = { undo: [], redo: [] }
    docHistory.set(docId, h)
  }
  return h
}

function buffersFor(docId) {
  let s = docBuffers.get(docId)
  if (!s) {
    s = new Set()
    docBuffers.set(docId, s)
  }
  return s
}

/**
 * Thrown by a pinned job's `check()` when the active document is no longer the
 * one the job started on. Its message is what the user should be told.
 */
export class DocumentSwitchedError extends Error {
  constructor(what) {
    super(`${what} was not applied: you switched files while it rendered`)
    this.name = 'DocumentSwitchedError'
  }
}

/**
 * The timeline of the file an apply was pinned to CHANGED while it rendered —
 * an edit (a Trim, Cut, Undo…) or another apply's commit (a second Apply
 * clicked while the first was still measuring, before startProcessing). The
 * apply would splice its render at the times it captured into a timeline that
 * has since moved, so it is refused the same way a file switch is. "Changed",
 * not "edited": the user may have made no edit at all. A subclass, so every
 * apply that already shows a DocumentSwitchedError's message shows this one.
 */
export class DocumentEditedError extends DocumentSwitchedError {
  constructor(what) {
    super(what)
    this.message = `${what} was not applied: the file changed while it rendered`
    this.name = 'DocumentEditedError'
  }
}

export function useEditorState() {
  // Computed
  const totalDuration = computed(() => getTimelineDuration(state.segments))
  const hasSelection = computed(() => state.selection !== null)
  const currentClip = computed(() => appState.clips.find(c => c.id === appState.clipId) ?? null)
  const hasClipboard = computed(() => !!currentClip.value?.segments.length)
  const canUndo = computed(() => state.undoCount > 0)
  const canRedo = computed(() => state.redoCount > 0)
  const hasFile = computed(() => state.currentFile !== null)

  const documents = computed(() => appState.documents)
  const documentCount = computed(() => appState.documents.length)
  const activeDoc = activeDocument

  // AudioContext management
  function getAudioContext() {
    if (!audioContext) {
      // The playback audio session is NOT claimed here: this context also
      // decodes imports, and claiming it would pause the user's music the moment
      // a file is opened. startPlayback() claims it when sound starts.
      audioContext = createAudioContext()
      // A call or another app stopped the audio: stop the transport to match,
      // so the next Play (a click, which iOS needs) resumes it cleanly.
      onContextStopped(audioContext, () => {
        stopPlayback()
        for (const doc of appState.documents) doc.isPlaying = false
      })
    }
    // 'interrupted' too (Safari, after a call or another app took the audio).
    resumeIfStopped(audioContext)
    return audioContext
  }

  // ── Undo/Redo ──────────────────────────────────────────────────────────────
  /**
   * Snapshot the timeline before an edit. `label` names the operation about to
   * happen so undo can report what it took back — every edit already tells the
   * user what it did via a toast, and an undo that says nothing is the one step
   * in the loop with no feedback.
   *
   * It is used verbatim, as the tail of "Undid …", so it is written the way it
   * should read there: ordinary operations lower case ("cut", "trim to
   * selection"), anything opening with a name in its own case ("VoiceRx",
   * "Scheps Parallel"). Deriving that mechanically is not possible — "Scheps"
   * and "Silence" are the same shape — so it is not attempted.
   */
  function pushUndo(label = '') {
    const doc = activeDocument.value
    if (!doc) return
    noteHistoryTrim(doc, recordUndo(doc, label))
  }

  /**
   * Say once per file that older undo steps were let go to save memory —
   * otherwise Undo just stops earlier than the user expects, with no reason.
   */
  function noteHistoryTrim(doc, dropped) {
    if (!(dropped > 0) || historyTrimNoticed.has(doc.id)) return
    historyTrimNoticed.add(doc.id)
    showToast('Older undo steps were cleared to free memory. Recent steps can still be undone.', 8000)
  }

  /**
   * Move one entry from `from` to `to`, saving the current state in its place.
   * The label travels with the state it belongs to: the entry going onto the
   * other stack is the result of that same operation, so the reverse step can
   * name it too.
   */
  function stepHistory(from, to) {
    const doc = activeDocument.value
    if (!doc || from.length === 0) return null
    const entry = from.pop()
    to.push(snapshot(doc, entry.label))
    doc.segments = entry.segments
    doc.markers = entry.markers ?? []
    doc.revision = entry.revision
    doc.currentFile.channels = entry.channels
    doc.currentFile.sampleRate = entry.sampleRate
    doc.selection = copySelection(entry.selection)
    // The playhead is not part of history (restoring it would yank it back
    // after the user has moved on) and is left where it is — it is the paste
    // point, and Play starts at a selection's start regardless — except that it
    // must stay on a timeline the undo may have shortened.
    const dur = getTimelineDuration(doc.segments)
    if (doc.playhead > dur) doc.playhead = dur
    const h = historyFor(doc.id)
    doc.undoCount = h.undo.length
    doc.redoCount = h.redo.length
    return entry
  }

  /** The hot set changed (a file, a step or a clipboard became current): tell the store, load what it needs. */
  function refreshResidency() {
    warmWindows()
  }

  /**
   * A step's audio is gone from disk. That step can never be applied, and
   * neither can anything behind it on its stack, so both go, and we say so.
   */
  function dropLostSteps(doc, lostId) {
    const h = docHistory.get(doc.id)
    if (!h || !lostId) return 0
    // A step is dropped only when the timeline no longer plays that audio:
    // otherwise undoing to it loses nothing the file has not lost already.
    if (doc.segments.some(seg => seg.sourceBufferId === lostId)) return 0
    let dropped = 0
    for (const stack of [h.undo, h.redo]) {
      let last = -1
      stack.forEach((e, i) => { if (e.segments.some(seg => seg.sourceBufferId === lostId)) last = i })
      if (last < 0) continue
      stack.splice(0, last + 1)
      dropped += last + 1
    }
    if (!dropped) return 0
    doc.undoCount = h.undo.length
    doc.redoCount = h.redo.length
    releaseUnreferencedBuffers()
    showToast('Some undo steps could not be loaded and were removed. Your file is not affected.', 8000, { tone: 'warn' })
    return dropped
  }

  function finishStep(kind) {
    const doc = activeDocument.value
    const h = historyFor(doc.id)
    const entry = kind === 'undo' ? stepHistory(h.undo, h.redo) : stepHistory(h.redo, h.undo)
    if (!entry) return false
    if (kind === 'undo') showToast(entry.label ? `Undid ${entry.label}` : 'Undone')
    else showToast(entry.label ? `Redid ${entry.label}` : 'Redone')
    refreshResidency()
    return true
  }

  /**
   * Undo or redo one step. A pointer change: a step holds segments, and
   * segments hold no audio, so nothing is loaded and nothing waits.
   * @returns {boolean} whether a step was applied
   */
  function historyStep(kind) {
    const doc = activeDocument.value
    if (!doc || editBlockedByProcessing()) return false
    return finishStep(kind)
  }

  // Audio that could not be brought back: the undo steps and clipboards that
  // need it go, with a toast. A timeline that plays it keeps its segments;
  // reading them fails, and says so where it happens (Play, an apply, Save).
  lostAudioGone = (id) => {
    for (const doc of appState.documents) dropLostSteps(doc, id)
    const lost = appState.clips.filter(c => c.segments.some(seg => seg.sourceBufferId === id))
    if (lost.length) {
      for (const c of lost) removeClip(c.id)
      showToast('A clipboard could not be loaded and was removed.', 8000, { tone: 'warn' })
    }
  }

  const undo = () => historyStep('undo')
  const redo = () => historyStep('redo')

  diskTroubleHandler = () => {
    for (const doc of appState.documents) noteHistoryTrim(doc, enforceHistoryBudget(doc))
  }

  // ── Buffer pool ────────────────────────────────────────────────────────────
  /**
   * Add a buffer to the pool, owned by `docId` (defaults to the active
   * document). Ownership decides who can free it on close.
   */
  function addBuffer(id, buffer, docId = appState.activeDocumentId) {
    poolSet(id, buffer)
    if (docId) buffersFor(docId).add(id)
  }

  function getBuffer(id) {
    return bufferPool.get(id)
  }

  function setPeakCache(bufferId, cache) {
    peakCaches.set(bufferId, cache)
    peakCacheVersion.value++
  }

  function getPeakCache(bufferId) {
    return peakCaches.get(bufferId)
  }

  // ── Documents ──────────────────────────────────────────────────────────────
  function makeDocument(name, audioBuffer, sourceFormat = null, bufferId = uuidv4()) {
    const docId = uuidv4()
    const openedAt = ++revisionSeq

    const segment = audioSegment({ bufferId, duration: audioBuffer.duration })

    return {
      id: docId,
      bufferId,
      name,
      status: 'ready', // 'ready' | 'processing' | 'error'
      segments: [segment],
      markers: [],
      selection: null,
      playhead: 0,
      isPlaying: false,
      isLooping: false,
      currentFile: {
        name,
        duration: audioBuffer.duration,
        sampleRate: audioBuffer.sampleRate,
        channels: audioBuffer.numberOfChannels,
        // The file as it was on disk (depth, rate, container) — read from its
        // header at import, since decoding forgets it. Null when unknown.
        sourceFormat,
      },
      selectedPreset: lastPreset,
      selectedOutputProfile: lastOutputProfile,
      processingReport: null,
      isProcessing: false,
      heldBy: null,
      processingMessage: '',
      processingStage: '',
      processingProgress: 0,
      undoCount: 0,
      redoCount: 0,
      // A freshly imported document matches the bytes it was read from, so it
      // opens clean — both counters start on the same revision. "Never saved
      // *by us*" is a different question, and it is answered by the absence of
      // a save target, not by this pair.
      revision: openedAt,
      savedRevision: openedAt,
    }
  }

  /**
   * Create a document from a decoded buffer and make it active.
   * @returns {{ docId: string, bufferId: string }}
   */
  function createDocument(name, audioBuffer, { activate = true, sourceFormat = null, sourceHandle = null, sourceFile = null, unsaved = false, source = null } = {}) {
    // `source`: audio already in the store, named by id: a streamed import's
    // result, or a rendered source (a server result decoded to disk).
    const shape = source
      ? { duration: source.length / source.sampleRate, sampleRate: source.sampleRate, numberOfChannels: source.channels ?? source.numberOfChannels }
      : audioBuffer
    const doc = makeDocument(name, shape, sourceFormat, source?.id)
    // A rendered source (a server result decoded to disk) is on a timeline now.
    if (source) adoptRendered(source)
    // Audio that exists nowhere on disk (a server result with no file to land
    // on) opens unsaved, so autosave keeps it and closing it asks first.
    if (unsaved) doc.savedRevision = -1
    if (sourceHandle) docSourceHandles.set(doc.id, sourceHandle)
    appState.documents.push(doc)

    if (source) residency.refresh()
    else poolSet(doc.bufferId, audioBuffer)
    if (sourceFile) bufferSourceFiles.set(doc.bufferId, sourceFile)
    buffersFor(doc.id).add(doc.bufferId)
    historyFor(doc.id)

    if (activate) setActiveDocument(doc.id)
    return { docId: doc.id, bufferId: doc.bufferId }
  }

  /**
   * Whether a file can be opened without holding it in memory: there is a
   * working audio disk to stream it to. Opens the disk if it is not open yet.
   */
  async function canStreamImport() {
    return (await residency.ensureDisk()) && bufferStore.stats.diskState === 'ok'
  }

  /**
   * Decode a file straight into the store, a chunk at a time (audio/import/
   * importFile.js), with its peak cache. Nothing references the new source
   * yet: the caller opens a document on it in the same turn.
   * @returns {Promise<{ ok: boolean, id: string, reason?: string, message?: string, length?: number, sampleRate?: number, channels?: number }>}
   */
  async function importStreamedSource(file, { id = uuidv4(), kind = null, onProgress = null, signal = null, env = {} } = {}) {
    const ctx = getAudioContext()
    if (!(await canStreamImport())) return { ok: false, id, reason: 'disk', message: 'There is no storage to open the file from' }
    const result = await importStreamed(file, { store: bufferStore, id, targetRate: ctx.sampleRate, kind, onProgress, signal, ...importEnv, ...env })
    if (!result.ok) return { ...result, id }
    streamedSources.add(id)
    bufferSourceFiles.set(id, file)
    peakCaches.set(id, result.peaks)
    return { ok: true, id, length: result.length, sampleRate: result.sampleRate, channels: result.channels, sourceRate: result.sourceRate }
  }

  /**
   * Decode a file straight into the store and hand it back as a RENDERED
   * SOURCE (audio/renderedSource.js), for `replaceRegion` or `createDocument`
   * to take: a server result too long to decode in memory
   * (composables/serverResult.js). Pending until it is committed.
   * @returns {Promise<{ ok: true, rendered: object } | { ok: false, reason: string, message: string }>}
   */
  async function importRenderedSource(file, options) {
    const result = await importStreamedSource(file, options)
    if (!result.ok) return result
    return { ok: true, rendered: renderedFromStored({ ...result, peaks: peakCaches.get(result.id) ?? null }) }
  }

  /** Open a file as a document through the streaming decoders. See importStreamedSource. */
  async function importStreamedDocument(file, { name = file.name, activate = true, sourceFormat = null, sourceHandle = null, ...options } = {}) {
    const result = await importStreamedSource(file, options)
    if (!result.ok) return result
    const { docId, bufferId } = createDocument(name, null, { activate, sourceFormat, sourceHandle, sourceFile: file, source: result })
    return { ...result, docId, bufferId }
  }

  /** Whether a source was opened by the streaming decoders. */
  function isStreamedSource(id) {
    return streamedSources.has(id)
  }

  function getDocument(docId) {
    return appState.documents.find(d => d.id === docId) ?? null
  }

  /**
   * Re-open a document session autosave kept (sessionSnapshot.js): its
   * timeline over buffers loaded back from storage. It opens UNSAVED — its
   * edits were never written to disk — with a fresh, empty undo history, and
   * with no source file handle, so its first Save asks where to write.
   *
   * @param {object} snapshot  one of a manifest's `docs`
   * @param {Map<string, AudioBuffer>} buffers  every buffer its segments use
   * @param {{ sourceFiles?: Map<string, File>, activate?: boolean }} [opts]
   */
  function restoreDocument(snapshot, buffers, { sourceFiles = new Map(), activate = false } = {}) {
    const segments = restoreSegments(snapshot, buffers)
    const first = segments.find(s => s.sourceBufferId) ?? null
    const doc = makeDocument(snapshot.name, buffers.get(first?.sourceBufferId) ?? { duration: 0, sampleRate: 44100, numberOfChannels: 1 }, snapshot.sourceFormat)
    doc.bufferId = first?.sourceBufferId ?? doc.bufferId
    doc.segments = segments
    doc.currentFile.duration = getTimelineDuration(segments)
    // Not the first clip's count: a stereo file can open with a pasted mono
    // clip, or hold nothing else (Convert Channels). Older snapshots carry no
    // count, and the widest clip is the closest answer.
    doc.currentFile.channels = snapshot.channels ?? Math.max(1, ...segments.map(s => buffers.get(s.sourceBufferId)?.numberOfChannels ?? 1))
    doc.selection = snapshot.selection
    doc.playhead = Math.min(snapshot.playhead ?? 0, doc.currentFile.duration)
    // Clamped like an imported label file: a snapshot written before a
    // restore that loses its tail must not leave markers past the end.
    doc.markers = clampMarkers(snapshot.markers ?? [], doc.currentFile.duration)
    if (snapshot.selectedPreset) doc.selectedPreset = snapshot.selectedPreset
    if (snapshot.selectedOutputProfile) doc.selectedOutputProfile = snapshot.selectedOutputProfile
    // Unsaved: these edits exist nowhere on disk.
    doc.revision = ++revisionSeq
    doc.savedRevision = -1
    appState.documents.push(doc)

    const owned = buffersFor(doc.id)
    for (const [id, buffer] of buffers) {
      if (!segments.some(s => s.sourceBufferId === id)) continue
      // A clip opened as a file plays audio the store already holds.
      if (!bufferStore.has(id)) {
        // A streamed file is in the store already; only its description comes here.
        if (buffer.streamed) throw new Error(`the audio of buffer ${id} is not in the store`)
        poolSet(id, buffer)
      }
      owned.add(id)
      if (sourceFiles.has(id)) bufferSourceFiles.set(id, sourceFiles.get(id))
    }
    historyFor(doc.id)
    if (activate) setActiveDocument(doc.id)
    return doc.id
  }

  /** The file a buffer was decoded from, when it came straight from one (see bufferSourceFiles). */
  function getBufferSourceFile(bufferId) {
    return bufferSourceFiles.get(bufferId) ?? null
  }

  /**
   * Stop treating a file as the buffer's bytes — it can no longer be read (the
   * original was replaced by a Save, moved or deleted on disk). Autosave then
   * stores the decoded samples instead.
   */
  function forgetBufferSourceFile(bufferId) {
    bufferSourceFiles.delete(bufferId)
  }

  /** Make `docId` the active file now. Its audio must be in memory. */
  function activateDocument(docId) {
    // Playback is a module singleton keyed to whatever segments were scheduled;
    // leaving it running would play the old document over the new one.
    stopPlayback()
    const prev = activeDocument.value
    if (prev) prev.isPlaying = false
    appState.activeDocumentId = docId
    activationSeq++
    refreshResidency()
  }

  /**
   * Switch to another file. A pointer change: nothing is loaded first. The
   * chunks round its playhead and selection come back in the background, and
   * whatever reads more (Play, a zoomed-in redraw, an apply) loads what it reads.
   * @returns {boolean} whether the file is now the active one
   */
  function setActiveDocument(docId) {
    if (appState.activeDocumentId === docId) return true
    if (!appState.documents.some(d => d.id === docId)) return false
    // An apply that reads the active file as it renders holds it active until
    // it ends (startProcessing's `pin`). It used to run to the end — minutes on
    // a long file — and then refuse to commit because the file had changed.
    const held = appState.documents.find(d => d.isProcessing && d.heldBy)
    if (held) {
      showToast(`${held.heldBy} is still working on ${held.name}. You can switch files when it finishes.`, 5000, { tone: 'warn' })
      return false
    }
    activateDocument(docId)
    return true
  }

  /**
   * True when the document has edits that closing it would discard.
   *
   * This is the *saved* question, not the *edited* one: a document edited and
   * then written to disk is clean, and so is one undone back to the state it
   * was saved in. Both were false under the old "has any undo history" test,
   * which could only ever go one way.
   */
  function documentHasUnsavedWork(docId) {
    const doc = getDocument(docId)
    return !!doc && doc.revision !== doc.savedRevision
  }

  /** True when any open document has unsaved edits. */
  const anyUnsavedWork = computed(() =>
    appState.documents.some(d => d.revision !== d.savedRevision)
  )

  /**
   * Record that the document's timeline at `revision` (default: now) is what's
   * on disk. A Save passes the revision it rendered, so an edit made while it
   * encoded stays unsaved.
   */
  function markDocumentSaved(docId, revision) {
    const doc = getDocument(docId)
    if (doc) doc.savedRevision = revision ?? doc.revision
  }

  /** The file handle this document last saved to, or undefined. */
  function getSaveTarget(docId) {
    return docSaveTargets.get(docId)
  }

  function setSaveTarget(docId, handle) {
    docSaveTargets.set(docId, handle)
  }

  /** The settings the last Save of this document used, or undefined. */
  function getSaveSettings(docId) {
    return docSaveSettings.get(docId)
  }

  function setSaveSettings(docId, settings) {
    docSaveSettings.set(docId, { ...settings })
  }

  /** The handle of the file this document was opened from, or undefined. */
  function getSourceHandle(docId) {
    return docSourceHandles.get(docId)
  }

  function closeDocument(docId) {
    const idx = appState.documents.findIndex(d => d.id === docId)
    if (idx === -1) return

    // Free buffers this document owns that no *other* document references.
    // Checking the other documents' sets directly rather than keeping a
    // refcount avoids a second structure that could drift out of sync, and the
    // scan is trivial at these document counts.
    const owned = docBuffers.get(docId)
    if (owned) {
      const clipped = new Set()
      for (const c of appState.clips) segmentBufferIds(c.segments, clipped)
      for (const bufferId of owned) {
        // A clipboard still plays from it: releaseUnreferencedBuffers frees it
        // once that clip goes.
        let stillUsed = clipped.has(bufferId)
        for (const [otherDocId, set] of docBuffers) {
          if (otherDocId !== docId && set.has(bufferId)) { stillUsed = true; break }
        }
        if (!stillUsed) {
          poolDelete(bufferId)
          peakCaches.delete(bufferId)
        }
      }
    }
    docBuffers.delete(docId)
    docHistory.delete(docId)
    historyTrimNoticed.delete(docId)
    docSaveTargets.delete(docId)
    docSaveSettings.delete(docId)
    docSourceHandles.delete(docId)

    const wasActive = appState.activeDocumentId === docId
    appState.documents.splice(idx, 1)
    enforceClipBudget()
    releaseUnreferencedBuffers()

    if (wasActive) {
      stopPlayback()
      appState.activeDocumentId = null
      activationSeq++
      // Prefer the tab that slid into this slot, else the one before it.
      const next = appState.documents[idx] ?? appState.documents[idx - 1] ?? null
      if (next) setActiveDocument(next.id)
    }
    residency.refresh()
    peakCacheVersion.value++
  }

  function closeDocuments(docIds) {
    for (const id of [...docIds]) closeDocument(id)
  }

  function renameDocument(docId, name) {
    const doc = getDocument(docId)
    if (!doc || !name.trim()) return
    doc.name = name.trim()
    if (doc.currentFile) doc.currentFile.name = name.trim()
  }

  function reorderDocument(fromIndex, toIndex) {
    const docs = appState.documents
    if (fromIndex < 0 || fromIndex >= docs.length) return
    const clamped = Math.max(0, Math.min(toIndex, docs.length - 1))
    const [moved] = docs.splice(fromIndex, 1)
    docs.splice(clamped, 0, moved)
  }

  /** Step through documents by offset, wrapping at both ends. */
  function cycleDocument(offset) {
    const docs = appState.documents
    if (docs.length < 2) return
    const idx = docs.findIndex(d => d.id === appState.activeDocumentId)
    if (idx === -1) return
    const next = (idx + offset + docs.length) % docs.length
    setActiveDocument(docs[next].id)
  }

  // ── Edit operations — all push undo first ──────────────────────────────────
  /**
   * True (with a toast) when the active document has an apply in flight.
   *
   * An apply captures its region's start and end when it begins and splices
   * the render back at those times when it commits; `pin.check()` only catches
   * a switch to another FILE. An edit to the same file meanwhile — a Trim from
   * the selection bar or the right-click menu, an Undo from the header — moves
   * the timeline under it, and the render lands in the wrong place. So every
   * timeline edit refuses while the document is processing, here rather than
   * per surface: the keyboard handler already did, the buttons and menus did
   * not. Copy reads only and is not guarded.
   */
  function editBlockedByProcessing() {
    if (!activeDocument.value?.isProcessing) return false
    showToast('Wait for the current process to finish')
    return true
  }

  /** `time` on the active file's sample grid, where pieces can meet exactly. */
  function onGrid(time) {
    const t = toSample(time, state.currentFile?.sampleRate)
    const dur = getTimelineDuration(state.segments)
    return time <= dur && t > dur ? dur : t
  }

  function selectionOnGrid() {
    return { start: onGrid(state.selection.start), end: onGrid(state.selection.end) }
  }

  /**
   * Crossfade the joins an edit just made at `times` (audio/joins.js). Part of
   * that edit's undo step: call it after the edit, never on its own.
   */
  function smoothJoinsAt(times, docId = appState.activeDocumentId) {
    const doc = getDocument(docId)
    if (!doc?.currentFile || !edgeSettings.smoothJoins || typeof AudioBuffer === 'undefined') return
    let smoothed
    try {
      smoothed = smoothJoins(doc.segments, times, {
        sampleRate: doc.currentFile.sampleRate,
        channels: doc.currentFile.channels,
        makeBuffer: (numberOfChannels, length, sampleRate) => new AudioBuffer({ numberOfChannels, length, sampleRate }),
      })
    } catch (err) {
      // The edit is already made and must stand. Every caller holds the audio
      // round its joins first (editWithAudio), so this is a missed case: the
      // join stays a plain cut, and we say so where a developer will see it.
      if (err?.name !== 'EvictedBufferError') throw err
      console.error('A join was left unsmoothed: its audio was not in memory.', err)
      return
    }
    const { segments, added } = smoothed
    for (const { id, buffer, peaks } of added) {
      addBuffer(id, buffer, doc.id)
      setPeakCache(id, peaks)
    }
    doc.segments = segments
  }

  /**
   * Run an edit that reads audio: the few milliseconds round each of `times`
   * on the active timeline that a join's crossfade is made of, and the
   * `extra` regions (`{ segments, start, end, beyond }`, e.g. a clipboard).
   *
   * That audio is in memory nearly always: the selection's edges, the playhead
   * and the current clipboard's edges are kept there (audio/hotWindows.js), so
   * `run` is called at once and its result returned. When it is not (times
   * typed in and the edit made before their audio arrived), this returns a
   * PROMISE: the edit is made when the audio has loaded, unless the file was
   * edited, switched away from or began processing meanwhile (then false).
   */
  function editWithAudio(times, run, extra = []) {
    const doc = activeDocument.value
    const holds = []
    try {
      if (edgeSettings.smoothJoins) {
        for (const t of times) {
          holds.push(holdRegionAudio(doc.segments, t - EDIT_REACH_S, t + EDIT_REACH_S, { beyond: EDIT_REACH_S, why: 'edit' }))
        }
      }
      for (const e of extra) holds.push(holdRegionAudio(e.segments, e.start, e.end, { beyond: e.beyond ?? 0, why: 'edit' }))
    } catch (err) {
      for (const h of holds) h.release()
      throw err
    }
    const release = () => { for (const h of holds) h.release() }
    if (holds.every(h => h.resident)) {
      try { return run() } finally { release() }
    }
    const { revision } = doc
    const seq = activationSeq
    return Promise.all(holds.map(h => h.ready)).then(() => {
      if (activationSeq !== seq || appState.activeDocumentId !== doc.id || doc.revision !== revision || editBlockedByProcessing()) return false
      return run()
    }, (err) => {
      console.error('Could not load the audio this edit needs:', err)
      showToast('That edit could not be made: part of this file’s audio could not be loaded.', 8000, { tone: 'warn' })
      return false
    }).finally(release)
  }

  // Each returns true when it changed the timeline, false when it refused, so
  // a caller announces only an edit that happened. The ones that smooth their
  // joins may return a promise of that instead (editWithAudio).
  function performTrimToSelection() {
    if (!state.selection || editBlockedByProcessing()) return false
    pushUndo('trim to selection')
    const { start, end } = selectionOnGrid()
    state.markers = markersAfterTrimTo(state.markers, start, end)
    state.segments = trimToSelection(state.segments, start, end)
    state.selection = null
    state.playhead = 0
    return true
  }

  function performTrimBefore() {
    if (!state.selection || editBlockedByProcessing()) return false
    pushUndo('trim before selection')
    // Trimming the head is a delete of [0, t) as far as markers are concerned.
    state.markers = markersAfterDelete(state.markers, 0, onGrid(state.selection.start))
    state.segments = trimBefore(state.segments, onGrid(state.selection.start))
    state.selection = null
    state.playhead = 0
    return true
  }

  function performTrimAfter() {
    if (!state.selection || editBlockedByProcessing()) return false
    pushUndo('trim after selection')
    state.markers = markersAfterTrimTo(state.markers, 0, onGrid(state.selection.end))
    state.segments = trimAfter(state.segments, onGrid(state.selection.end))
    const dur = getTimelineDuration(state.segments)
    state.selection = null
    if (state.playhead > dur) state.playhead = dur
    return true
  }

  function performSilence() {
    if (!state.selection || editBlockedByProcessing()) return false
    const { start, end } = selectionOnGrid()
    return editWithAudio([start, end], () => {
      pushUndo('silence')
      state.segments = silenceRegion(state.segments, start, end)
      smoothJoinsAt([start, end])
      return true
    })
  }

  /** Put `duration` seconds of silence in at `position`, moving what follows later. */
  function performInsertSilence(position, duration) {
    if (!activeDocument.value || !(duration > 0) || editBlockedByProcessing()) return false
    position = onGrid(position)
    duration = toSample(duration, state.currentFile?.sampleRate)
    return editWithAudio([position], () => {
      pushUndo('insert silence')
      state.segments = insertSilence(state.segments, position, duration)
      state.markers = markersAfterInsert(state.markers, position, duration)
      state.selection = selectionAfterInsert(state.selection, position, duration)
      smoothJoinsAt([position, position + duration])
      return true
    })
  }

  /** The audio in [start, end) of the active file, with what a file made of it needs. */
  function clipOf(start, end) {
    const { name, currentFile } = activeDocument.value
    return {
      id: uuidv4(),
      name,
      segments: segmentsWithin(state.segments, start, end).map(seg => ({ ...seg, outputStart: seg.outputStart - start })),
      duration: end - start,
      channels: currentFile.channels,
      sampleRate: currentFile.sampleRate,
      sourceFormat: currentFile.sourceFormat,
      kept: false,
    }
  }

  function toClipboard(clip) {
    appState.clips = addClip(appState.clips, clip)
    appState.clipId = clip.id
    enforceClipBudget()
    releaseUnreferencedBuffers()
    residency.syncHot()
    residency.refresh()
  }

  /**
   * Make a clipboard the one Paste inserts. A pointer change: the audio round
   * its edges loads in the background, and a paste that gets there first waits
   * for it (`editWithAudio`).
   */
  function selectClip(id) {
    if (!appState.clips.some(c => c.id === id)) return false
    appState.clipId = id
    refreshResidency()
    return true
  }

  /** Keep a clipboard when newer ones come in, or stop keeping it. False when too many are kept. */
  function toggleKeepClip(id) {
    const clip = appState.clips.find(c => c.id === id)
    if (!clip) return false
    if (!clip.kept && appState.clips.filter(c => c.kept).length >= MAX_KEPT_CLIPS) return false
    clip.kept = !clip.kept
    return true
  }

  /** Drop one clipboard. Paste then uses the newest one left. */
  function removeClip(id) {
    appState.clips = appState.clips.filter(c => c.id !== id)
    const wasCurrent = appState.clipId === id
    if (wasCurrent) appState.clipId = appState.clips[0]?.id ?? null
    releaseUnreferencedBuffers()
    if (wasCurrent) refreshResidency()
  }

  /** Drop every clipboard, kept ones too. */
  function clearClips() {
    appState.clips = []
    appState.clipId = null
    releaseUnreferencedBuffers()
  }

  /**
   * Open a clip as a file of its own, unsaved. It plays from the same buffers
   * (they are immutable), so this costs no memory and takes no time.
   */
  function openClip(clip) {
    if (!clip?.segments.length) return null
    // Already in the store (a clipboard's audio is never released while the
    // clip exists); restoreDocument needs only each one's shape, so a clip
    // whose audio is on disk opens without loading it.
    const buffers = new Map()
    for (const seg of clip.segments) {
      const info = seg.sourceBufferId ? sourceInfo(seg.sourceBufferId) : null
      if (info) buffers.set(seg.sourceBufferId, { duration: info.duration, sampleRate: info.sampleRate, numberOfChannels: info.channels, length: info.length })
    }
    const docId = restoreDocument({
      ...clip,
      name: clipFileName(clip.name, appState.documents.map(d => d.name)),
      segments: clip.segments.map(seg => ({ ...seg, id: uuidv4(), silence: seg.sourceBufferId == null })),
      selection: null,
      playhead: 0,
    }, buffers, { activate: true })
    // All-silent clips have no buffer to read a rate from.
    getDocument(docId).currentFile.sampleRate = clip.sampleRate
    return docId
  }

  function performCopyToNew() {
    if (!state.selection) return null
    const { start, end } = selectionOnGrid()
    return openClip(clipOf(start, end))
  }

  function performPasteToNew() {
    return hasClipboard.value ? openClip(currentClip.value) : null
  }

  function performCut() {
    if (!state.selection || editBlockedByProcessing()) return false
    const { start, end } = selectionOnGrid()
    return editWithAudio([start, end], () => {
      pushUndo('cut')
      toClipboard(clipOf(start, end))
      state.segments = deleteRegion(state.segments, start, end)
      state.markers = markersAfterDelete(state.markers, start, end)
      smoothJoinsAt([start])
      state.selection = null
      // Cutting the tail can leave the playhead past the end of the shortened
      // timeline — clamp it back onto the timeline.
      const dur = getTimelineDuration(state.segments)
      if (state.playhead > dur) state.playhead = dur
      return true
    })
  }

  /**
   * Delete many regions as ONE undo step — Delete Silences.
   *
   * ⚠ BACK TO FRONT. Each delete shortens the timeline, so working forwards
   * would leave every later span pointing past where its audio now is. Going
   * backwards, nothing before the span being cut has moved yet, so each span's
   * own times stay valid as it is reached.
   *
   * ⚠ THE JOIN POSITIONS ARE NOT THE SPAN STARTS. In the finished timeline a
   * cut sits at its start MINUS everything removed before it, which is what
   * `mark` needs to put a marker where each cut was made — TwistedWave's
   * "Delete Silences and Mark" (manual §4.7).
   *
   * @param {{start: number, end: number}[]} spans  in timeline seconds
   * @returns {{ removed: number, seconds: number, joins: number[] } | null}  or a promise of it (editWithAudio)
   */
  function performDeleteSpans(spans, label = 'delete silences', { mark = false } = {}) {
    if (editBlockedByProcessing()) return null
    const sr = state.currentFile?.sampleRate ?? 0
    const onGrid = t => (sr > 0 ? Math.round(t * sr) / sr : t)
    const ordered = (spans ?? [])
      .map(s => ({ start: onGrid(Math.max(0, s.start)), end: onGrid(Math.min(s.end, getTimelineDuration(state.segments))) }))
      .filter(s => s.end > s.start)
      .sort((a, b) => a.start - b.start)
    if (!ordered.length) return null

    // Where each cut lands once the ones before it have gone.
    const joins = []
    let removedBefore = 0
    for (const s of ordered) {
      joins.push(s.start - removedBefore)
      removedBefore += s.end - s.start
    }

    return editWithAudio(ordered.flatMap(sp => [sp.start, sp.end]), () => {
      pushUndo(label)
      for (let i = ordered.length - 1; i >= 0; i--) {
        const { start, end } = ordered[i]
        state.segments = deleteRegion(state.segments, start, end)
        state.markers = markersAfterDelete(state.markers, start, end)
      }
      smoothJoinsAt(joins)
      if (mark) {
        // A marker at every cut, so what was removed is still findable.
        const dur = getTimelineDuration(state.segments)
        const next = [...state.markers]
        for (const t of joins) {
          if (t > 0 && t < dur) next.push(createMarker(t))
        }
        state.markers = normalizeMarkers(next)
      }
      state.selection = null
      const dur = getTimelineDuration(state.segments)
      if (state.playhead > dur) state.playhead = dur
  return { removed: ordered.length, seconds: removedBefore, joins }
    })
  }

  function performCopy() {
    if (!state.selection) return
    const { start, end } = selectionOnGrid()
    toClipboard(clipOf(start, end))
  }

  function performPaste(position) {
    const doc = activeDocument.value
    if (!hasClipboard.value || !doc || editBlockedByProcessing()) return false
    position = onGrid(position)
    // The clipboard as it is NOW: the wait below holds this one's audio, and
    // copying something else meanwhile must not change what is pasted.
    const source = currentClip.value.segments
    const length = getTimelineDuration(source)
    // The join at each end reads the clip's audio just past its own edges; a
    // stereo clip going into a mono file is read whole, to be mixed down.
    const toMono = doc.currentFile.channels === 1
    const needs = toMono
      ? [{ segments: source, start: 0, end: length, beyond: EDIT_REACH_S }]
      : [{ segments: source, start: 0, end: 0, beyond: EDIT_REACH_S }, { segments: source, start: length, end: length, beyond: EDIT_REACH_S }]
    return editWithAudio([position], () => {
      pushUndo('paste')
      // Pasting across documents brings in segments whose buffers belong to the
      // source document. Claim shared ownership so closing that document doesn't
      // free a buffer this one is now rendering from.
      const owned = buffersFor(doc.id)
      let clip = source
      if (doc.currentFile.channels === 1) {
        // The clipboard keeps its stereo, for a paste into a stereo file.
        const mono = clipToMono(clip, (length, sampleRate) => new AudioBuffer({ length, sampleRate, numberOfChannels: 1 }))
        clip = mono.segments
        // Stored before anything reads the segments that name them.
        for (const [id, buffer] of mono.buffers) poolSet(id, buffer)
        for (const [id, peaks] of mono.peaks) setPeakCache(id, peaks)
      }
      for (const seg of clip) {
        if (seg.sourceBufferId) owned.add(seg.sourceBufferId)
      }
      state.segments = insertSegments(state.segments, position, clip)
      state.markers = markersAfterInsert(state.markers, position, getTimelineDuration(clip))
      smoothJoinsAt([position, position + getTimelineDuration(clip)])
      return true    }, needs)
  }

  /**
   * Swap a processed buffer into [start, end]. `label` names the effect for the
   * undo toast, in the same reading form pushUndo documents; `docId` defaults to the active document, and is only ever passed
   * explicitly by the preset job, which can land after a tab switch. `selection`
   * is the selection at the START of the apply, which Undo puts back.
   */
  function replaceRegion(start, end, newBuffer, label = '', docId = appState.activeDocumentId, selection) {
    const doc = getDocument(docId)
    if (!doc) return null
    // Undo must land on the document being modified, which is not necessarily
    // the active one — a preset job can finish after the user switched tabs.
    // `selection` is what was selected when the apply STARTED (pin.selection):
    // the commit can land seconds later, and the waveform stays usable
    // meanwhile, so the live selection may be something else by now. Passing
    // null says "nothing was selected"; omitting it falls back to the live one.
    let dropped = recordUndo(doc, label, selection === undefined ? doc.selection : selection)

    // A streamed render is in the store already, under its own id.
    const bufferId = isRenderedSource(newBuffer) ? newBuffer.id : uuidv4()
    if (isRenderedSource(newBuffer)) {
      if (!bufferStore.has(bufferId)) throw new Error('The rendered audio is no longer in the store')
      adoptRendered(newBuffer)
      buffersFor(doc.id).add(bufferId)
      // ⚠ Its waveform must be drawable the moment it joins the timeline:
      // most applies set the peak cache a tick AFTER this call, and a draw in
      // between falls back to the samples, which for this source are on disk.
      if (newBuffer.peaks) {
        peakCaches.set(bufferId, newBuffer.peaks)
        peakCacheVersion.value++
      }
      residency.refresh()
    } else addBuffer(bufferId, newBuffer, doc.id)
    doc.segments = replaceRegionWithBuffer(doc.segments, start, end, bufferId)
    // Again now the replaced audio has left the timeline (see enforceHistoryBudget).
    dropped += enforceHistoryBudget(doc)
    noteHistoryTrim(doc, dropped)
    return bufferId
  }

  /** Set the file's channel count after a whole-file replace changed it. Undo restores the old one. */
  function setFileChannels(channels, docId = appState.activeDocumentId) {
    const doc = getDocument(docId)
    if (doc) doc.currentFile.channels = channels
  }

  /**
   * Make a mono file stereo: the count alone, no audio. A clip with fewer
   * channels than its file already plays and renders on every one of them
   * (sourceChannelData), so a second copy of the samples would only cost memory.
   */
  function performMakeStereo() {
    if (activeDocument.value?.currentFile?.channels !== 1 || editBlockedByProcessing()) return false
    pushUndo('the conversion to stereo')
    setFileChannels(2)
    return true
  }

  // ── Markers ────────────────────────────────────────────────────────────────
  // A marker is a point or a range (audio/markers.js). Points annotate;
  // ranges are the slices that export and split act on. Nothing is derived
  // from the space between two markers.

  /** The marked ranges, in order — the slices. */
  const ranges = computed(() => rangesOf(state.markers))

  /**
   * Resolve a requested marker time.
   *
   * ⚠ ALWAYS ON THE SAMPLE GRID. A marker is a cut point and a cut can only
   * fall between two samples; left sub-sample it is rounded by every consumer
   * in turn, and a slice export came out a sample long per cut.
   *
   * Zero-crossing snapping rides on `edgeSettings.snapMarkersZero`, the
   * markers' own switch in Selection Edges — NOT `snapZero`, which is the
   * selection's. They are separate settings with separate defaults (markers
   * on, selection off), and the waveform's drag preview resolves a dragged
   * marker with `snapMarkerTime`, which reads the markers' switch; reading
   * the selection's here made the preview and the commit disagree in both
   * directions at once.
   */
  function placeMarkerTime(time) {
    const dur = totalDuration.value
    const clamped = Math.max(0, Math.min(time, dur))
    // ⚠ snapMarkersZero, NOT snapZero. This read the SELECTION's switch, so
    // with the shipping defaults (markers on, selection off) a drag snapped
    // in the preview and committed the raw pointer time — and with the two
    // the other way round a marker followed the pointer and then jumped to a
    // zero crossing on release, ignoring its own switch either way.
    if (!edgeSettings.snapMarkersZero) return onGrid(clamped)
    const sampleRate = state.currentFile?.sampleRate
    if (!(sampleRate > 0)) return onGrid(clamped)
    const zero = zeroCrossingIfLoaded(state.segments, clamped, 'nearest', { sampleRate, duration: dur })
    return onGrid(zero ?? clamped)
  }

  /** Commit a new marker set under one undo step. Returns whether it changed. */
  function commitMarkers(next, label) {
    if (!activeDocument.value || editBlockedByProcessing()) return false
    pushUndo(label)
    state.markers = next
    return true
  }

  /** A point at `time`. Returns its id, or null when one is already there. */
  function dropMarker(time = state.playhead, { name = '' } = {}) {
    if (!activeDocument.value || totalDuration.value <= 0) return null
    const marker = createMarker(placeMarkerTime(time), { name })
    const next = addMarkerTo(state.markers, marker)
    // addMarker collapses onto a coincident point, so an unchanged length
    // means there was already one here and this was a no-op.
    if (next.length === state.markers.length) return null
    return commitMarkers(next, 'add marker') ? marker.id : null
  }

  /**
   * One range over the selection.
   *
   * ⚠ ONE RANGE, NOT TWO POINTS. Cool Edit: "The easiest way to make a range
   * is to highlight a selection in the waveform. Then add a cue" (p. 88).
   * The points-only model had to drop a marker at each edge and leave the
   * user to infer that the span between them was a thing.
   */
  function addRangeFromSelection(name = '') {
    if (!state.selection || !activeDocument.value) return null
    const { start, end } = state.selection
    const marker = createMarker(placeMarkerTime(start), { end: placeMarkerTime(end), name })
    if (!isRange(marker) || marker.end <= marker.start) return null
    return commitMarkers(addMarkerTo(state.markers, marker), 'add range') ? marker.id : null
  }

  const hasMarker = id => state.markers.some(m => m.id === id)

  function deleteMarker(id) {
    if (!hasMarker(id)) return false
    return commitMarkers(removeMarker(state.markers, id), 'delete marker')
  }

  function clearMarkers() {
    if (state.markers.length === 0) return false
    return commitMarkers([], 'clear markers')
  }

  function renameMarkerById(id, name) {
    if (!hasMarker(id)) return false
    return commitMarkers(renameMarker(state.markers, id, name), 'rename marker')
  }

  /** Move a marker bodily; a range keeps its length. */
  /**
   * True when `next` leaves marker `id` exactly where it already is.
   *
   * ⚠ MOVING A MARKER NOWHERE MUST NOT COST AN UNDO STEP. The helpers in
   * markers.js always build a fresh array, so identity says nothing (the way
   * it does for makeRange), and the history is capped at 50 and budgeted by
   * bytes — empty steps silently evict real work. Three paths arrive here
   * having changed nothing: a release after a drag too small to cross a
   * sample, a typed value equal to the current one, and — the one the
   * component cannot see — a real drag that SNAPPING pulls back to the
   * zero crossing it started from.
   */
  function markerUnmoved(next, id) {
    const before = state.markers.find(m => m.id === id)
    const after = next.find(m => m.id === id)
    return !!before && !!after && before.start === after.start && before.end === after.end
  }

  function setMarkerTime(id, start) {
    if (!hasMarker(id)) return false
    // A range keeps its length, so its start stops where its end meets the
    // end of the file — checked AFTER the snap, which can step past it.
    const m = state.markers.find(k => k.id === id)
    const room = m?.end != null ? Math.max(0, totalDuration.value - (m.end - m.start)) : totalDuration.value
    const next = moveMarker(state.markers, id, Math.min(placeMarkerTime(start), room))
    if (markerUnmoved(next, id)) return false
    return commitMarkers(next, 'move marker')
  }

  /** Drag one edge of a range. `edge` is 'start' or 'end'. */
  function setMarkerEdgeTime(id, edge, time) {
    if (!hasMarker(id)) return false
    const next = setMarkerEdge(state.markers, id, edge, placeMarkerTime(time))
    if (markerUnmoved(next, id)) return false
    return commitMarkers(next, 'move marker edge')
  }

  /** Cool Edit's Make Range (p. 89): the end runs to the next marker. */
  function convertToRange(id) {
    const next = makeRange(state.markers, id, totalDuration.value)
    if (next === state.markers) return false
    return commitMarkers(next, 'make range')
  }

  /** Cool Edit's Make Point (p. 89): the start survives. */
  function convertToPoint(id) {
    const marker = state.markers.find(m => m.id === id)
    if (!marker || !isRange(marker)) return false
    return commitMarkers(makePoint(state.markers, id), 'make point')
  }

  /** Cool Edit's Merge (p. 90): one range spanning the earliest and latest. */
  function mergeMarkerIds(ids) {
    const next = mergeMarkers(state.markers, ids)
    if (next === state.markers) return false
    return commitMarkers(next, 'merge markers')
  }

  /** Replace the whole set — label import. Returns how many were KEPT. */
  function setMarkers(markers, label = 'import markers') {
    if (!activeDocument.value) return 0
    const kept = clampMarkers(markers, totalDuration.value)
    return commitMarkers(kept, label) ? kept.length : 0
  }

  /**
   * Add a range per found phrase — Cool Edit's "Find Phrases and Mark"
   * (manual p. 76), which marks "non-silent regions as Basic cues in the Cue
   * List". `spans` are in timeline seconds.
   *
   * ⚠ ADDS, AND SKIPS WHAT IS ALREADY THERE. Cool Edit adds to the list, and
   * so does this — a narrator's hand-made ranges elsewhere in the file survive
   * a scan. But tuning the detector means scanning the same stretch again and
   * again, and a plain add would pile up a duplicate set each time, so a span
   * matching a range already present is skipped. Re-scanning with the same
   * settings therefore changes nothing and costs no undo step.
   *
   * ⚠ THE RANGES ARE LEFT UNNAMED, deliberately. A name is appended to the
   * exported file name, so naming them "Phrase 1" would turn `ch04 1.wav` into
   * `ch04 1 Phrase 1.wav` — the sequence number already says which is which.
   *
   * @returns {number} how many were added
   */
  function addPhraseRanges(spans, label = 'find phrases') {
    if (!activeDocument.value || editBlockedByProcessing()) return 0
    const existing = state.markers.filter(isRange)
    const fresh = []
    for (const span of spans) {
      const start = placeMarkerTime(span.start)
      const end = placeMarkerTime(span.end)
      if (!(end - start > MARKER_EPSILON)) continue
      const duplicate = existing.some(m =>
        Math.abs(m.start - start) < MARKER_EPSILON && Math.abs(m.end - end) < MARKER_EPSILON)
      if (duplicate) continue
      fresh.push(createMarker(start, { end }))
    }
    if (!fresh.length) return 0
    const next = clampMarkers(
      normalizeMarkers([...state.markers, ...fresh]), totalDuration.value)
    return commitMarkers(next, label) ? fresh.length : 0
  }

  /**
   * Put the Beat Slicer's slices for a scanned span in place of the ones it
   * left there before — one undo step. See `replaceSlices` for what is and is
   * not replaced. `spans` and `span` are in timeline seconds.
   *
   * @returns {{ added: number, removed: number }|null} null when refused
   */
  function placedSlices(spans, span) {
    const placed = spans.map(s => ({ start: placeMarkerTime(s.start), end: placeMarkerTime(s.end) }))
    return replaceSlices(state.markers, placed,
      { start: placeMarkerTime(span.start), end: placeMarkerTime(span.end) })
  }

  /**
   * Whether `replaceSliceRanges` would change anything — the SAME placement
   * and the same rule, run dry. The Beat Slicer asks this to tell slices that
   * are up to date from ones the hits have moved away from; a comparison of
   * its own disagreed with the commit (an edge may snap 100 ms to a zero
   * crossing, and a slice matching a hand-made range is never added).
   */
  function sliceRangesWouldChange(spans, span) {
    if (!activeDocument.value) return false
    return placedSlices(spans, span).changed
  }

  function replaceSliceRanges(spans, span, label = 'slice at hits') {
    if (!activeDocument.value || editBlockedByProcessing()) return null
    const result = placedSlices(spans, span)
    if (!result.changed) return { added: 0, removed: 0 }
    commitMarkers(clampMarkers(result.markers, totalDuration.value), label)
    return { added: result.added, removed: result.removed }
  }

  /**
   * Cut the timeline at every marker edge — the owner's "convert markers to
   * splits". A range contributes both of its edges, a point its one.
   *
   * Splitting inserts boundaries without changing any duration, so the
   * markers themselves do not move. Splitting a CLONE first means a split
   * that cuts nothing also costs no undo step, and keeps
   * recalcOutputStarts — which writes outputStart in place — off the live
   * segments until there is something worth undoing.
   */

  // ── Selection ──────────────────────────────────────────────────────────────
  function setSelection(start, end) {
    if (start === end) {
      state.selection = null
      return
    }
    const s = onGrid(Math.min(start, end))
    const e = onGrid(Math.max(start, end))
    state.selection = e > s ? { start: s, end: e } : null
  }

  function clearSelection() {
    state.selection = null
  }

  function selectAll() {
    const dur = getTimelineDuration(state.segments)
    if (dur <= 0) return
    state.selection = { start: 0, end: dur }
  }

  // ── Playhead ───────────────────────────────────────────────────────────────
  function setPlayhead(time) {
    state.playhead = Math.max(0, Math.min(time, getTimelineDuration(state.segments)))
  }

  function toggleLoop() {
    state.isLooping = !state.isLooping
  }

  // ── Tool ───────────────────────────────────────────────────────────────────
  // `activeTool` alone says whether the rail is open — a separate
  // contextPanelOpen flag was a second way to express the same thing, and the
  // two could disagree.
  function setActiveTool(tool) {
    const next = appState.activeTool === tool ? null : tool
    appState.activeTool = next
    // Switching categories always lands on that category's list, never on a
    // detail view left over from last time.
    appState.railOperation = null
  }

  function closeRail() {
    appState.activeTool = null
    appState.railOperation = null
  }

  /** Drill into an operation's detail view inside the rail. */
  function setRailOperation(operationId) {
    appState.railOperation = operationId
  }

  /**
   * Open the rail directly at one operation, switching category if needed.
   * Used by the command palette, which addresses operations, not categories.
   */
  function openRailOperation(categoryId, operationId) {
    appState.activeTool = categoryId
    appState.railOperation = operationId
  }

  // ── Command palette ────────────────────────────────────────────────────────
  function openCommandPalette() {
    appState.commandPaletteOpen = true
  }

  function closeCommandPalette() {
    appState.commandPaletteOpen = false
  }

  // ── Waveform context menu ──────────────────────────────────────────────────
  /**
   * `markerId` makes it that marker's menu (rename, convert, delete) rather
   * than the edit menu — a right click or long press on a flag.
   */
  function openContextMenu(x, y, { markerId = null } = {}) {
    appState.contextMenu = { x, y, markerId }
  }

  function closeContextMenu() {
    appState.contextMenu = null
  }

  // ── Processing (per document) ──────────────────────────────────────────────
  /**
   * Pin an apply to the document that is active now. Handed to
   * `startProcessing`, the pin holds that file active until the apply ends.
   * Without that, `state` follows the active tab, so a job that read
   * `state` after an await would read the OTHER file and the default docId
   * would commit into it. Pass `docId` to the processing and commit calls, and
   * call `check()` after the last await before committing: it throws a
   * DocumentSwitchedError if the user switched files at any point since the
   * pin, so nothing is committed (refused rather than repaired, because the
   * measurements and renders may have read either file).
   *
   * It also throws a DocumentEditedError if the file's timeline changed since
   * the pin (its revision moved). Edits are refused while a document is
   * processing, but several applies measure before they call startProcessing,
   * and in that window an edit still gets through; this is what catches it.
   * Call `check()` BEFORE replaceRegion, which bumps the revision itself.
   *
   * ⚠ ANY SWITCH SINCE THE PIN, NOT "ANOTHER FILE IS ACTIVE NOW". Comparing
   * ids passes an A → B → A round trip, yet a render that started while B was
   * active read B's segments and would commit them into A. The check reads
   * `activationSeq`, which every change of the active document bumps.
   */
  function pinActiveDocument(what) {
    const docId = appState.activeDocumentId
    const seq = activationSeq
    const revision = activeDocument.value?.revision
    return {
      docId,
      what,
      // Taken now, before the render: replaceRegion records it so Undo puts
      // back the selection the apply ran on, not whatever is selected when it
      // commits.
      selection: copySelection(activeDocument.value?.selection ?? null),
      check() {
        if (activationSeq !== seq || appState.activeDocumentId !== docId) throw new DocumentSwitchedError(what)
        if (getDocument(docId)?.revision !== revision) throw new DocumentEditedError(what)
      },
    }
  }

  /**
   * @param {object} [pin]  the apply's `pinActiveDocument` result. Passing it
   *   HOLDS THE FILE ACTIVE until `endProcessing`: such an apply refuses to
   *   commit after any file switch (`pin.check()`), so the switch is refused
   *   up front instead (`setActiveDocument`). A job that names its document
   *   throughout and never checks (server mastering) passes none, and the
   *   user may switch away from it.
   */
  function startProcessing(message, docId = appState.activeDocumentId, pin = null) {
    const doc = getDocument(docId)
    if (!doc) return
    doc.isProcessing = true
    doc.heldBy = pin?.what ?? null
    residency.syncHot()
    doc.status = 'processing'
    doc.processingMessage = message
    doc.processingStage = ''
    doc.processingProgress = 0
  }

  function updateProcessingProgress(progress, docId = appState.activeDocumentId) {
    const doc = getDocument(docId)
    if (doc) doc.processingProgress = progress
  }

  function updateProcessingStage(stage, docId = appState.activeDocumentId) {
    const doc = getDocument(docId)
    if (doc) doc.processingStage = stage
  }

  function endProcessing(docId = appState.activeDocumentId) {
    const doc = getDocument(docId)
    if (!doc) return
    doc.isProcessing = false
    doc.heldBy = null
    residency.refresh()
    doc.status = 'ready'
    doc.processingMessage = ''
    doc.processingStage = ''
    doc.processingProgress = 0
    // A streamed render that was never committed (it failed after writing,
    // or its file changed under it) leaves its output behind: gone once
    // nothing is rendering.
    if (!appState.documents.some(d => d.isProcessing)) sweepRendered()
  }

  /** True while any document has a job in flight. */
  const anyProcessing = computed(() => appState.documents.some(d => d.isProcessing))

  // ── Preset / Output Profile ────────────────────────────────────────────────
  function setPreset(presetId) {
    state.selectedPreset = presetId
    state.selectedOutputProfile = getDefaultOutputProfile(presetId)
    state.processingReport = null
    lastPreset = presetId
    lastOutputProfile = state.selectedOutputProfile
  }

  function setOutputProfile(outputProfileId) {
    if (isOutputProfileLocked(state.selectedPreset)) return
    state.selectedOutputProfile = outputProfileId
    lastOutputProfile = outputProfileId
  }

  function setProcessingReport(report, docId = appState.activeDocumentId) {
    const doc = getDocument(docId)
    if (doc) doc.processingReport = report
  }

  // ── Toast ──────────────────────────────────────────────────────────────────
  let toastId = 0
  /**
   * `tone: 'warn'` shows a warning icon instead of the tick. `action`
   * (`{ label, run }`) adds a button, which also closes the toast.
   */
  function showToast(message, duration = 3000, { tone = 'ok', action = null } = {}) {
    const id = ++toastId
    appState.toasts.push({ id, message, tone, action })
    setTimeout(() => {
      appState.toasts = appState.toasts.filter(t => t.id !== id)
    }, duration)
  }

  function dismissToast(id) {
    appState.toasts = appState.toasts.filter(t => t.id !== id)
  }

  return {
    state,
    appState,
    bufferPool,
    bufferStore,
    hotBufferIds,
    allSegmentLists,
    peakCaches,
    /** Bumped whenever audio moves into or out of memory: a view drawn from samples draws again. */
    residentVersion: readonly(residentVersion),
    /** Bytes of decoded audio held by every open document (read-only). */
    poolBytes: readonly(poolBytes),
    /** Bytes of audio with a copy on disk (read-only). */
    diskBytes: readonly(diskBytes),
    freeMemory,

    // Computed
    totalDuration,
    hasSelection,
    hasClipboard,
    currentClip,
    canUndo,
    canRedo,
    hasFile,
    documents,
    documentCount,
    activeDoc,
    anyProcessing,

    // AudioContext
    getAudioContext,

    // Undo/Redo
    undo,
    redo,
    pushUndo,

    // Buffer pool
    addBuffer,
    getBuffer,
    setPeakCache,
    getPeakCache,
    peakCacheVersion,

    // Documents
    createDocument,
    restoreDocument,
    getBufferSourceFile,
    canStreamImport,
    importStreamedSource,
    importRenderedSource,
    importStreamedDocument,
    isStreamedSource,
    forgetBufferSourceFile,
    getDocument,
    pinActiveDocument,
    setActiveDocument,
    residency,
    closeDocument,
    closeDocuments,
    renameDocument,
    reorderDocument,
    cycleDocument,
    documentHasUnsavedWork,
    anyUnsavedWork,
    markDocumentSaved,
    getSaveTarget,
    setSaveTarget,
    getSaveSettings,
    setSaveSettings,
    getSourceHandle,

    // Edit operations
    editBlockedByProcessing,
    performTrimToSelection,
    performTrimBefore,
    performTrimAfter,
    performSilence,
    performInsertSilence,
    setFileChannels,
    performMakeStereo,
    performCut,
    performCopy,
    performPaste,
    performCopyToNew, performDeleteSpans,
    performPasteToNew,
    selectClip,
    toggleKeepClip,
    removeClip,
    clearClips,
    clipOnlyBytes,
    replaceRegion,

    // Markers
    ranges,
    dropMarker,
    addRangeFromSelection,
    deleteMarker,
    clearMarkers,
    renameMarkerById,
    setMarkerTime,
    setMarkerEdgeTime,
    convertToRange,
    convertToPoint,
    mergeMarkerIds,
    setMarkers,
    addPhraseRanges,
    replaceSliceRanges, sliceRangesWouldChange,
    smoothJoinsAt,

    // Selection / Playhead
    setSelection,
    clearSelection,
    selectAll,
    setPlayhead,
    toggleLoop,

    // Tool
    setActiveTool,
    closeRail,
    setRailOperation,
    openRailOperation,
    openCommandPalette,
    closeCommandPalette,
    openContextMenu,
    closeContextMenu,

    // Processing
    startProcessing,
    updateProcessingProgress,
    updateProcessingStage,
    endProcessing,

    // Preset / Output Profile
    setPreset,
    setOutputProfile,
    setProcessingReport,

    // Toast
    showToast,
    dismissToast,
  }
}
