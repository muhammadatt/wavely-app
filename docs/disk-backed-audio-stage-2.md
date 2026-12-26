# Disk-backed audio — stage 2 design

> Status: DESIGN (December 2026). Nothing in this document is built. Stage 1
> (`docs/disk-backed-audio.md`) is merged. Section 9 lists the decisions the
> owner has to make before step 1; the first one chooses between two
> architectures and changes what every later step is.

---

## 1. Where stage 1 left us

Stage 1 moved to disk every piece of audio nothing is using: other files, older
undo steps, spare clipboards. What it could not move is the **active file**. Its
whole timeline is "hot" and stays in memory, because four things need all of it
there at once:

| What | Why it needs the whole buffer today |
|---|---|
| Playback (`playback.js`) | One `AudioBufferSourceNode` per segment, and the node holds the segment's whole AudioBuffer. Every segment of the pass is scheduled up front |
| Region reads (`renderRegionToBuffer`, about 50 call sites in 20 files) | Synchronous. It reads `seg.sourceBuffer.getChannelData()` directly: every apply, measurement, preview window, spectrogram tile, loupe, join smoothing |
| Import (`decodeAudioData`) | Decodes the whole file in one call, and needs about twice the decoded size while it does |
| Whole-file outputs (apply, save, export, mastering upload) | Render the whole region into one array, then process or encode it, then (for apply) hold the result as one new AudioBuffer |

So today the floor is: **one hour of stereo is about 1.3 GB in memory while you
work on it, about 2.6 GB while it opens, and about 2.6 GB more while a
whole-file effect is applied.** A phone refuses the file. No budget setting
changes this.

## 2. Goals and non-goals

Goals:

1. Working on a file costs memory in proportion to what is being played and
   processed, not to the file's length. Target: a three-hour file open and
   playing in well under 500 MB.
2. Opening a file no longer needs twice its decoded size.
3. Applying an effect to a whole long file, saving it and exporting it no
   longer need the whole file in memory.
4. Short files behave exactly as today, with no added waits. Most sessions are
   a few minutes of audio and must not pay for this.
5. With no disk (OPFS missing, private window, full), the editor behaves as it
   does today, limits included.
6. The result is what multi-track needs: N timelines reading and playing at
   once from one store.

Non-goals:

- Multi-track itself: tracks, mixing, per-track chains, its UI. It gets its
  own design. Section 8 says what this stage leaves ready for it.
- Changing any DSP. Renders must stay bit-identical to today's.
- Server jobs. They upload a rendered file; only how that file is produced
  changes (step 6).

## 3. The choice: two ways to page audio

Both keep the buffer store, its disk format, its clean-up and its failure
handling from stage 1. They differ in what a "page" is.

### Option A — byte-range pages and a new player (what the stage 1 doc sketched)

Segments carry only a buffer id. Every reader calls an async
`store.read(id, channel, start, length)`, backed by an LRU cache of fixed-size
pages. Playback is rebuilt as a feeder that reads pages and pushes them to the
audio thread. Placeholders and whole-buffer residency are deleted.

- For: the clean end state. One read path. No AudioBuffer objects for file
  audio at all.
- Against: every one of the roughly 50 synchronous region reads becomes asynchronous,
  including edits (join smoothing reads samples at the cut). Playback is
  rewritten from scratch: its loop seams, region changes on the audio clock and
  seam guard were each hard-won, and all would be redone. Nothing gets better
  for the user until nearly all of it is finished, because one remaining
  whole-buffer reader keeps the file hot.

### Option B — chunked buffers on the stage 1 machinery (recommended)

A long file is stored as a run of ordinary buffers of about 20 seconds each,
and its timeline starts as one segment per chunk. The timeline already is a
list of segments pointing at buffers, so **nothing downstream changes shape**:
the store, eviction, placeholders, undo, clipboards, autosave and peak caches
all work per buffer today and simply see more, smaller buffers. A chunk is the
page.

What changes is small and local:

- "Hot" stops meaning "the active file" and starts meaning "the chunks near
  the playhead, the selection's edges and anything being read".
- Playback schedules a few seconds ahead and loads the chunks it is about to
  reach, instead of scheduling the whole pass at once.
- A region read first makes sure its chunks are in memory, then runs today's
  synchronous code unchanged.

- For: each step ships a real improvement by itself. The playback engine
  keeps its scheduling rules; it gains a look-ahead loop. Synchronous code
  stays synchronous over audio that is in memory. Short files are one chunk
  and take today's path exactly. Multi-track gets Web Audio's own mixing: each
  track is a timeline of chunk segments feeding its own gain and effect chain.
- Against: more segments per file (an hour is about 180). Whole-file
  operations still need their own streaming versions (steps 5 and 6), as they
  do under A. Placeholders stay for good. A chunk is loaded whole, so reading
  one sample costs a 20-second read (about 8 MB stereo, a few milliseconds on
  the disk measured in stage 1).

**Recommendation: B.** It reaches the same goals with far less rewritten code,
and its risk is spread over small steps that can each be tested and shipped.
A's one real advantage, a single read path, matters less than not rebuilding
playback. If B's chunk granularity ever proves too coarse, `store.read`
(already built and tested) remains available for byte-range reads inside a
chunk.

The rest of this document designs B.

## 4. Design

### 4.1 Chunks

- **Size:** a fixed number of frames, about 20 s (proposed: 2^20 frames, 21.8 s
  at 48 kHz, 8 MB stereo). Reasoned, to be measured: smaller chunks mean finer
  memory control and faster seeks but more segments and more files.
- **Threshold:** a buffer shorter than two chunks is not split. Files under
  about 40 s are untouched by all of this.
- **Identity:** chunk ids derive from the parent (`<bufferId>#<n>`), so
  autosave, server-job records and `timelineKey` stay deterministic. A
  `chunkSet` record in the store lists a parent's chunks, for the cases that
  want the original back as one thing (re-decode after a lost disk copy,
  autosave's `.bin`).
- **Where chunking happens:** in exactly two places, both already choke
  points: a buffer entering the pool (`poolSet`: import, restore, server
  results) and an apply's output (`replaceRegionWithBuffer`). Both gain a
  streaming form in steps 4 and 5 that writes chunks straight to disk without
  ever holding the whole buffer.
- **Segments:** adjacent chunk segments are sample-contiguous by construction.
  Edits split and reorder them as they do any segment. A cut leaves whole
  chunks untouched and referenced by both the timeline and the undo step, as
  whole buffers are today.
- **Joins between chunks:** playback already plays adjacent segments
  sample-exactly (`SEAM_GUARD_SAMPLES`), and `renderRegionToBuffer` already
  concatenates them exactly. Chunk boundaries are never smoothed: they are not
  edits. Step 1 adds a test that a chunked file renders and plays bit-identical
  to the same file unchunked.

### 4.2 What is hot

`hotBufferIds` changes from whole-timeline to windows. For the active file:

| Window | Span | Why |
|---|---|---|
| Playhead | 1 chunk behind, 2 ahead (more while playing) | Play starts at once; scrubbing and ±5 s do not wait |
| Selection edges | The chunk at each edge and its neighbour | Cut, paste, silence and join smoothing stay synchronous |
| Loop | The whole loop when it is under about 2 min; else its start and end | A loop wrap must never wait |
| Pinned | Whatever a running read, render or encode holds | Correctness |

Everything else in the active file is cold and follows stage 1's rules
(write-behind, then eviction, least recently used first). The newest undo step
and the current clipboard are hot only up to a byte cap (proposed 256 MB);
past that they load on demand like older ones.

The resident budget keeps its meaning. Stage 2 adds a **floor**: the windows
above are never evicted, whatever the budget.

### 4.3 Playback

`scheduleSegments` today schedules every segment from `from` to `to` in one
go. It becomes a rolling scheduler:

- Schedule nodes only up to a horizon (proposed 10 s ahead of the audio clock).
  A timer (and each chunk's `loaded` event) tops it up.
- Ahead of the horizon, `ensureResident` the next chunks and pin what is
  scheduled. Unpin a chunk when its node has finished.
- Loop and region changes keep their existing rules; they act on the scheduled
  horizon instead of the whole pass.
- **Seek to cold audio:** Play waits for the first chunk (milliseconds on the
  measured disk). The transport shows it is loading if that passes about
  150 ms.
- **Underrun** (the next chunk is not loaded when its start time arrives):
  the transport pauses, shows loading, and resumes on the clock when the chunk
  lands. It never plays a gap as if it were silence. Stage 1's measurement of
  3 ms to read one second from disk says this should be rare; step 2 measures
  it on a throttled disk.
- The effect chain, meters and scopes are downstream of the source nodes and
  do not change.

### 4.4 Region reads

One helper, in front of today's functions:

```js
// Loads and pins the chunks [start, end) touches, runs fn, releases.
await withRegionAudio(segments, start, end, (segs) => renderRegionToBuffer(segs, ...))
```

- `renderRegionToBuffer` and everything under it stay synchronous and
  unchanged. Callers that already run inside an async flow (every apply,
  every worker measurement, tiles, the loupe's frame) wrap their read.
- A guard test lists the call sites not yet wrapped, and the list only
  shrinks, as `panelLogicGuard.test.js` does for panels. Until a call site is
  wrapped, a read that meets a cold chunk throws `EvictedBufferError` as it
  does today, so nothing fails silently.
- **Edits** (cut, paste, silence, insert) read a few milliseconds at the
  selection's edges, which section 4.2 keeps hot, so they stay synchronous. If
  an edge chunk is cold anyway (a selection made by typing times, then an
  immediate cut), the edit returns a promise and lands when it has loaded: the
  contract `undo()` already has.
- **Display** draws from peak caches, which are per buffer and never evicted.
  Sample-level drawing when zoomed far in, the loupe and spectrogram tiles
  read through the helper and already tolerate a tile arriving late.

### 4.5 Whole-region work

A region read is fine while the region fits in memory. Past a cap (proposed: a
quarter of the device budget), the work must stream instead of holding the
region. Three families:

- **Measurements over a whole file** (Statistics, Loudness Normalize, the
  whole-file gated RMS alignment, noise-profile learning): accumulate over
  windows read in turn. Most are sums and histograms already; each gets a
  windowed form and a test that it matches the one-shot result exactly.
- **Applies:** the renderer runs chunk by chunk and writes output chunks
  straight to the store. `chunkedApply.js` already does this in parallel for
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
`checkImport` arithmetic), decode another way and write chunks to disk as they
come, building peak caches on the way:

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

Files that fit keep using `decodeAudioData`, then are chunked on the way into
the pool. So the common case does not change path.

### 4.7 Failure handling

Stage 1's rules carry over per chunk: nothing leaves memory before its disk
copy is verified; a full or failed disk stops writes for the visit and the
editor stays in memory. Stage 2 adds:

- **No disk:** files are not chunked past what fits in memory, and today's
  import limits apply. Long-file support needs a disk; the refusal message
  says so.
- **Disk fills mid-import or mid-apply:** the operation stops, its partial
  chunks are deleted, the file (or the timeline) is as it was, and a toast
  says storage is full.
- **A chunk's disk copy is lost:** as stage 1, it is re-decoded from the
  opened file when we hold it (now: only that chunk's span), else the steps
  that need it are dropped with a toast.

## 5. Build order

Each step ships by itself and leaves the editor working. Steps 1 to 3 remove
the floor for playing and editing; 4 to 6 remove it for opening, applying and
saving.

1. **Chunked buffers.** Chunking in `poolSet` and `replaceRegionWithBuffer`,
   `chunkSet` records, autosave and server-job records on chunk ids. The whole
   active file is still hot, so behaviour is unchanged; the test is that
   renders, playback, undo, autosave restore and `timelineKey` are
   bit-identical with chunking on and off. *User-visible gain: none yet.
   Background files and undo now evict in 20 s pieces rather than whole
   files, so memory tracks the budget more closely.*
2. **Rolling playback.** The look-ahead scheduler, pinning, cold seek and
   underrun handling, still with the whole file hot (so it can never
   underrun). Then a dev switch that makes only the windows of 4.2 hot, to
   exercise it. `npm run smoke` gains a pass that plays through cold chunks.
3. **Windowed hot set and `withRegionAudio`.** The guard test and the wrap of
   every region reader; edits' promise path. When the guard list is empty the
   dev switch becomes the default. *Gain: a long file that is already open
   costs a few chunks of memory while you play and edit it.*
4. **Streaming import** for WAV, AIFF and FLAC, then MP3 / M4A through
   WebCodecs. `checkImport` stops refusing what a disk can hold. *Gain: a
   phone opens an hour-long file.*
5. **Streaming applies and measurements.** Chunk renderers write to the
   store; sequential worker renders for the stateful plugins; windowed
   whole-file measurements. *Gain: whole-file effects on long files.*
6. **Streaming save, export, share and server upload.** *Gain: the last
   whole-file allocation is gone.*

## 6. Costs and risks

- **Segment count.** An hour is about 180 segments before any edit.
  `outputStart` is recalculated from scratch after every edit (a project
  rule), and several paths scan the segment list per frame. Step 1 measures
  edit and draw time on a three-hour file (about 500 segments) and adds an
  index if needed.
- **Playback regressions.** The scheduler is the most delicate code in the
  editor. Step 2 changes it while the whole file is still in memory, so any
  regression is a scheduling bug and not a loading one, and ships it before
  anything depends on it.
- **Many small files in OPFS.** Three hours of stereo is about 500 chunk files.
  Clean-up, quota accounting and the dead-session sweep were written for tens.
  Step 1 measures them at that count.
- **Decode parity.** A file opened by the streaming path must sound the same
  as one opened by `decodeAudioData`. MP3 decoder delay and resampler
  differences are the known traps (the Save dialog hit the first).
- **Browser reach.** OPFS sync access and WebCodecs audio are both recent in
  Safari and Firefox. Every step keeps a fallback to today's behaviour, and
  says which limits remain there.
- **Not measurable in this sandbox:** whether browsers return an evicted
  chunk's memory promptly, and real phone disks. Stage 1's manual protocol
  has the same gap; it should be run before step 3 becomes the default.

## 7. What gets measured, and when

| Step | Measurement |
|---|---|
| 1 | Edit, undo and draw time at 180 and 500 segments; OPFS with 500 files |
| 2 | Chunk load time on a throttled disk; underruns per hour of playback; loop wrap across a cold boundary |
| 3 | Memory while playing a three-hour file; time to first sound after a cold seek |
| 4 | Import time and peak memory per format, against `decodeAudioData`; decoded-sample difference between the two paths |
| 5 | Whole-file apply time and peak memory, streamed against today's, per plugin; bit-identity of the result |
| 6 | Save and export time and peak memory per format |

## 8. What this leaves for multi-track

- A store that serves any number of timelines, with residency decided by
  position windows. A second track adds its own windows.
- A scheduler that plays a timeline from chunks on a look-ahead. N tracks are
  N schedulers on one clock, each into its own gain and effect chain, mixed by
  the audio graph.
- Region reads and streamed renders that take a segment list, so a mixdown is
  the same streamed render over a sum of tracks.

Not provided, and for the multi-track design: the track model in editor
state, per-track undo, the mixer, latency compensation across tracks' chains,
and the cost of N live effect chains.

## 9. Decisions for the owner

1. **Option A or Option B** (section 3). Recommended: B, chunked buffers.
2. **Is the first target the phone or the long desktop file?** It sets the
   order of steps 4 to 6. As written, import comes first (a phone opening an
   hour-long file). If whole-file effects on a desktop matter more, step 5
   moves ahead of step 4.
3. **Compressed formats on browsers without WebCodecs audio:** keep today's
   size limit there (recommended), or ship a WASM decoder (more download, more
   to maintain).
4. **Plugins with no worker kernel on files past the cap:** refuse with a
   message until each is converted (recommended), or block long-file support
   on converting all of them first.
5. **Chunk length** (about 20 s proposed). Confirmed after step 1's
   measurements, not by reasoning.
