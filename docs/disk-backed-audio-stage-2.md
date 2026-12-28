# Disk-backed audio — stage 2 design

> Status: all seven steps of section 5 are BUILT (December 2026; steps 6 and
> 7 for the paths they list — each has a "Not done"). Stage 1 (`docs/disk-backed-audio.md`) is merged.
>
> Owner's direction (December 2026): the purpose of stage 2 is to prepare for
> multi-track. No interim release is needed before it is complete. The
> architecture in section 3 was chosen on that basis. Section 9 lists what is
> still open.

---

## 1. Where stage 1 left us

Stage 1 moved to disk every piece of audio nothing is using: other files, older
undo steps, spare clipboards. What it could not move is the **active file**. Its
whole timeline is "hot" and stays in memory, because four things need all of it
there at once:

| What | Why it needs the whole buffer today |
|---|---|
| Playback (`playback.js`) | One `AudioBufferSourceNode` per segment, and the node holds the segment's whole AudioBuffer. Every segment of the pass is scheduled up front |
| Sample reads (`renderRegionToBuffer`, about 50 call sites; 18 files touch `seg.sourceBuffer`) | Synchronous, straight from `seg.sourceBuffer.getChannelData()`: every apply, measurement, preview window, spectrogram tile, loupe, join smoothing |
| Import (`decodeAudioData`) | Decodes the whole file in one call, and needs about twice the decoded size while it does |
| Whole-file outputs (apply, save, export, mastering upload) | Render the whole region into one array, then process or encode it, then (for apply) hold the result as one new AudioBuffer |

So today the floor is: **one hour of stereo is about 1.3 GB in memory while you
work on it, about 2.6 GB while it opens, and about 2.6 GB more while a
whole-file effect is applied.** With several tracks it would be that per track.

## 2. Goals and non-goals

Goals:

1. **The data model and playback engine multi-track will be built on:** a
   segment is one source and a range (so it can be a clip), any number of
   timelines read and play from one store, and memory per timeline is a few
   seconds of audio round the playhead.
2. Working on a file costs memory in proportion to what is being played and
   processed, not to the file's length. Target: a three-hour file open and
   playing in well under 500 MB; 24 stereo tracks playing in about 300 MB.
3. Opening a file no longer needs twice its decoded size.
4. Applying an effect to a whole long file, saving it and exporting it no
   longer need the whole file in memory.
5. Short files show no added waits.
6. With no disk (OPFS missing, private window, full), the editor works as it
   does today, limits included.

Non-goals:

- Multi-track itself: tracks, clips as objects, mixing, per-track chains, its
  UI. It gets its own design. Section 8 says what this stage leaves ready.
- Changing any DSP. Renders must stay bit-identical to today's.
- Interim releases. Steps are ordered to keep the editor working and the test
  suite green at each one, not to deliver a user-visible gain each time.

## 3. Architecture: segments by id, sources stored in chunks

Three designs were compared.

**A. Byte-range pages and a new player** (what the stage 1 document
sketched). Segments carry only a buffer id; every reader calls an async
`store.read`; playback is rebuilt as a feeder pushing pages to the audio
thread.

**B. Chunks in the timeline.** A long file becomes about 180 ordinary 20 s
buffers and its timeline one segment per chunk. Everything stage 1 built works
unchanged, and each step ships a gain.

**C. Segments by id, chunks inside the store (chosen).** A's data model with
B's storage and playback.

Why C:

- **A and B end up alike where it was assumed they differ.** The site has no
  cross-origin isolation, so A's player would also schedule short buffers
  ahead on the audio clock: B's scheduler with smaller pieces. Memory per
  timeline is set by chunk length in both. Streaming import, apply and save
  are the same work in both.
- **They differ in the data model, and multi-track cares.** In B an hour-long
  file is 180 segments, so a clip the user drags, trims and fades is a run of
  segments that every edit must keep together; and buffer objects are swapped
  in and out of every timeline, undo step and clipboard on each eviction,
  which grows with the track count. In A a clip is one segment and nothing is
  swapped.
- **B's advantage was shipping in small steps**, which the owner does not
  need.
- **A's cost was making every read asynchronous and rewriting playback.** C
  avoids both: reads stay synchronous over audio that has been loaded and
  pinned first, and playback keeps its scheduling rules.

What C costs over B: every place that reads `seg.sourceBuffer` changes in one
step (18 source files, about 60 references, plus the tests that build segments
by hand).

## 4. Design

### 4.1 Sources and chunks

- A **source** is what a buffer id names today: one decoded file, one apply's
  output, one recorded take. The store holds a record per source (channels,
  sample rate, length in frames) and its audio as **chunks** of a fixed number
  of frames. Proposed: 2^19 frames (10.9 s at 48 kHz, 4.2 MB stereo); see
  section 9.
- A source shorter than one chunk has one chunk. There is no "small file"
  path: one code path for every length.
- A chunk is what stage 1 calls a buffer: in memory as an AudioBuffer, on disk
  as planar float32, or both. Write-behind, verified eviction, the per-tab
  lock, the dead-session sweep and the full-disk rule all carry over, per
  chunk.
- **Segments carry only `sourceBufferId` and their range.** `seg.sourceBuffer`
  is removed. With it go placeholders, `segmentBuffers.js` and the
  evicted / loaded swap.
- Peak caches stay per source and are never evicted, so the waveform of any
  file or track draws with no audio loaded.

### 4.2 Reading samples

Two layers:

```js
// Synchronous. Copies frames from the source's resident chunks.
// Throws EvictedBufferError if a chunk it needs is not in memory.
store.copySamples(sourceId, channel, start, length, out)

// Loads and pins every chunk the region touches, runs fn, releases.
await withRegionAudio(segments, start, end, () => renderRegionToBuffer(...))
```

- `renderRegionToBuffer`, `readTimeline` and the other readers keep their
  shape and stay synchronous; inside, `getChannelData` on a whole buffer
  becomes `copySamples`. The pure audio modules take the reader as an
  argument, so their tests run without a store.
- Every caller that reads more than the hot windows of 4.3 wraps its read in
  `withRegionAudio`. They are all inside async flows already (applies, worker
  measurements, tiles, the loupe). A guard test lists the call sites not yet
  wrapped, and the list only shrinks.
- A read that meets a cold chunk throws; it never returns zeros.

### 4.3 What stays in memory

Residency is decided per chunk, by position. For each timeline that is open
for work (today: the active file; later: every track of the open session):

| Window | Span | Why |
|---|---|---|
| Playhead | 1 chunk behind, 2 ahead (more while playing) | Play starts at once; scrubbing and ±5 s do not wait |
| Selection edges | The chunk at each edge | Cut, paste, silence and join smoothing stay synchronous |
| Loop | The whole loop when it is under about 2 min; else its start and end | A loop wrap must never wait |
| Pinned | Whatever a running read, render or encode holds | Correctness |

Everything else is cold and follows stage 1's rules. The windows are a floor:
never evicted, whatever the budget.

What this removes from stage 1: because a segment no longer holds audio,
**switching files, undo, redo and choosing a clipboard are pointer changes
again and go back to being synchronous.** The loading states added for them
(`loadingDocumentId`, `historyLoading`, `clipLoading`, `holdDocumentAudio`)
were deleted in step 4. What can still wait is the thing that reads samples:
Play, a zoomed-in redraw, an edit whose edge chunk is cold.

- **Edits** read a few milliseconds at the selection's edges, which are hot.
  If an edge chunk is cold anyway (times typed in, then an immediate cut; a
  paste from a clipboard not yet loaded), the edit returns a promise and lands
  when the chunk has loaded.

### 4.4 Playback

`scheduleSegments` today makes one node per segment and schedules the whole
pass. It becomes a rolling scheduler over (segment, chunk) pieces:

- A piece is the part of one segment that lies in one chunk; its node plays
  that chunk's AudioBuffer from an offset. Pieces of one segment meet
  sample-exactly, with the existing `SEAM_GUARD_SAMPLES` rule. (Built in step
  2, in whole frames: see section 5.)
- Schedule pieces only up to a horizon (proposed 10 s ahead of the audio
  clock). A timer and each chunk's arrival top it up. Chunks ahead of the
  horizon are loaded; scheduled ones are pinned until their node ends.
- Loop and region changes keep their rules and act on the scheduled horizon.
- **Play from cold audio** waits for the first chunk (milliseconds on the disk
  measured in stage 1). The transport shows loading past about 150 ms.
- **Underrun** (a chunk not loaded when its start time arrives): the transport
  pauses, shows loading and resumes when it lands. It never plays a gap as
  silence. (Built in step 3 as one mechanism with cold start: see section 5.)
- The scheduler takes a timeline, a clock and an output node. One instance
  plays today's file into the effect chain; multi-track runs one per track on
  the same clock.

### 4.5 Whole-region work

A region read is fine while the region fits in memory. Past a cap (proposed: a
quarter of the device budget), the work must stream instead of holding the
region. Three families:

- **Measurements over a whole file** (Statistics, Loudness Normalize, the
  whole-file gated RMS alignment, noise-profile learning): accumulate over
  windows read in turn. Most are sums and histograms already; each gets a
  windowed form and a test that it matches the one-shot result exactly.
- **Applies:** the renderer runs window by window and writes the output as a
  new source, chunk by chunk, straight to the store. `chunkedApply.js` already does this in parallel for
  seven plugins, with run-in and grid rules proven to stitch exactly; it
  assembles the result in memory, and step 5 changes that last part to write
  to disk. Plugins whose state forbids parallel chunks (Tube Saturation,
  Room Denoise, DeReverb and any other not opted in to `chunk`) run their kernel sequentially in
  one worker over the same streamed windows: exact, just not parallel. A
  plugin with only an `OfflineAudioContext` render path keeps today's
  whole-region render and is refused past the cap with a clear message, until
  it gets a worker kernel.
- **Save, export, share and server uploads:** the encode worker pulls windows
  and writes through the file's writable stream. WAV and FLAC frame naturally;
  the MP3 encoder already takes blocks. The resampler needs a streaming form
  with carried state.

### 4.6 Import

`decodeAudioData` cannot stream. For a file that would not fit (the existing
`checkImport` arithmetic), decode another way and write the source's chunks to
disk as they come, building its peak cache on the way:

- **WAV / AIFF:** parse the header and convert in a worker. `wavDecode.js`
  exists for server results.
- **FLAC:** a decoder in a worker. The test suite already holds a spec
  decoder used to check our encoder.
- **MP3 / M4A / AAC:** WebCodecs `AudioDecoder` where the browser has it,
  with a small demuxer. Where it does not, fall back to `decodeAudioData` and
  today's limit.
- **Sample rate:** converted to the context's rate through the streaming
  resampler of 4.5. This must match what `decodeAudioData` produces closely
  enough that nobody can tell which path opened a file; step 4 measures the
  difference.

Files that fit keep using `decodeAudioData`, and the result is cut into chunks
as it enters the store. So the common case does not change decoder.

### 4.7 Failure handling

Stage 1's rules carry over per chunk: nothing leaves memory before its disk
copy is verified; a full or failed disk stops writes for the visit and the
editor stays in memory. Stage 2 adds:

- **No disk:** every chunk stays in memory, and today's import limits apply. Long-file support needs a disk; the refusal message
  says so.
- **Disk fills mid-import or mid-apply:** the operation stops, its partial
  chunks are deleted, the file (or the timeline) is as it was, and a toast
  says storage is full.
- **A chunk's disk copy is lost:** as stage 1, its source is re-decoded from the
  opened file when we hold it, else the steps
  that need it are dropped with a toast.

## 5. Build order

Each step leaves the editor working and the suite green. Steps 1 to 4 are the
base multi-track needs; 5 to 7 remove the remaining whole-file allocations and
do not block it.

1. **DONE. Segments by id.** Remove `seg.sourceBuffer`; every reader goes through
   the store's accessor; placeholders and the swap are deleted. Still one
   chunk per source and the whole active file hot, so behaviour is unchanged.
   The test is the existing suite plus `npm run smoke`.
   - A segment is `{ id, sourceBufferId, sourceStart, sourceEnd, outputStart }`
     or silence (`sourceBufferId: null`, `duration`). `audioSegment` /
     `silenceSegment` / `isSilence` in `operations.js`.
   - `src/audio/sources.js` is the accessor: `sourceBuffer(id)` and
     `segmentBuffer(seg)` for samples (they throw `EvictedBufferError` or
     `UnknownBufferError`), `sourceInfo(id)` for the shape with no audio
     loaded. The store's `resident(id)` became `buffer(id)`, which throws for
     evicted audio; `placeholderFor` is gone. `segmentBuffers.js` is gone; its
     two id lists moved to `src/audio/hotBuffers.js`.
   - ⚠ Differs from 4.2: the readers do NOT take the reader as an argument.
     `sources.js` holds the store module-wide (`setSourceStore`, set once by
     `useEditorState`), because `renderRegionToBuffer` alone has about 50 call
     sites. Tests register buffers through `test/helpers/sources.js`. Step 2
     can still pass a reader where `copySamples` needs one.
   - **Scratch sources** (not in the design): the Effect Chain splices each
     slot's output into a segment list it never commits. Those buffers are held
     in `sources.js` under an id of their own (`holdScratchSource`), outside
     the store, and released when the render ends. `renderUpstream` now takes a
     synchronous `read(segs)` and returns its result, so no caller holds a
     scratch list after its audio is released. Step 2 must decide whether they
     become stored sources.
   - Code that makes a buffer and segments together (`clipToMono`,
     `compactClips`, `smoothJoins`) returns the buffers; the caller stores them
     before anything reads the segments. Paste no longer adds a clip's buffer
     to the pool from the segment (there is none to add).
   - Residency is no longer visible in a segment, so `useEditorState` keeps a
     `residentVersion` ref (bumped on the store's `evicted` / `loaded`) for
     computeds such as `clipLoading`.
   - ⚠ A consequence to keep in mind for step 4: an async job that kept a
     segment list across an await used to keep the buffers alive through the
     segments. Now a buffer RELEASED meanwhile (undo history trimmed, its file
     closed) makes the late read throw `UnknownBufferError` where it used to
     read stale audio. Applies pin their document and block edits, so this
     reaches only superseded background measurements.
   - Tests: `test/ui/segmentsById.test.js` (was `segmentBuffers.test.js`), the
     suite, `npm run smoke` (its Cold buffers pass counts cold ids still named
     by a segment instead of placeholders).
2. **DONE. Chunked sources.** Source records, sources cut into chunks on entry,
   `copySamples` across chunk boundaries, playback scheduling one node per
   piece (still the whole pass at once). Autosave and the spill directory
   move to chunk files.
   - **Two layers.** `platform/sourceStore.js` (new) holds a record per source
     and cuts its audio into chunks of `SOURCE_CHUNK_FRAMES` (2^19). Each chunk
     is one buffer of stage 1's `bufferStore.js`, unchanged but for a
     `persisted` event, under the id `<sourceId>.c<n>`. So the spill directory
     holds `<sourceId>.c<n>.f32` with no change to `spillStore.js`, and write-
     behind, verified eviction and the full-disk rule are per chunk already.
     The source store has the buffer store's interface by SOURCE id (the
     editor and `residency.js` use it as before) plus `shape`, `isResident`,
     `copySamples` and `chunk(id, n)`. Errors and events name the source.
   - A source of one chunk keeps the very AudioBuffer it was put with. A longer
     one is copied into chunk buffers and the original is let go, so opening a
     long file briefly holds it twice (as decoding already did); step 5 removes
     that.
   - `store.buffer(id)` THROWS for a source in several chunks: no whole buffer
     exists. `audio/sources.js` gives readers `copySamples`, `sourceSamples`
     (a view when the range lies in one chunk), `forEachRun` (chunk by chunk,
     no copy) and `sourcePieces` (the chunk AudioBuffers of a range). All
     twelve readers were moved to them; `sourceChannelData` is gone.
     `renderRegionToBuffer` moved to `audio/regionRender.js` so the suite can
     run it.
   - Still true: the policy keeps a hot source's EVERY chunk in memory. A cold
     source's chunks leave one by one, so `meta(id).resident` is "every chunk",
     and a source can be partly in memory.
   - **Scratch sources stay outside the store, whole.** A render's result is
     one array until step 6, so cutting it up would only copy it.
   - **Playback is planned in whole frames** (`audio/playbackPlan.js`, pure;
     `playback.js` starts the nodes). ⚠ This was forced, not chosen: a source
     node started between two context frames, or from between two samples, is
     interpolated for its whole length (measured in Chromium), and two nodes
     meeting inside a segment each interpolate toward a sample they do not
     hold, so the join was wrong by up to the full signal. A pass now maps the
     timeline onto context frames once and every piece starts on a frame from a
     whole sample. Side effect: a pass that starts off the grid (a clicked
     playhead) is no longer interpolated, and starts at most half a frame from
     where it did. `SEAM_GUARD_SAMPLES` applies to every piece.
   - A source at another rate than the context cannot be played in pieces (its
     node resamples across the joins). It gets one node per segment over a
     whole buffer, as before; `playback.js` builds that buffer when the source
     is in several chunks and drops it at Stop. Restore resamples stored
     samples to the context's rate, so this should not arise; step 4 left
     it so (see its notes).
   - **Autosave:** an apply's output is `buffers/<id>.c<n>.f32`, one file per
     chunk, each read through `store.read` from memory or the audio disk. The
     manifest's buffer entry carries `chunkFrames`; an entry without it is a
     pre-stage-2 single `.f32`, still restored. `MANIFEST_VERSION` did not
     change (a bump would discard users' existing recovery copies). An opened
     file's own bytes (`.bin`) are unchanged.
   - Dev builds take a chunk length from `localStorage['wavely:chunk-frames']`;
     `npm run smoke` and `autosave:check` set 4,099 frames, so the whole editor
     runs on sources with a join every 85 ms.
   - Tests: `test/ui/sourceStore.test.js`; `test/ui/chunkedReads.test.js` runs
     every reader and the playback plan at chunk sizes from one frame up and
     requires results identical to the one-chunk store's;
     `npm run chunks:check` (below).
   - **Measured** (`npm run chunks:check`, Chromium in this sandbox):
     - *The playback graph rendered offline*, five passes at 4,096-frame chunks
       and five at the real 2^19: every sample is the timeline's. Not always to
       the bit: for about one frame count in ten `n / rate * rate` is not `n`
       in doubles, and that node is interpolated by about 1e-12 of a frame. At
       most 1,365 of 3.2 million samples differ, by at most 2.3e-10 (−193
       dBFS). The old one-node-per-segment scheduling was right on passes that
       started on a frame and interpolated everything on the two that did not.
       ⚠ Not yet listened to, in any browser; Firefox and Safari not measured.
     - *1,000 chunk files in one directory* (131 MB): written 6.2 s, listed
       with sizes 0.28 s, loaded back 8.0 s, deleted 0.31 s, a dead tab's
       swept in 0.34 s. About 6 to 8 ms per FILE, whatever its size.
     - *Chunk length, one minute of stereo:* 2^16 / 2^17 / 2^18 / 2^19 / 2^20
       frames = 44 / 22 / 11 / 6 / 3 files, loaded in 366 / 225 / 142 / 96 /
       53 ms; one channel of one chunk read cold in 4 to 10 ms at every length.
       So shorter chunks load no faster per chunk and cost more per second of
       audio. 2^19 stands (decision 2).
     - Three hours at the real length (`-- --long`, about 1,000 files, 4 GB)
       was NOT run here.
3. **DONE. Rolling playback.** The look-ahead scheduler, pinning, cold start
   and underrun handling, taking a timeline, a clock and an output. The whole
   file is still hot, so any regression is a scheduling bug and not a loading
   one.
   - **`audio/playbackScheduler.js`** (new) is the scheduler:
     `createPlaybackScheduler({ context, output, audio, onTransport, onWaiting,
     onError })` with `start / setLoop / setRegion / stop / pump / positionAt /
     ended`. It knows nothing of Vue, the effect chain or the store.
     `audio/playback.js` keeps its exports and is now the editor's glue round
     one instance: the chain as output, the chain's latency and the playhead,
     the silence feed, the audio session.
   - A pass is planned as pieces WITHOUT their audio (`planPieces`; a piece
     names its chunk), so it can be planned while chunks are on disk. Each
     `pump` (the animation frame, a 200 ms timer for a hidden tab, a chunk
     arriving) gives nodes to the pieces that start within `SCHEDULE_HORIZON_
     SEC` (10 s), in order, stopping at the first whose chunk is not in memory.
   - **Holds.** Chunks of every sounding node and of every piece that starts
     within horizon + `LOAD_AHEAD_SEC` (20 s in all, about two chunks) are
     held: pinned and loaded (`holdChunks` in `audio/sources.js`, over the
     store's new `pinChunks` / `ensureChunks` / `chunkResident`). A hold is
     dropped when its node has ended. So a chunk is asked for at least 10 s
     before its piece is scheduled and 20 s before it sounds.
   - **Loops** keep their rule: the repeat is booked 150 ms ahead of the seam,
     on the frame after the pass's last (the next pass's `shift` is derived
     from the last one's, not from seconds). The repeat's first chunks are
     held like any others, so a wrap onto audio that has left memory does not
     wait. A hidden tab books 2.5 s ahead (its timers run about once a second;
     before, a hidden tab's loop went silent after one repeat), and a loop
     shorter than the lookahead books as many repeats as fit.
   - **A stall, for both cold start and underrun.** When the next piece cannot
     start on time (its chunk is not in memory 30 ms before it is due) the pass
     stalls at that piece: scheduled nodes play out, the position holds,
     `onWaiting(true)` fires. When the chunk lands a new pass starts from that
     exact frame, 30 ms ahead of the clock. Nothing is skipped or repeated.
     Play from cold audio is the same thing at the first piece. The Play
     buttons pulse once a wait has lasted 150 ms (`playbackLoading` in
     `useTransport.js`).
   - ⚠ **It never starts a node late.** A node started after its time plays
     from its beginning anyway, late against the playhead and over the next
     piece. The old engine did this whenever a frame arrived after a seam
     (the repeat was booked at a time already past). Now a missed piece is a
     stall resumed in the same pump, and a missed seam starts the repeat
     afresh 30 ms ahead. One test that jumped the clock over a seam in a
     single frame was changed to take two.
   - A chunk that cannot be loaded (its disk copy is lost) stops playback with
     a toast. Re-decoding it from the opened file, as stage 1 does for a whole
     buffer, is left to step 4, where a cold chunk under the playhead first
     becomes possible in the editor.
   - Region changes re-plan what has no node yet, on the frames the pass
     already plays on; scheduled nodes are stopped at a new, earlier end as
     before.
   - Tests: `test/ui/playbackScheduler.test.js` rebuilds what is HEARD from
     the nodes started (each buffer at its start frame, cut where stopped) and
     compares it with the timeline: rolling top-up, holds, an arrival in time,
     an underrun, cold start, a frozen page, loops (cold wrap, stalled wrap,
     hidden tab, missed seam), region changes, a lost chunk, and the real
     store evicting everything not held. `test/ui/playbackLoop.test.js` is
     unchanged but for that one test.
   - **Measured** (`npm run playback:check`, Chromium in this sandbox):
     - *Rendered offline with the audio on real OPFS*, pumped every 100 ms,
       everything not held evicted at each pump, at 4,096-frame and real
       chunks: a 50 s pass, a 45 s loop twice round (its start re-loaded for
       each wrap) and an underrun (a chunk held back 6 s) are the timeline's
       samples with 0 wrong; the underrun is 6.0 to 6.1 s of silence and
       resumes on the very sample. At most 3 of 6 real chunks were in memory.
     - *One chunk from OPFS* (4.2 MB stereo): 13 ms median, 17 to 37 ms at the
       95th percentile, 40 to 71 ms worst of 60.
     - *Underruns against a slow disk:* ten minutes, every chunk cold, on a
       clock running 40x, the disk reading ONE chunk at a time in a set time
       (in playback seconds; a chunk plays for 10.9 s). 0 underruns at 4 and
       8 s a chunk; 7 at 10 s (42 an hour, 2.5 s stalled in all); at 12 s and
       beyond every chunk underruns (354 an hour), as it must: the disk is
       slower than playback. Play from cold waits for one chunk's load. The
       real disk is about 800 times faster than the 10 s where it starts.
     - *A real AudioContext from cold:* 45 to 73 ms from Play to first sound,
       no stall across the chunk boundary in 14 s.
     - ⚠ Not listened to. Not run in Firefox or Safari. Once behind, the
       scheduler resumes as soon as one chunk is in and stalls again at the
       next; waiting for more before resuming would be kinder to a disk that
       slow, and is not built.
4. **Windowed residency.** The windows of 4.3, `withRegionAudio` and its guard
   test, the promise path for edits; the stage 1 loading states for file
   switch, undo and clipboards are removed. *A long open file now costs a few
   chunks while you play and edit it. The multi-track design can start here.*

   **Built (December 2026).** What it turned out to be:
   - **Windows** (`audio/hotWindows.js`, pure; the editor's `hotBufferIds`
     returns its result). Residency is now per chunk: `store.setHot(ids,
     windows)` takes a map of source to chunk numbers, and the policy passes
     it through. For the active file: the chunk before the playhead and two
     after; a quarter second either side of each selection edge
     (`EDGE_MARGIN_S`, enough for a zero-crossing search and a join's
     crossfade, and reaching past a piece's own ends into the source, which is
     where a crossfade's overlap comes from); a looping selection whole up to
     2 min, its first chunks beyond that. Also the current clipboard's edges.
     Nothing is kept for another file, an undo step or another clipboard. The
     editor loads the windows when the playhead, selection, loop, file,
     revision or clipboard changes (`warmWindows`, a synchronous watcher), but
     only once a disk exists: under the write-behind threshold nothing has
     left memory and nothing is asked.
   - **Reading** (`audio/regionAudio.js`). `withRegionAudio(segments, start,
     end, fn, { lead, tail, beyond })` works out the region's chunks, pins
     them, loads the cold ones, runs `fn`, and releases when `fn`'s result has
     settled. ⚠ **When every chunk is already in memory it calls `fn` at once
     and returns its plain value.** That was the decision that kept the step
     small: a session that fits in memory (most of them) runs exactly the code
     paths it ran before, synchronously, and only a cold read becomes a
     promise. Round it: `readRegion` (the common render), `withSpansAudio`
     (several spans, e.g. a spread sample of a long file), `whenRegionAudio` /
     `whenSpansAudio` (a measurement: `use(read())` now, or when loaded and
     still `current()`), `readIfLoaded` (drawing: null and a load request, a
     callback when it lands), `afterAudio` (use a maybe-promise).
   - **The guard** (`test/ui/regionAudioGuard.test.js`) scans `src/` for calls
     of the twelve readers that are not lexically inside a wrapper's
     arguments. Six calls are listed with reasons (a reader calling a reader;
     two wrapped by reference). A second test fails when a module outside the
     known readers touches samples directly, so a new reader cannot be added
     without joining the list.
   - **Edits** (`editWithAudio` in the editor). Cut, paste, silence, insert
     silence and delete-spans name the times they read round. In memory: the
     edit runs and returns `true`, as before. Otherwise a promise: the audio
     loads, and the edit lands only if the file is still active, its revision
     has not moved and it is not processing; an edit overtaken resolves
     `false`. A paste also needs the clip's edges (the whole clip when a
     stereo clip goes into a mono file). `applyToRegion` with `smoothEdges`
     holds both edges from before its render to its commit.
   - **Removed:** `loadingDocumentId`, `historyLoading`, `clipLoading`,
     `holdDocumentAudio`, `FileLoading.vue`, `hotBuffers.js`, the warm-up of
     the newest undo steps, and the rule that a processing file's audio stays
     in memory (its readers pin what they read). `setActiveDocument`, `undo`,
     `redo` and `selectClip` are synchronous.
   - **Drawing never waits.** The waveform draws from the peak cache where the
     samples are on disk (never lower than the truth, at most a bucket wider)
     and asks for them; the loupe, the plugin scopes and a drag's snap to zero
     crossings show nothing until their audio is in; spectrogram tiles load
     their frames through `withRegionAudio`. The store's `loaded` event bumps
     `residentVersion`, and the waveform redraws on it.
   - **Lost audio** (`setLostAudioHandler`): a chunk that will not load is
     decoded again from the opened file when we hold it, for playback and for
     every wrapper alike (this was left over from step 3). Otherwise the read
     rejects, and the editor drops the undo steps and clipboards that need the
     source, with a toast. A timeline that plays it keeps its steps.
   - **A source at another sample rate** (a paste from a 44.1 kHz file into a
     48 kHz one) still plays as one node over the whole source, so playback
     holds all of its chunks while it is near. Left as it is: the cost is one
     clip, and the fix is resampling at the paste.
   - ⚠ **A whole-region read still holds its whole region.** An apply, a save
     or a measurement over three hours loads three hours, as before this
     step; only then does it let go. Steps 6 and 7 are what change that.
   - Tests: `test/ui/windowedResidency.test.js` (the windows; the wrappers
     against a real store on a fake disk; the editor on 1,000-frame chunks: a
     40 s file is 320 chunks and keeps 6 or fewer, a cut at warm edges is
     immediate, a cut made before its edges arrive lands later, an overtaken
     edit is dropped, undo / file switch / clipboard choice wait for nothing,
     a lost chunk). `npm run smoke`'s cold pass now evicts down to the windows
     and then plays, edits, undoes, reverses the whole file and previews a
     compressor.
   - **Measured** (`npm run playback:check`, Chromium in this sandbox):
     - *Three hours of stereo* (1,080 chunks, 3.86 GB in OPFS, written in
       about 20 s), played through on a clock running 120x under the windows
       with no budget beyond them: **14 MB in memory at the median, 18 MB at
       most** (a chunk is 4 MB). Ten minutes read whole half way through took
       0.8 to 1.0 s and held 238 MB until it was done; 6 MB were left at the
       end. Two stalls in the run, at a speed where a chunk plays for 91 ms.
     - *Time to first sound from cold:* 45 to 46 ms on a real AudioContext
       (one chunk's load, 13 ms median).
     - *24 timelines from one store* (five minutes each, 2.57 GB, every chunk
       cold, a clock running 10x, one scheduler a timeline): all 24 sounding
       0.37 to 0.46 s after Play, no underruns, 288 MB in memory throughout,
       which is three chunks a timeline.
     - ⚠ The fast clocks drive the scheduler, the store and the disk; no audio
       is rendered at those speeds. Chromium only. Not tried on a phone.
5. **Streaming import** for WAV, AIFF and FLAC, then MP3 / M4A through
   WebCodecs. **BUILT (December 2026).**
   - **When.** A file is opened this way when today's check would warn about
     it or refuse it, or when it decodes to more than a quarter of the device
     budget (`shouldStreamImport` in `platform/memoryBudget.js`;
     `decodeAudioData` holds about twice the decoded size while it works).
     **On a desktop a file that needs resampling stays in memory up to 40 %
     of the budget** (`STREAM_IMPORT_SHARE_RESAMPLED`, December 2026, owner:
     import is one file at a time and its memory is transient, and resampled
     is where streaming is slow): about 70 minutes of stereo at 48 kHz on a
     4 GiB budget, a decode peak of 4 to 5 GB. Only when the file's header
     names a rate that is not the editor's (WAV, AIFF, FLAC, MP3; an M4A's
     rate is not read, so it keeps the quarter). Never on a phone or tablet.
     Reasoned, not measured on an 8 GB machine.
     Shorter files keep using `decodeAudioData`. It needs a working disk, a
     format the decoders read, and room in the browser's storage
     (`storageRoomFor`, from `navigator.storage.estimate`); with no disk or
     another format the old path and the old limits apply, and the refusal
     says which of the two it was. Dev builds:
     `localStorage['wavely:stream-import'] = '1'` streams every file that can
     be, which is how `npm run smoke` and `autosave:check` drive it.
   - **The decoders** (`src/audio/import/`) are pull-based over a byte reader
     (`file.slice` a window at a time), each giving `{ sampleRate, channels,
     frames, blocks() }`: `pcmStream.js` (WAV incl. RF64, extensible and open
     `data` sizes; AIFF / AIFF-C `sowt` / `fl32`), `flacStream.js` (our own
     decoder: every subframe type, the stereo modes, variable block sizes; no
     CRC check), and `codecStream.js` over WebCodecs `AudioDecoder` with two
     small demuxers, `mp3Demux.js` (frames, the Xing / LAME header) and
     `mp4Demux.js` (the first audio track's sample tables and edit list).
     `streamImport.js` resamples to the editor's rate, cuts store chunks and
     builds the peak cache as it goes. It all runs in
     `workers/importWorker.js` (protocol in `importServer.js`), which sends
     one chunk and waits for the main thread to say it is stored.
   - **Into the store.** `store.begin(id, …)` is a writer: each chunk is put,
     written to disk and dropped from memory before the next is asked for; the
     source joins the store only at `finish()`, and `abort()` deletes what was
     written. `importStreamed` (`import/importFile.js`) drives it and resolves
     `ok`, or `unsupported` / `disk` / `cancelled` / `failed` with nothing
     left behind. The editor opens the document on the finished source
     (`importStreamedDocument`), remembers it as streamed, and keeps the File:
     a lost chunk is decoded again by the same path (`rewriteLostChunks`
     writes only the chunks that are missing), and session autosave restores
     such a file from its stored bytes the same way.
   - **Resampler.** `dsp/resample.js` gained `createResampler` (blocks in,
     blocks out, the same samples as `resample()` of the whole to the bit);
     the kernel is unchanged, and now a polyphase table for rational ratios.
   - **UI.** A card at the bottom of the screen while a long file opens (name,
     percentage, Cancel; `ImportNotice.vue`, state in `useFileImport`).
   - ⚠ **16-bit scaling.** Chrome's `decodeAudioData` scales a negative 16-bit
     sample by 1/32768 and a positive one by 1/32767. The streaming decoders
     do the same (`int16ToFloat`), so both paths give the same samples, and it
     is the exact inverse of our encoders, so a 16-bit file opened and saved
     unchanged is bit for bit the same file. (The first cut scaled both by
     1/32768 and measured −90 dB from the browser.)
   - **Measured** (`npm run import:check`, Chromium in this sandbox; files
     made by ffmpeg, 5 rate / channel combinations per encoding, opened at
     44.1 and 48 kHz):
     - *At the file's own rate, the two paths give the same samples:* WAV
       24-bit and float, FLAC 24-bit, MP3 (with and without a Xing header) and
       M4A identical (−240 dB), same length, no offset; WAV and FLAC 16-bit
       −145 dB re peak (one float32 rounding).
     - *Resampled, they differ by the resamplers:* largest difference −28 to
       −32 dB re peak, −40 to −45 dB rms, same length (±1 frame for an MP3
       with no Xing header), no time offset. The browser's resampler rolls
       off from 18 kHz (−0.7 dB at 18 k, −2.6 at 19 k, −7 at 20 k) and leaves
       residue 40 to 50 dB under a tone; ours is the Save dialog's (flat to
       0.95 of Nyquist, −90 dB stopband). So a streamed file at another rate
       is slightly BRIGHTER above 18 kHz than the same file decoded the old
       way. Not auditioned.
     - *Twenty minutes of stereo at 44.1 kHz* (439 MB decoded), opened at 48
       kHz / at 44.1 kHz, against `decodeAudioData`:

       | File | Streamed, resampled | Streamed, same rate | `decodeAudioData` | Browser memory rise, streamed / old |
       |---|---|---|---|---|
       | WAV 16-bit | 22.9 s | 3.8 s | 4.4 s | 212 MB / 1031 MB |
       | WAV 24-bit | 25.2 s | 4.2 s | 4.6 s | 169 MB / 1089 MB |
       | AIFF 24-bit | 23.1 s | 3.8 s | not decoded | 124 MB / — |
       | FLAC 16-bit | 27.3 s | 8.3 s | 5.1 s | 150 MB / 903 MB |
       | MP3 | 23.7 s | 5.3 s | 6.1 s | 174 MB / 811 MB |
       | M4A | 24.2 s | 4.5 s | 5.8 s | 179 MB / 1404 MB |

       The store never held more than one chunk (4 MB) and nothing afterwards.
       ⚠ **Resampling is the cost:** about a second per minute of stereo, five
       times the browser's. **It is split across two threads** (December 2026,
       `audio/import/resamplePool.js (was resampleHelper.js; a pool of workers since December 2026)`, `workers/resampleWorker.js`): the
       import worker keeps half the channels and a worker of its own takes
       the rest, block by block, so both run at once; the samples are the
       ones one thread makes (tested). No helper for a mono file or at the
       file's own rate; one that cannot start (no nested workers, no answer
       in 4 s) is done without; one that fails part way fails the import.
       Measured in the same sandbox, the resampled import above, two threads
       against one (`resampleThreads: 1`):

       | File | 20 min, two threads | 5 min, two threads | 5 min, one |
       |---|---|---|---|
       | WAV 16-bit | 18.9 s | 4.5 s | 6.4 s |
       | WAV 24-bit | 19.9 s | 4.2 s | 6.7 s |
       | AIFF 24-bit | 19.2 s | 5.0 s | 6.9 s |
       | FLAC 16-bit | 25.1 s | 6.4 s | 8.3 s |
       | MP3 | 22.0 s | 6.0 s | 7.2 s |
       | M4A | 23.3 s | 6.0 s | 8.1 s |

       So a fifth to a third off, not half: the helper halves the
       resampling, and the decode, the peaks and the disk still take their
       turn on the import worker between blocks. Still three to four times
       `decodeAudioData`. A shorter kernel would change what Save shares and
       is not done.
   - **AIFF is accepted** (`.aiff`, `.aif`; added after step 5). Chrome's
     `decodeAudioData` does not decode it, so `decodeAudioFile`
     (`audio/loader.js`) sends any file whose first bytes say AIFF to our
     PCM decoder in every browser: a short one whole, in the import worker
     (`decodeWhole`), a long one streamed. Session restore and a lost
     buffer's re-decode use the same function. Its length for the size
     check comes from the header (`sourceFormat.durationSec`), since the
     audio element cannot read it. An AIFF-C in µ-law or ADPCM is left to
     the browser (Safari only). Saving one defaults to WAV, as before.
   - **Not done:**
     - OGG / Opus and fragmented MP4 fall back to `decodeAudioData`.
     - A streamed import is one file at a time and shows no time remaining.
     - `probeDuration` decides the path from metadata; a file whose length
       cannot be read goes the old way.
     - Measured in Chromium only. Safari and Firefox are untested; where
       `AudioDecoder` is missing or refuses the codec, MP3 / M4A keep today's
       limit (open decision 4).
   - Tests: `test/dsp/streamImport.test.js` (each decoder against ffmpeg-made
     fixtures in `test/fixtures/import/` and against our own encoders, the
     demuxers, the resampler in blocks, the pipeline) and
     `test/ui/streamedImport.test.js` (the writer on a fake disk: nothing left
     in memory, full disk, cancel, unsupported, a lost chunk rewritten; the
     editor on 1,000-frame chunks). `npm run smoke` has a "Streamed import"
     step, and `npm run autosave:check` restores a streamed file.
6. **Streaming applies and measurements.** *Built (December 2026), for the
   paths listed; the rest keep today's whole-region render — see "Not done".*
   - **When.** `regionStreams(frames, channels)` (`audio/regionStream.js`),
     asked by each apply: the region's samples pass a quarter of the device
     budget (`shouldStreamRegion`, `STREAM_REGION_SHARE`) AND there is a
     working disk. Otherwise everything renders as before, unchanged. Dev
     builds: `localStorage['wavely:stream-apply'] = '1'` streams every apply.
   - **Reading.** `renderRegionFrames` (`regionRender.js`) gives any window of
     a region read, the same frames the whole read has by construction (one
     piece arithmetic); `readRegionFrames` pins only that window's chunks.
     `regionWindows` / `scanRegion` / `streamMap` walk a region 2^18 frames
     at a time. After each window the editor's residency pass runs, so what
     a long read loaded leaves memory again.
   - **Writing: a rendered source** (`audio/renderedSource.js`). A streamed
     apply returns, in place of an AudioBuffer, a small object naming a source
     ALREADY in the store: `{ renderedSource, id, length, sampleRate,
     numberOfChannels, duration, peak, peaks }` (its `getChannelData`
     throws). `createRenderedSink` cuts the blocks it is given into store
     chunks through `store.begin`, and builds the waveform peaks and the
     sample peak on the way. So the ~25 commit sites did not change:
     `replaceRegion` adopts it (and sets its peak cache at once: most applies
     set theirs a tick later, and a draw in between would read samples that
     are on disk), `computePeakCache` returns its `peaks`. One that is never
     committed (an apply that failed, a document switch) is deleted when no
     file is processing (`sweepRendered`), or at once by `discardRendered`.
   - **Plugins: the worklet processors, in a worker.** All 19 processor
     modules register at module scope when `registerProcessor` exists, so
     `audio/workletHost.js` defines the worklet globals (`workletGlobals.js`,
     imported first) and imports them; `createWorkletChain` then runs the
     registered classes on 128-sample blocks, stages in series, exactly as
     the offline context's graph does. `workers/renderWorker.js` serves it;
     `streamWorkletRegion` (`streamedApply.js`) feeds it the pre-roll, the
     region and the latency tail a window at a time, drops the pre-roll and
     latency, and writes the rest to the sink. One thread, in order, so it is
     the continuous render. ⚠ Never import `workletHost.js` on the main
     thread: it defines globals.
   - **Chunk-capable plugins in parallel** (`streamChunkedRegion`): the same
     `planChunks` seams, grid and 6 s run-in, in 30 s chunks
     (`STREAM_CHUNK_S`), on up to cores − 1 workers (≤ 8, and no more than a
     quarter of the budget holds at three chunk sizes each), written in
     order; a worker takes its next chunk only when the one a pool-length
     earlier is written, so a slow first chunk cannot pile results up. With
     one worker to spare the one-thread render above runs instead. LA
     Classic 76's peak restore takes the trim from the result's `peak` and
     applies it in a second streamed pass (`streamGain`).
   - **The simple renders** (`audio/streamedOps.js`): Volume, Peak Normalize
     (a scan for the peak, then the gain), Fade, Invert, Reverse (windows
     from the end), Convert to mono, Channel Mixer.
   - **The Effect Chain.** Each slot's streamed result is the next slot's
     input by id (no scratch copy), and is deleted once the next has
     rendered. A shared before / after reads a streamed result back whole
     (ten minutes at most).
   - **Whole-file measurements as step readers** (`regionAudio.js`): the peak
     (`regionPeakSteps`), the level alignment nine plugins measure on open
     (`regionAlignSteps`) and the band spectrum (`bandSpectrumSteps`) are
     generators that yield the spans they are about to read. Run plainly they
     are the synchronous readers they were (`regionPeakDb` etc.); run by
     `readInSteps` each batch (10 s of timeline) is loaded and pinned, and the
     one before let go. One body, so one answer. `whenRegionSteps` /
     `withRegionSteps` pick: at once when the audio is in memory.
   - **Measured** (`npm run apply:check`, Chromium in this sandbox, 4 cores;
     a synthetic narration, stereo, 48 kHz):
     - *Identity.* 19 plugins on a 67 s region starting off every block and
       chunk edge, streamed against today's render: IDENTICAL, every sample
       (LA Vintage 2A, LA Classic 76, Scheps, De-Esser in both modes, Reso
       Tame, PHATaSS, Saturation Workbench, VoxPressor, Soft Clipper,
       Cambridge Inflator, Air Boost, EQ, Hi-Freq Limiter, Plosive Tamer,
       Tube Saturation, Hum Remover, Room Denoise adaptive, DeReverb). So the
       worker's arithmetic is the audio thread's here; denormal handling was
       the worry and did not show.
     - *Ten minutes (220 MB of samples), whole file:*

       | Plugin | Streamed | In memory | Browser memory rise, streamed / in memory | Difference |
       |---|---|---|---|---|
       | LA Vintage 2A (parallel) | 13.9 s | 10.8 s | 146 MB / 1170 MB | none |
       | De-Esser, Natural (parallel) | 13.9 s | 11.7 s | 322 MB / 843 MB | none |
       | Cambridge Inflator (one thread) | 16.7 s | 12.0 s | 210 MB / 949 MB | none |
       | DeReverb (one thread) | 170 s | 208 s | 77 MB / 1021 MB | none |

       The store held 8 to 20 MB of the file at most. ⚠ The streamed rise is
       mostly the workers themselves (each loads the kernels), not audio, so
       it does not grow with the file; three chunk workers cost more than one
       render worker.
     - ⚠ *A wrong test signal looked like a seam bug first.* A "voice" made
       as sin(2π·f0(t)·t) sweeps ever wider with t; three minutes in it is
       continuous high-frequency content, which the De-Esser's Natural mode
       reads as ONE sibilant lasting seconds. A chunk that starts inside such
       an event decides it differently (−36 dBFS at that seam, whatever the
       run-in). Real sibilants are ≤ ~240 ms, and today's in-memory parallel
       apply has the same exposure at its own seams; on material with
       sustained high-frequency content (cymbals, hiss) the Natural mode's
       parallel render is not exact. Not changed here.
   - **Measurements and Loudness Normalize (second pass).** The paths that
     are whole-file by nature read a streamed region a window at a time too,
     on a worker (`workers/streamOpWorker.js`), one window in flight at a
     time: `runStreamOp` (`audio/streamSession.js`) feeds the region to one
     STREAM OP (`audio/streamOps.js`), each the window-at-a-time twin of an
     in-memory function that stays as it is for a region that fits:
     - *Loudness* (`createLoudnessMeter`), *Statistics*
       (`createStatisticsMeter`) and the Spectrum Analyzer's SELECTION average
       (`createAverageSpectrum`). LUFS, sample peak, per-channel figures and
       the spectrum are the in-memory ones exactly; RMS and the noise floor
       add the channels' sums (the last bit of a double may differ). True peak
       screens against the loudest sample SO FAR, which interpolates round
       more samples than the in-memory pass, never fewer.
     - *Loudness Normalize.* The solve is ONE generator, `normalizeSteps`
       (`dsp/loudnessNormalize.js`), driven by the in-memory render and by
       `streamLoudnessNormalize` (`audio/streamedLoudness.js`): the region is
       read once to measure, once per pass of the solve (`createGainLimiter`,
       the gain and limiter in windows, sample for sample) and, when the
       limiter's solve ran, once more to write the result. The report is the
       in-memory report; the result is a rendered source.
     - *Remove Silences* (`createPhraseEnvelope` + `findPhrasesInEnvelope`,
       with Statistics in the same pass for Find Levels) and *Beat Slicer*
       (two passes: `createOnsetFlux` + `pickOnsetFrames`, then
       `createOnsetRefiner`). The same phrases and hits.
     - *VoxPressor's exact restores* (`audio/voxPressorExactStream.js`,
       `voxExactSteps`): one pass per stage, the kernels in 128-sample blocks
       from their first sample (`audio/streamStages.js`). Equal to the
       in-memory figures to 1e-6 dB (the limiter snaps an idle gain to 1 at
       the end of each call, so its windows are not bit-identical).
     - *PHATaSS's TAPE makeup* (`tapeMakeupOp`): always the exact reading on
       a streamed region, preview included; the fast bounded search needs the
       region in hand.

     A newer request from the same owner ends a streamed one, as it ends an
     in-memory one. Tests: `test/dsp/windowedMeters.test.js` (each twin
     against its in-memory function at awkward window sizes) and
     `test/ui/streamedMeasure.test.js` (each op over a chunked store on a fake
     disk). `npm run smoke`'s "Streamed apply" step applies Loudness Normalize
     and opens Statistics, Remove Silences and Beat Slicer on a streamed file.
   - **Auto Leveler and Mix Paste (third pass).**
     - *Auto Leveler.* Its analysis held a mono copy of the region and a
       K-weighted copy beside it: 8 bytes a frame, as much as the stereo
       region. It now keeps neither (`dsp/autoLevel.js`). The K-weighted
       energy is only ever asked about ranges that end on a lattice the hop
       grid fixes, so `PowerCells` keeps the sum between neighbouring
       lattice points (two or three numbers per hop) and adds cells for a
       range. The raw audio is asked one thing, the energy of each crossfade
       candidate window in the gaps between clips; the gaps are the mask's
       unvoiced runs, known before the audio is read, so `GapPowerSums`
       lists every window up front and sums it as the audio goes by, with
       `BlockPowerSum`'s own arithmetic (a window not listed throws).
       `createAutoLevelAnalysis` is fed the mono signal in pieces of any
       size; `prepareAutoLevel` is the same analysis fed once, so the
       in-memory path lost its K-weighted copy too. ⚠ That moved the
       in-memory K-weighted sums by a last bit (cells added in order where a
       block table was subtracted); the server-parity suite still passes.
       `streamAutoLevelPrepare` / `streamAutoLevelApply`
       (`audio/streamedAutoLevel.js`) read the region a window at a time:
       one read to analyse, one to write. The prepared analysis, the solved
       curve and the levelled samples are the in-memory ones exactly
       (`test/ui/streamedLevelAndMix.test.js`, at 11.025, 32 and 48 kHz).
     - *Mix Paste* (`audio/streamedMixPaste.js`): the clip read a window at
       a time at its own rate and channel count, converted in blocks
       (`createResampler`), mixed to mono for a mono file, added to the
       timeline's frames. The in-memory samples and peak exactly, for a clip
       at another rate and one that runs past the end. ⚠ The conversion runs
       on the page's thread, a window at a time (the in-memory path uses a
       worker). To do if it feels sluggish on a long clip at another rate:
       move it to a worker, as the streamed import does
       (`import/resamplePool.js`); noted at the top of the file.
     - ⚠ *A bug this found:* `applyToRegion`'s `smoothEdges` held the audio
       round the region's edges but not the two ends of a STREAMED result,
       which are on disk, so the crossfade was skipped (logged, the edit
       stood). Reverse, Invert and Channel Mixer had it too, on a streamed
       selection that is not the whole file. The result's ends are now held.
       `npm run smoke`'s "Streamed apply" step mixes a copy in mid-file.
     - Not run: the Auto Leveler's streamed path in a browser (it needs the
       server's voice detection); neither on a file longer than the tests'.
   - **Not done:**
     - *Still rendered whole:* the deprecated Sibilance Editor (Noise
       Reduction and the mastering upload were done in step 7; Mix Paste and
       the Auto Leveler in a third pass, above).
     - *Still read whole:* PHATaSS's bench-only output trim, a chain slot's
       `renderUpstream` (a synchronous read of a scratch result, used for
       short samples).
     - The streamed measurements cost a read of the region per pass and were
       timed only on the smoke test's short file, not on a long one.
     - No path refuses past the cap (the design's "refused meanwhile"): an
       unconverted one tries as it always did, so nothing a desktop does
       today was taken away.
     - A streamed parallel apply cuts more seams than the in-memory plan
       (30 s chunks), so the two need not be bit-identical where a seam
       leaves residue (tested ≤ −144.5 dBFS); they were identical here.
     - Chromium only. A module worker importing the processor modules is
       untried in Safari and Firefox; nothing was run on a phone.
   - Tests: `test/ui/streamedApply.test.js` (windows against the whole read;
     the sink; every simple render, the worklet host per kind of plugin, the
     parallel plan and the step readers against their in-memory results, on
     1,000-frame chunks and a fake disk; workers in-process via
     `test/helpers/inlineRenderWorkers.js`). `npm run smoke` has a "Streamed
     apply" step (Reverse and a compressor's Apply streamed in the editor,
     played, undone, redone).
7. **Streaming save, export and server upload.** *Built (December 2026), for
   the paths listed; share and the rest keep the whole-region render — see
   "Not done".* A mixdown is this step's render over several timelines.
   - **When:** the same test as step 6 (`regionStreams`: the timeline's
     samples pass a quarter of the memory budget, and the disk works).
     Shorter files, and any file with no disk, are encoded in memory as
     before.
   - **The encoders take windows** (`src/audio/streamEncode.js`,
     `createStreamEncoder`): `push(channelData)` returns the file's next
     bytes and `finish()` the last ones plus, for FLAC and MP3, a `header`
     to write over the file's first bytes (FLAC's frame sizes and MP3's Info
     tag are known only at the end; the WAV header is written first, since
     the length is known). Resampling is step 5's `createResampler`, one per
     channel. `createWavEncoder` (wavEncode.js), `createFlacEncoder`
     (flacEncode.js, sharing `writeFrame` with `encodeFlac`) and
     `createMp3Encoder` (mp3Encode.js: the same 18,432-sample blocks into
     LAME from the first sample; frame count and CRC kept as the stream goes
     by, `infoTagFrame`). **The file is the in-memory encoder's, byte for
     byte**, at any window size (`test/dsp/streamEncode.test.js`).
   - **The file is written to this tab's disk** (`src/audio/streamedSave.js`,
     `encodeRegionToFile`): region windows → the encode worker's streaming
     side (`serveStreamEncoder`; `open` / `push` / `finish` messages beside
     the whole-file message) → an OUTPUT FILE in the spill directory
     (`spillStore.output(name)` → `wavely-spill/<sessionId>/out-<name>`,
     written at any offset through the OPFS worker's `writer`). The result is
     `{ blob, mime, size, dispose }`: `blob` is the OPFS `File`, read from
     disk as it is used. It goes with the tab's other spilled audio when the
     tab closes.
   - **Why a file on our disk first, and not straight into the user's file:**
     one result then serves every delivery — `writable.write(blob)` for a
     Save with a file handle, an object-URL download where there is no write
     API, a zip part for a multi-file export, and 20 MB `blob.slice`s for the
     resumable upload — and a failed encode never leaves a half-written file
     under the user's name. The cost is the file existing twice for a moment
     (ours is removed once delivered).
   - **Save and Export** (`renderTimelineForSave` in `audio/export.js`
     resolves `{ bytes, mime }` or the on-disk form; take either through
     `fileBlob` / `fileSize` / `disposeFile`). `writeFileToHandle` takes the
     Blob. A zip takes an on-disk entry as `{ name, blob, crc }`
     (`blobCrc32` reads it in 8 MB slices), so the archive is a Blob of Blobs
     and is itself read from disk as it downloads. A page is never told when
     a download has finished reading, so a downloaded file's disk copy is
     kept ten minutes (`DOWNLOAD_KEEP_MS`) and removed at the first download from disk after that (`downloadRendered`).
   - **Server uploads** (`encodeRegionStreamed` + `UPLOAD_WAV`: float WAV at
     the file's rate): mastering's timeline and Noise Reduction's selection
     are written to disk and uploaded from there (`uploadBlob` already slices
     its Blob), then removed. **Noise Reduction's result is blended a window
     at a time** (`src/audio/streamedDenoise.js`, `blendDenoisedStream`: the
     server's WAV stays a Blob, read by `wavLayout` / `wavFrames` beside the
     same window of the selection, written as a rendered source), the same
     samples as `denoisedFromBlob` + `blendDryWet`. Such a result is not held
     for a second Process.
   - **Every other server path** (second pass, December 2026), so no upload
     and no returned result is held whole:
     - *`/api/analyze` and the synchronous `/api/spot` uploads* come through
       the same `encodeRegionStreamed`. Auto Leveler's voice-detection upload
       keeps its small format — mono, 16 kHz, 16-bit (`UPLOAD_VAD_WAV` with
       `mono`: the window's channels are averaged before the encoder, as
       `renderVadWavBlob` does) — resampled by our kernel where the in-memory
       path uses the browser's, so the two are the same format, not the same
       bytes. A sync spot effect's result was always handed back as a Blob.
     - *A mastering result* too long to hold is decoded by the STREAMING
       IMPORT of step 5 (`src/composables/serverResult.js`,
       `decodeServerResult`: the policy is `regionStreams` on the length
       that was sent), a chunk at a time straight to disk, and stands as a
       rendered source (`renderedFromStored`), which `replaceRegion` and
       `createDocument` take by id. The Blob is remembered as that source's
       file, so a lost chunk is decoded again and session autosave keeps the
       result as its own bytes. A format the streaming decoders do not read,
       or no working disk, falls back to `decodeAudioData`.
     - *A Noise Reduction job resumed after a reload* blends with
       `blendDenoisedStream`, as the job's own tab does; with no file left to
       blend into, the result opens as a new file through the same streaming
       decode. Both resumed kinds discard their source if the file changed
       while it was written.
     - Checked in Chromium by `npm run jobs:check`, which now also lands a
       resumed mastering result on its file and as a new file, and runs
       whole a second time with `JOBS_CHECK_STREAM=1` (every upload and
       result on the disk path, 4,099-frame chunks). Not timed on long
       files; the mastering panel's own in-tab landing and Auto Leveler's
       streamed upload are covered by the unit tests and the shared code,
       not driven in a browser.
   - **Measured** (`npm run save:check`, Chromium, real OPFS and workers, ten
     minutes of stereo at 48 kHz = 220 MB of samples; streamed against in
     memory, time and the most the browser's memory rose):

     | Format | File | Streamed | In memory |
     |---|---|---|---|
     | WAV 24-bit, 48 kHz | 165 MB | 5.3 s, 268 MB | 2.6 s, 465 MB |
     | WAV 16-bit, 44.1 kHz (resampled) | 101 MB | 18.8 s, 94 MB | 12.1 s, 759 MB |
     | FLAC 24-bit, 48 kHz | 107 MB | 13.8 s, 82 MB | 11.1 s, 763 MB |
     | MP3 192 kbps, 48 kHz | 14 MB | 21.7 s, 84 MB | 15.9 s, 486 MB |

     All seven format / depth / rate cases tried are byte-identical to
     today's file. Writing the finished file through a writable stream took
     0.0–0.3 s and reading it back in 20 MB slices 0.0–0.2 s, with at most
     64 MB more memory. The store held 8 MB of audio throughout. (The first
     row's 268 MB includes the first run's warm-up; one run each, not
     averaged.)
   - **Save to a file handle writes once** (added after step 7). It wrote
     the file to our disk and then copied it to the user's file. Now the
     encoder's bytes go straight into the handle's writable stream
     (`handleOutput` in `audio/fileSave.js`, passed as `output` to
     `renderTimelineForSave`), and the result is `{ written: true }` with no
     blob. The browser writes to a swap copy and replaces the file at close,
     so a Save that fails or is cancelled leaves the old file as it was, as
     before. A download, a zip and an upload still go through our disk: they
     need a Blob.
     `npm run save:check` encodes every format straight into a real file
     handle in Chromium and compares it with today's file: identical. ⚠ It
     saves DISK, not much time: the copy it removes took 0.0–0.3 s for a
     ten-minute file (the browser copies a Blob on disk quickly), and the
     direct Save measured within a second of the streamed one either way.
     What goes is the second copy of the file on the user's disk while it
     saves. Browser memory rose 93–135 MB against 34–73 MB into our own
     file (the stream's writes are buffered by the browser), still a fifth
     of the in-memory Save's.
   - **Not done:**
     - *Share* (the before / after page): capped at 10 minutes and still
       rendered and encoded in memory.
     - The server's result arrives as a `fetch` Blob; whether the browser
       keeps a large one on disk is its own business.
     - A streamed download's disk copy stays ten minutes, then goes at the next one or the tab's
       end: what was exported in those minutes is held on disk meanwhile.
     - Timed in Chromium only, one run per format; nothing on Safari,
       Firefox or a phone, and no file longer than ten minutes.
   - Tests: `test/dsp/streamEncode.test.js` (every format, depth and rate in
     windows against `encodeAudio`), `test/ui/streamedSave.test.js` (the
     whole path on a chunked store and a fake disk: bytes, clean-up after a
     cancel, a refused setting and a full disk; the zip; the Noise Reduction
     blend; the mono voice-detection upload; a stored source as a rendered
     source). `npm run smoke`'s "Streamed apply" step exports its streamed
     file and checks the download.

## 6. Costs and risks

- **Step 1 is wide.** About 60 references in 18 files and the tests that build
  segments by hand change together. It is mechanical and changes no
  behaviour, but it cannot be done piecemeal: a segment either holds its
  buffer or it does not.
- **Seams inside a segment.** Today a click-free join between two scheduled
  nodes depends on `SEAM_GUARD_SAMPLES`, found by ear in Chrome. Chunking
  puts such a join every 11 seconds of every file. Step 2 tests it by
  rendering the scheduled graph offline and comparing with the source sample
  for sample, and it needs a listen in Chrome, Firefox and Safari.
- **Playback regressions.** The scheduler is the most delicate code in the
  editor. Step 3 changed it while everything is still in memory; its tests
  compare what is heard with the timeline, but nobody has listened yet.
- **Many small files in OPFS.** Three hours of stereo is about 1,000 chunk
  files. Clean-up, quota accounting and the dead-session sweep were written
  for tens. Step 2 measured them at that count: fine (section 5). The cost
  that showed is per file, 6 to 8 ms to write or load one, which step 3's
  look-ahead has to allow for.
- **Decode parity.** A file opened by the streaming path must sound the same
  as one opened by `decodeAudioData`. MP3 decoder delay and resampler
  differences are the known traps.
- **Browser reach.** OPFS sync access and WebCodecs audio are both recent in
  Safari and Firefox. Each step keeps a fallback to today's behaviour.
- **Not measurable in this sandbox:** whether browsers return an evicted
  chunk's memory promptly, and real phone disks. Stage 1's manual protocol
  has the same gap. ⚠ It was NOT run before step 4 was built: step 4 is on
  the stage 2 branch only, and the protocol should be run on a real phone
  and a real long file before that branch is released.

## 7. What gets measured, and when

| Step | Measurement |
|---|---|
| 2 | OPFS with 1,000 chunk files; chunk boundaries bit-exact in an offline render of the playback graph; chunk length against load time and file count |
| 3 | Chunk load time on a throttled disk; underruns per hour of playback; loop wrap across a cold boundary |
| 4 | Memory while playing a three-hour file; time to first sound from cold; 24 timelines playing from one store (a test harness, no UI) |
| 5 | Import time and peak memory per format, against `decodeAudioData`; decoded-sample difference between the two paths |
| 6 | Whole-file apply time and peak memory, streamed against today's, per plugin; bit-identity of the result |
| 7 | Save and export time and peak memory per format |

## 8. What this leaves for multi-track

- **A clip can be a segment.** One source and a range, with nothing else
  attached to it today; the multi-track design adds what a clip needs (name,
  gain, fades, position on a track).
- **A store that serves any number of timelines**, with residency by position
  windows. Each track adds its own; at the proposed chunk length that is
  about 13 MB per stereo track.
- **A scheduler per timeline on a shared clock**, each into its own output
  node, mixed by the audio graph.
- **Region reads and streamed renders that take a segment list**, so a
  mixdown is the same streamed render summed over tracks.
- **Waveforms without audio.** Peak caches are per source, so every track
  draws while its audio is on disk.

Not provided, and for the multi-track design: the track and session model in
editor state, undo across tracks, the mixer, a session file format, recording,
latency compensation across tracks' effect chains, and the cost of N live
chains.

## 9. Decisions

Settled:

1. **Architecture C** (section 3): segments by id, sources stored in chunks.
   Owner, December 2026.

2. **Chunk length: 2^19 frames** (10.9 s at 48 kHz, 4.2 MB stereo). Step 2
   measured about 6 to 8 ms per chunk file whatever its length, so shorter
   chunks only add files. Longer ones would raise the memory a playing track
   holds (three chunks) past the 13 MB section 8 counts on.

Open:

3. **When the multi-track design starts.** Recommended: after step 4, with
   steps 5 to 7 following or running alongside.
4. **Compressed formats on browsers without WebCodecs audio:** keep today's
   size limit there (recommended), or ship a WASM decoder.
5. **Plugins with no worker kernel on files past the cap:** refuse with a
   message until each is converted (recommended), or convert all first.
