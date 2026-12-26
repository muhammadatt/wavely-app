# Disk-backed audio — stage 1 design and the buffer store interface

> Status: ALL SIX steps of section 8 BUILT (December 2026). When memory runs
> short the editor moves to disk everything nothing is playing: other files'
> audio, the active file's older undo and redo steps, and clipboards other
> than the current one. Each is loaded back when asked for. Opening a file
> that would not fit first moves that audio to disk, then judges the file
> against what has to stay in memory.
>
> Stage 2 (the active file itself no longer whole in memory) is designed in
> `docs/disk-backed-audio-stage-2.md`. It keeps section 7's data model (segments
> carry only an id) but stores each source in chunks and keeps reads
> synchronous over pinned audio, rather than section 7's async byte-range pages.

---

## 1. Where we are

Every open file is held in RAM as 32-bit float PCM at the AudioContext's rate
(`bufferPool` in `useEditorState.js`, a `Map<bufferId, AudioBuffer>`). An hour
of stereo at 48 kHz is 1.38 GB. Three things hold audio that is not being
played:

| Holder | What it keeps | Today's limit |
|---|---|---|
| Background files | Every open file's whole timeline | None; import is refused on a phone past its budget |
| Undo / redo | The buffer each apply replaced | Trimmed from the oldest step to half the device budget (`historyBudget.js`) |
| Clipboards | Up to five cuts and copies | Share undo's byte allowance |

What already exists and is reused:

- **OPFS storage with a write worker** (`platform/sessionStore.js`,
  `workers/opfsWriteWorker.js`): session autosave writes each buffer once, as
  planar float32 (`.f32`) or as the opened file's own bytes (`.bin`), in 8 MB
  chunks, and reads them back on restore.
- **Byte accounting**: every pool change goes through `poolSet` / `poolDelete`.
- **Reachability**: `releaseUnreferencedBuffers` already walks every timeline,
  history step and clipboard to find what nothing reaches.
- **Peak caches** are kept per buffer id, separate from the audio, so a
  waveform or thumbnail can be drawn with no samples in memory.

## 2. Goals and non-goals

Goals:

1. RAM holds the audio of the active file, files with work in flight, the
   newest undo step and the current clipboard. Everything else may live on disk.
2. Undo is no longer trimmed by RAM. All 50 steps survive on a device with disk
   to spare.
3. Opening several chapters costs about one chapter of RAM.
4. Where OPFS is missing or full, the editor behaves exactly as it does today.
5. The storage layer and its interface are the ones stage 2 will use.

Non-goals (stage 2 or later):

- One very long file. The active file is still fully in RAM.
- Streaming decode. `decodeAudioData` still decodes a whole file at once, with
  its 2x peak.
- Any change to playback, effect preview, apply or measurement code.

## 3. The obstacle: segments hold the AudioBuffer itself

A segment carries `sourceBuffer` (the AudioBuffer) as well as
`sourceBufferId`. About 17 modules read `seg.sourceBuffer` directly, undo
entries are clones of segment lists, and clipboards are segment lists too. So
deleting a buffer from the pool frees nothing: every cold segment still
references it.

Two more facts constrain the fix:

- `sourceBuffer === null` already means "silence segment" throughout the code,
  so a cold segment cannot simply carry `null`.
- Most cold-path code reads only metadata from it: `sampleRate`,
  `numberOfChannels`, `length`, `duration` (`operations.js`,
  `WaveformThumbnail.vue`, `serverJobRecord.js`, `timelineKey`).

### Decision: swap in a placeholder for cold segments

> REPLACED in stage 2, step 1 (`docs/disk-backed-audio-stage-2.md`): segments
> now name their audio by id and hold none of it, so there is no placeholder
> and no swap. `store.resident(id)` is `store.buffer(id)`, which throws for
> evicted audio. What follows is the stage 1 record.

When a buffer is evicted, every segment that references it (in any timeline,
history entry or clipboard) has its `sourceBuffer` replaced by a
**placeholder**: a frozen plain object with the same `sampleRate`,
`numberOfChannels`, `length` and `duration`, an `evicted: true` mark, and a
`getChannelData` that throws a named error (`EvictedBufferError`). When the
buffer is loaded again, the same walk puts the real AudioBuffer back.

- Metadata readers keep working unchanged.
- Any code that reads samples from cold audio fails loudly instead of reading
  zeros. That is the property tests and `npm run smoke` can check.
- The walk is the one `releaseUnreferencedBuffers` already does, so its cost is
  the number of segments, not the amount of audio.
- New segments must be created through one helper that asks the store for the
  buffer's current object (real or placeholder), so a clone made while a buffer
  is cold stays consistent. `cloneSegments` copies the reference, which is
  already correct.

Rejected for stage 1: removing `sourceBuffer` from segments and resolving by
id everywhere. It is the right end state and stage 2 does it, because sample
access becomes a store read there anyway. Doing it now would touch all 17
modules for no stage 1 benefit.

The placeholder swap is the one part of stage 1 that stage 2 deletes.

## 4. The buffer store

One module, `src/platform/bufferStore.js`, owns both the RAM copies and the
disk copies. `useEditorState`'s pool becomes a thin client of it, and
`poolSet` / `poolDelete` remain the only callers that add and remove buffers.

### 4.1 Interface

```js
/**
 * meta: { id, sampleRate, channels, length, bytes,
 *         resident: boolean,   // samples are in RAM
 *         onDisk: boolean,     // a complete, flushed copy exists
 *         pins: number }
 */
const store = createBufferStore({ disk /* or null: RAM only */, budgetBytes })

// ── Registration ────────────────────────────────────────────────────────────
store.put(id, audioBuffer)            // adds a resident buffer; sync
store.delete(id)                      // drops RAM and disk copies
store.has(id)                         // sync
store.meta(id)                        // sync, always answerable

// ── Reads (the STAGE 2 path; implemented and tested in stage 1) ─────────────
// Works whether the buffer is resident or on disk. Returns `length` samples
// of one channel starting at `start`. Never loads the whole buffer.
store.read(id, channel, start, length, into?)   // → Promise<Float32Array>

// ── Residency (the STAGE 1 path; stage 2 narrows it to a page cache) ────────
store.resident(id)                    // → AudioBuffer | placeholder; sync
store.ensureResident(ids, { signal }) // → Promise<void>; loads from disk
store.pin(ids, reason)                // → release(); a pinned buffer is never evicted
store.persist(ids)                    // → Promise<void>; writes a disk copy, keeps RAM
store.evict(ids)                      // → Promise<void>; persist, verify, then drop RAM

// ── Policy and reporting ────────────────────────────────────────────────────
store.setHot(ids)                     // the set that must stay resident (section 5)
store.stats                           // reactive { residentBytes, diskBytes, diskState }
store.on('evicted' | 'loaded', fn)    // the pool swaps placeholders in and out here
```

Rules the implementation must keep:

- **A buffer is never dropped from RAM until its disk copy is flushed, closed
  and its size checked.** A spilled buffer is the only copy of that audio.
- Buffers are immutable, so a disk copy is written once and never rewritten.
- `ensureResident` and `evict` on the same id are serialised per id. A load
  that is superseded (the user switched again) can be abandoned with `signal`.
- `read` on a resident buffer copies from RAM. On a cold one it reads the byte
  range from disk. Callers cannot tell the difference except by speed.
- With `disk: null` every buffer is always resident, `evict` is a no-op that
  resolves, and `stats.diskState` is `'unavailable'`.

### 4.2 On-disk format

Planar float32, one channel after another, no header: the `.f32` layout
autosave already writes. Channel `c`, sample `n` is at byte
`(c * length + n) * 4`, so stage 2's paged reads need no format change. Sample
rate, channel count and length live in the store's in-memory `meta` (and in
autosave's manifest for recovery).

Spilled buffers are always written as PCM, even when the buffer was decoded
from a file we still hold a `File` for. Re-decoding looks free but is not
safe: our own Save can replace that file on disk, after which the `File` can no
longer be read.

### 4.3 Where the files live, and who deletes them

```
wavely-autosave/buffers/<id>.f32|.bin     autosave's, owned by a manifest (unchanged)
wavely-spill/<sessionId>/<id>.f32         the store's, owned by this tab's Web Lock
```

- A spill directory belongs to one tab. At start, any spill directory whose
  tab lock nobody holds is deleted at once: spilled audio is worthless without
  the tab that knew its timelines. Recovery after a crash is still autosave's
  job and is unchanged.
- The two must stay separate. Autosave's orphan clean-up deletes buffer files
  no manifest names after an hour; a live tab's spilled buffers for a *saved*
  file are named by no manifest and would be deleted under it.
- Cost of keeping them separate: the output of an apply on an unsaved file can
  be on disk twice (autosave's copy and the spill copy). Removing the
  duplicate, by letting autosave's manifest name spill files, is a follow-up
  and not part of stage 1.

### 4.4 Disk access

- Writes go through the existing worker pattern (`createSyncAccessHandle`, 8 MB
  chunks, all-or-nothing with abort). The worker gains a `read` op that reads a
  byte range into a transferred buffer.
- Whole-buffer loads read a channel at a time and `copyToChannel` into a new
  AudioBuffer, as `sessionStore.readBuffer` does today.
- `navigator.storage.persist()` is requested the first time a buffer is
  spilled, so the browser is less likely to clear the origin under disk
  pressure. A refusal changes nothing else.

## 5. Residency policy

### 5.1 What is hot

`setHot` is recomputed whenever documents, history, clipboards or processing
state change. A buffer is hot when any of these reaches it:

| Reached by | Why |
|---|---|
| The active file's current timeline | Playback, preview, apply and every measurement read it synchronously |
| Any file with processing in flight | An apply or a server job result will land on it |
| The newest undo step and the newest redo step of the active file | "Undo the last apply" stays instant, the rule `historyBudget.js` already protects |
| The current clipboard (`appState.clipId`) | Paste is synchronous |
| Anything pinned | Save, export, autosave writes, Copy to New File on a background file |

Everything else is cold: other files' timelines, older undo and redo steps,
kept clipboards that are not current.

### 5.2 When cold audio leaves RAM

Lazily, under a budget, with write-behind (owner's decision, December 2026):

1. **Write-behind.** When a buffer becomes cold, `persist` is queued at idle
   priority. Nothing is dropped yet.
2. **Eviction under pressure.** Whenever `residentBytes` exceeds the resident
   budget, cold buffers are evicted, least recently hot first, until it fits.
   A buffer already persisted is dropped at once.
3. **Before a load.** `ensureResident` first evicts enough cold audio to make
   room for what it is about to load.

Lazy eviction keeps switching between two chapters instant on a desktop with
memory to spare, and costs a phone nothing it would not pay anyway. The
resident budget starts at half of `memoryBudget()` (reasoned, to be measured;
see section 9).

### 5.3 What becomes asynchronous

| Action | Today | Stage 1 |
|---|---|---|
| Switch file | Sync `setActiveDocument` | `await ensureResident(target's hot set)`, then switch. The tab shows a loading state; the waveform can draw at once from peaks. A second switch abandons the first load |
| Undo / redo | Sync | Sync when the step is resident (the usual case: after each undo the next step down is loaded in the background). Otherwise a short "Loading…" and the step applies when its audio arrives |
| Choose another clipboard | Sync | Loads that clip's audio; Paste is unavailable until it arrives |
| Save / export a background file | Renders from RAM | Wrapped in `pin`, which loads first and releases after. Bulk export of 20 chapters then holds one chapter at a time |
| Autosave of a buffer | `writePcm` from RAM | Unchanged for resident buffers. A cold buffer is copied disk to disk in chunks |
| Server job result landing on a background file | Sync replace | Loads the file's audio first |
| Close a file, release unreachable buffers | Sync | Unchanged; `delete` removes the disk copy too |

`pinActiveDocument` and its `check()` already cover the case of a file switch
during an apply. Each newly asynchronous action needs the same discipline:
capture the document id, await, re-check before committing.

### 5.4 Budgets that change

- **Import check** (`checkImport`): compares the file against what cannot be
  evicted (hot bytes) rather than the whole pool, so a phone with four chapters
  open can still open a fifth.
- **Undo history**: with a working disk, the byte budget applies to disk, not
  RAM, and is set generously (proposed: the smaller of 8 GB and a quarter of
  the reported quota). The 50-step cap stays. With no disk, today's RAM
  trimming applies unchanged.
- **Clipboards**: same treatment as undo.

## 6. Failure handling

| Failure | Behaviour |
|---|---|
| OPFS, worker or Web Locks missing (old browsers, some private windows) | RAM-only store. Identical to today, including RAM-based undo trimming |
| Disk full while persisting (`QuotaExceededError`) | The buffer stays in RAM. `diskState` becomes `'full'`, no further spills this visit, one toast, and undo falls back to RAM trimming |
| Write cut short (tab hidden or killed) | The buffer was never dropped, so nothing is lost in a live tab. The partial file is removed at the next start |
| A spilled file is missing or the wrong size at load | This is real data loss and must be loud. An undo step: that step and older ones are dropped with a toast. A background file's timeline: if the buffer came from a file we can still read, it is decoded again; otherwise the file opens in an error state offering autosave's recovery copy when one exists |
| Sample read from a placeholder | `EvictedBufferError`. A bug, never a user-facing state; `npm run smoke` gains a pass that fails on it |

The loss case (row 4) should be rare: the copy was verified when written, the
tab holds its lock, and browsers clear origin storage per origin, not per file.
It still needs a defined behaviour, because the alternative is silence where
audio should be.

## 7. How stage 2 uses this

| Stage 1 piece | In stage 2 |
|---|---|
| `put`, `delete`, `meta`, `persist`, disk format, spill directory, clean-up, quota handling | Unchanged |
| `read(id, channel, start, length)` | Becomes the main read path: playback feeder, `readTimeline`, renders and measurements |
| `ensureResident`, `resident`, `setHot`, lazy eviction | Shrink to a page cache inside the store. Callers stop asking for whole buffers |
| `pin` | Unchanged in meaning; it pins pages rather than buffers |
| Placeholder swap, `seg.sourceBuffer` | Deleted. Segments carry only the id |

Stage 1 implements and tests `read` even though only whole-buffer loads and
the disk-to-disk autosave copy use it, so the interface is exercised before
anything depends on it.

## 8. Build order

1. **DONE. `bufferStore.js` in RAM-only mode**, with the pool routed through
   it. No behaviour change. `test/ui/bufferStore.test.js`. The store emits
   plain events rather than holding reactive state, so it has no framework
   import; `useEditorState` mirrors `stats.residentBytes` into `poolBytes`.
   A disk backend passed to `createBufferStore` is refused until step 2.
2. **DONE. Disk backend.** `spillStore.js` (the spill directory, its Web
   Lock, start-up clean-up, size-checked writes), a `read` op in the OPFS
   worker (its file operations now in `opfsFileOps.js`, its client in
   `opfsClient.js`, both shared with autosave), and the store's real
   `persist` / `evict` / `ensureResident` / `read` with every failure path.
   Tests: `test/ui/spillStore.test.js` and `test/ui/bufferStoreDisk.test.js`
   over a stand-in file system (`test/helpers/fakeOpfs.js`) that runs the
   worker's real file operations; `npm run spill:check` in Chromium.
   As built, where it differs from section 4:
   - **The editor does not attach the disk yet.** `attachDisk` exists for it;
     it is called in step 4, once placeholders make eviction safe. Until then
     no spill directory, lock or worker is created for a user.
   - `persist` resolves whether every id is on disk, `evict` resolves the ids
     that left memory. Neither rejects for a full or failing disk.
   - Nothing evicts automatically. `trim()` evicts down to the budget and
     `ensureResident` makes room first; when to call `trim`, and write-behind
     (section 5.2), belong to step 4.
   - The store already makes the placeholder (`resident(id)` returns it for an
     evicted buffer); step 3 is only the swap into segments.
   - Disk reads of one buffer run one at a time, and the worker runs one
     operation at a time (a second sync access handle on an open file is
     refused). Stage 2's playback feeder will want reads in parallel: keep
     read handles open in the worker then.
   - A disk state of `'failed'` joins `'full'`: any write error other than a
     full disk also stops further writes for the visit.
3. **DONE. Placeholders.** `src/audio/segmentBuffers.js` (the walk, and
   `hotBufferIds`, section 5.1's rule as a pure function); `useEditorState`
   swaps on the store's `evicted` / `loaded` events across every timeline,
   undo and redo step and clipboard; `audioSegment` in `operations.js` is the
   constructor. Tests: `test/ui/segmentBuffers.test.js`. `npm run smoke` has a
   "Cold buffers" pass. As built:
   - **Still nothing evicts in normal use.** The only way audio leaves memory
     in the running app is the dev-build hook `window.__wavelyBuffers`
     (`src/platform/bufferDebug.js`, loaded only under `import.meta.env.DEV`),
     which the smoke pass uses.
   - `audioSegment` takes the buffer object; it does not look it up. The
     places that make a segment from a buffer (a new document, an apply's
     output, a restored session) have just made or loaded that buffer, and
     every other segment is derived from one that already holds the current
     object. Step 4 must keep it so: a segment built for a buffer that may be
     cold takes `store.resident(id)`.
   - A segment list an operation holds across an `await` is not walked. It
     keeps the real buffer and works, and that buffer's memory is not freed
     until the operation ends. Step 4's pins stop those buffers being evicted
     in the first place.
   - `compactClips` skips evicted segments (copying a piece out would mean
     loading it); paste no longer re-adds a placeholder to the pool.
   - What the smoke pass covers: with the background file and its undo steps
     cold, the active file plays, copies, pastes, undoes, redoes, opens the
     Files panel and autosaves with no sample read from a placeholder. It
     loads everything back BEFORE switching to the cold file or undoing into
     a cold step: doing those without the load is exactly what steps 4 and 5
     build.
4. **DONE. Background files cold.** `src/platform/residency.js` (the policy:
   lazy disk, write-behind, eviction under the budget), wired in
   `useEditorState` (`residency`, `loadBuffers`, `holdBuffers`,
   `holdDocumentAudio`, the asynchronous `setActiveDocument`). Tests:
   `test/ui/residency.test.js`, `test/ui/segmentBuffers.test.js`; the smoke
   "Cold buffers" pass now clicks the cold file's tab with nothing loaded by
   hand. As built:
   - **What is cold is other files only.** `hotBufferIds` is called with
     `historyReach: 'all'` and `clipReach: 'all'`: every undo and redo step of
     the active file and every clipboard stay in memory, because undo and
     choosing a clipboard are still synchronous. Another file's timeline AND
     history can leave. Step 5 narrows both to the design's rule.
   - **Nothing happens under half the resident budget** (the budget is half of
     `memoryBudget()`: 512 MiB on a phone that reports no memory, 2 GiB on a
     desktop). No spill directory, lock or worker is created until then. Past
     half, cold buffers are written behind, one at a time; past the budget
     they are evicted, least recently hot first. A pass runs after a buffer
     is added, a file is activated or closed, and processing ends.
   - **Switching files.** `setActiveDocument` is synchronous, as before, when
     the file's timeline and history are in memory. Otherwise the current
     file stays active and usable, `appState.loadingDocumentId` names the one
     on its way (a moving hairline on its tab; the phone header says
     "Loading name…"), and the switch happens when the audio is back. It
     returns `true`, or a promise of whether the file became active.
     Switching anywhere else abandons the load. Closing the active file when
     the next one is cold leaves NO file active while it loads
     (`FileLoading.vue` stands in for the empty state).
   - **A buffer is hot from `put` until the next `setHot`** (the store's
     `hotOnPut` option, which the editor sets): an apply puts its output a
     moment before the timeline plays it, and an eviction already under way
     must not take it in between. `startProcessing` and activation tell the
     store what is hot synchronously.
   - **Pins.** Save and export hold the file's timeline (`holdDocumentAudio`)
     for the render, so a bulk export has one background file in memory at a
     time. A resumed server job holds the file it lands on. Autosave does
     not pin: a cold buffer it has not stored yet is copied from the store's
     `read`, a chunk at a time (`sessionStore.writePcmFrom`).
   - **A missing disk copy.** The buffer is decoded again from the file it
     was opened from when we still hold that file and the decode has the same
     shape. Otherwise the switch (or save, or export) fails and says so; the
     file stays in its tab. NOT built: the error state offering autosave's
     recovery copy, and dropping lost undo steps (section 6, row 4).
   - **A full or failing disk** is logged, with no toast: nothing the user
     can act on changes, the audio stays in memory, and undo already trims by
     memory. Section 6 planned a toast; revisit with step 5, where the disk
     starts to decide how much undo is kept.
   - Dead tabs' spill directories are deleted 4 s after the editor mounts
     (`removeDeadSpillSessions`), without opening a store.
   - Not covered by a test: autosave's disk-to-disk copy, the re-decode of a
     lost buffer (Node has no decoder), and a real eviction under memory
     pressure in a browser (the smoke pass forces one through the dev hook).
   - Known gap: a measurement or spectrogram tile still running for the file
     you just left reads that file's segments. If the store evicts them
     before it finishes, it throws `EvictedBufferError` (logged, nothing
     committed). It needs memory pressure at that moment; pin there if it
     shows up.
5. **DONE. Undo and clipboards cold.** All in `useEditorState`
   (`historyStep`, `warmHistory`, `dropLostSteps`, `warmClip`,
   `historyBudgetNow`). Test: `test/ui/segmentBuffers.test.js`; the smoke
   "Cold buffers" pass undoes the first file to its first step, redoes, and
   pastes a clipboard forced to disk. As built:
   - **The hot set is the design's** (section 5.1): the active file's
     timeline, its newest undo step and newest redo step, the current
     clipboard, files processing, the file a switch is loading, pins.
   - **Undo and redo** return `true` at once when the step's audio is in
     memory, and otherwise a promise: `appState.historyLoading` is `'undo'`
     or `'redo'` (the header button pulses and its tooltip says "Loading this
     step…"), the step's buffers are held, and the step is applied when they
     arrive. A second press of the same key joins the wait; the other
     direction is ignored. An edit, a file switch or processing that starts
     meanwhile wins and the step is not applied. After every step, and after
     a file is activated, the new newest undo and redo steps are loaded in
     the background, so stepping back one at a time rarely waits.
   - **Switching files** waits for the timeline only now; the newest steps
     follow in the background.
   - **Clipboards.** Choosing one (`selectClip`) returns `true`, or a promise
     while its audio loads; `clipLoading` is true meanwhile, `hasClipboard`
     false, so Paste, Mix Paste and Paste to New File are unavailable and
     the Clipboards panel shows "Loading…" on that card. The panel's Paste
     and New file on another card wait for the load, then act if that card
     is still the chosen one. Removing the current clipboard loads the one
     that takes its place.
   - **A lost undo step** (its disk copy missing or the wrong size, and no
     source file to decode again): that step and everything under it on its
     stack are removed, with a warning toast. The timeline is untouched. **A
     lost clipboard** is removed with a toast.
   - **How much undo is kept.** While the disk takes writes (`diskState`
     `'ok'`), one file's history may hold `DISK_HISTORY_BUDGET_MAX` (8 GiB)
     or a quarter of the quota `navigator.storage.estimate()` reports,
     whichever is smaller, and never less than the memory allowance.
     Clipboards share it as before. With no disk, or once it is full or has
     failed, the memory allowance applies again: `onDiskTrouble` trims every
     file's history to it, and the existing "Older undo steps were cleared"
     toast says so. That is the disk-trouble toast section 6 planned; a
     full disk that costs no undo steps stays silent.
   - ⚠ The disk is opened only once memory passes half the resident budget,
     so until then history is still trimmed by memory. In practice the
     memory allowance for history (half the device budget) cannot be reached
     before that point; it would matter only if the two shares changed.
   - ⚠ The disk allowance is per file, as the memory one is. Many files with
     long histories can fill the disk before any of them reaches it; the
     disk then reports full and everything falls back to memory trimming.
   - Not built: a per-step indication of which undo steps are on disk, and
     the autosave recovery offer for a lost file (section 6, row 4).
   - Not covered by a test: the quota read (Node has no storage estimate),
     and a real wait on a slow disk (the fake disk answers in a tick).
6. **DONE. Import check on what cannot leave memory**, and the readout.
   - `checkFits` (`useFileImport.js`) checks the file against the audio in
     memory, as before. Only when that says warn or refuse it calls
     `freeMemory()` (`useEditorState`: `residency.evictCold()`, which opens
     the disk if need be and moves everything cold there whatever the
     budget) and checks again. What is left is what cannot leave: the active
     file's timeline and newest steps, the current clipboard, files
     processing, pins. So a phone with four chapters open can open a fifth,
     and the usual import costs nothing extra. With no disk the check is
     exactly the old one.
   - ⚠ The active file still counts, although opening a file makes it cold:
     it is on screen while the new one decodes. A file that fits only once
     the active one is on disk is still refused; "Closing other files frees
     memory" stays true advice for that case.
   - Restoring an autosaved session on a phone does the same before it stops
     for memory: files restored so far are in the background.
   - `clipOnlyBytes` (the refusal's "Clear clipboards" offer) counts memory
     only; a clipboard on disk frees nothing.
   - The dev-build readout in the Files panel footer reads "Memory X in
     memory of Y · Z on disk" (`diskBytes`).
   - Not covered by a test: `checkFits` itself (it needs a decoder); its
     parts (`checkImport`, `freeMemory`) are.

Steps 1 to 3 shipped nothing visible. Step 4 is the first that changes what
the editor does; step 5 extends it to undo history and clipboards.

## 9. Measurements

### Taken (headless Chromium in the development container, a VM disk)

Planar float32 written from a worker with `createSyncAccessHandle`, read back,
and copied into an AudioBuffer:

| Audio | Size | Write | Read from disk | Copy into AudioBuffer | Load total |
|---|---|---|---|---|---|
| 3 min stereo, 48 kHz | 69 MB | 0.33 s | 0.07 s | 0.02 s | about 0.1 s |
| 30 min stereo, 48 kHz | 691 MB | 3.5 s | 0.95 s | 0.34 s | about 1.3 s |

- Reading on the main thread through `getFile().slice().arrayBuffer()` took
  0.08 s and 0.80 s for the same two files, so either read path is usable.
- The browser reported a quota of about 11 GB with 60 GB of disk free.
- The one-hour case that hung in that first harness was the harness: in
  Playwright's default (private) context OPFS is held in memory and a file
  stops growing at about 1 GB with `QuotaExceededError`. A real private window
  may do the same; the store then reports `'full'` and stays in RAM, which is
  the designed behaviour.

Through the built store (`npm run spill:check -- --long`, a profile on disk,
8 MB chunks, evict then `ensureResident`):

| Audio | Size | Write and verify | Load back | One second read from disk |
|---|---|---|---|---|
| 30 min stereo, 48 kHz | 691 MB | 0.7 s | 0.7 s | 3 ms |
| 60 min stereo, 48 kHz | 1.38 GB | 1.4 s | 1.5 s | 3 ms |

These are one machine's numbers, not a user's device.

### Still needed

- The same table on a real phone (iOS Safari and Android Chrome) and a
  mid-range laptop, including the one-hour case.
- Whether dropping the last reference to an AudioBuffer actually returns the
  memory promptly in each browser, and whether a playing or recently played
  `AudioBufferSourceNode` delays it. The whole design rests on this.
- Safari's OPFS quota and behaviour in private windows.
- Write-behind's effect on playback: whether a 3.5 s background write causes
  audio glitches on a slow device, and whether it needs throttling.
- A sensible resident budget per device class.

## 10. Decisions for the owner

1. **DECIDED (owner, December 2026): lazy eviction.** Cold audio leaves RAM
   only under the resident budget, with write-behind (section 5.2). Evicting
   on every file switch was the alternative and is not built.
2. **A short load on undo past the newest step.** Built as proposed (step 5),
   with background loading so that stepping back one at a time rarely waits.
   Not yet confirmed by the owner.
3. **Two disk copies of some audio alongside autosave** in the first version,
   with the duplicate removed in a follow-up.
4. **The disk budget for undo**: built as proposed (8 GiB or a quarter of the
   quota, whichever is smaller, per file). Not yet confirmed by the owner.
