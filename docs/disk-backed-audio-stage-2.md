# Disk-backed audio — stage 2 design

> Status: step 1 of section 5 is BUILT (December 2026); steps 2 to 7 are
> design. Stage 1 (`docs/disk-backed-audio.md`) is merged.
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
are deleted in step 4. What can still wait is the thing that reads samples:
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
  sample-exactly, with the existing `SEAM_GUARD_SAMPLES` rule.
- Schedule pieces only up to a horizon (proposed 10 s ahead of the audio
  clock). A timer and each chunk's arrival top it up. Chunks ahead of the
  horizon are loaded; scheduled ones are pinned until their node ends.
- Loop and region changes keep their rules and act on the scheduled horizon.
- **Play from cold audio** waits for the first chunk (milliseconds on the disk
  measured in stage 1). The transport shows loading past about 150 ms.
- **Underrun** (a chunk not loaded when its start time arrives): the transport
  pauses, shows loading and resumes when it lands. It never plays a gap as
  silence.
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
2. **Chunked sources.** Source records, sources cut into chunks on entry,
   `copySamples` across chunk boundaries, playback scheduling one node per
   piece (still the whole pass at once). Autosave and the spill directory
   move to chunk files. Test: renders, playback, undo, autosave restore and
   `timelineKey` are bit-identical to step 1.
3. **Rolling playback.** The look-ahead scheduler, pinning, cold start and
   underrun handling, taking a timeline, a clock and an output. The whole file
   is still hot, so any regression is a scheduling bug and not a loading one.
4. **Windowed residency.** The windows of 4.3, `withRegionAudio` and its guard
   test, the promise path for edits; the stage 1 loading states for file
   switch, undo and clipboards are removed. *A long open file now costs a few
   chunks while you play and edit it. The multi-track design can start here.*
5. **Streaming import** for WAV, AIFF and FLAC, then MP3 / M4A through
   WebCodecs.
6. **Streaming applies and measurements.**
7. **Streaming save, export, share and server upload.** A mixdown is this
   step's render over several timelines.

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
  editor. Step 3 changes it while everything is still in memory.
- **Many small files in OPFS.** Three hours of stereo is about 1,000 chunk
  files. Clean-up, quota accounting and the dead-session sweep were written
  for tens. Step 2 measures them at that count.
- **Decode parity.** A file opened by the streaming path must sound the same
  as one opened by `decodeAudioData`. MP3 decoder delay and resampler
  differences are the known traps.
- **Browser reach.** OPFS sync access and WebCodecs audio are both recent in
  Safari and Firefox. Each step keeps a fallback to today's behaviour.
- **Not measurable in this sandbox:** whether browsers return an evicted
  chunk's memory promptly, and real phone disks. Stage 1's manual protocol
  has the same gap and should be run before step 4 lands.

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

Open:

2. **Chunk length.** Proposed 2^19 frames (about 11 s). Shorter means less
   memory per track and more files; settled by step 2's measurements.
3. **When the multi-track design starts.** Recommended: after step 4, with
   steps 5 to 7 following or running alongside.
4. **Compressed formats on browsers without WebCodecs audio:** keep today's
   size limit there (recommended), or ship a WASM decoder.
5. **Plugins with no worker kernel on files past the cap:** refuse with a
   message until each is converted (recommended), or convert all first.
