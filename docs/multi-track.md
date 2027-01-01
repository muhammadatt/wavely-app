# Multi-track editing — design

> Status: DESIGN, nothing built (December 2026). Follows
> `docs/disk-backed-audio-stage-2.md`, whose section 8 lists what that work
> left ready. Section 11 lists the decisions that are the owner's.
>
> Scope (owner, December 2026): 8 to 24 tracks, for multi-speaker podcasts and
> for editing several voiceover takes. NOT a music DAW: no 100+ tracks, no
> several live effects on every track.

---

## 1. Summary

- A **session** is an ordered list of **tracks**. A track is the record the
  editor calls a document today, owned by a session (section 3).
- **One scheduler plays every track.** Not one scheduler per track: that
  drifts, measured (section 5).
- **Clips are tags on segments**, so the edits and readers that exist keep
  working (section 4).
- **Effects stay as they are:** live preview on the track in focus, and Apply
  writes the result into the track. Other tracks play their applied audio
  (section 6).
- **Mix down makes a new stereo file.** Save, export, loudness and mastering
  then work on it with no changes (section 7).
- **A small session file links to its audio**, with a choice to copy the audio
  in or save a packed copy (section 9).

## 2. Goals and non-goals

Goals:

1. 24 tracks of an hour each play together, on the same sample, in about
   300 MB, and stay together through loops, seeks and slow disks.
2. Editing one speaker never moves another speaker out of sync by accident.
3. What is heard is what the mixdown writes.
4. No work is lost: autosave covers sessions from the first build that has
   them, and undo covers every edit across tracks.
5. A single open file behaves exactly as today, to the sample.

Non-goals for the first version:

- Recording, tempo and bars, MIDI, automation lanes, sends and buses.
- Live effects on several tracks at once, or on the master.
- Overlapping clips on one track.
- Clip gain and clip fades that stay adjustable. The Volume and Fade tools
  already do this by rendering. The model leaves room for them (4.4).
- The phone layout. Sessions are desktop only.

## 3. Sessions and tracks

### 3.1 Two ways to model a track

**A. Tracks inside the document.** `doc.tracks[]`, with `state.segments`
pointing at the focused track. Natural to read, but every engine function that
walks `appState.documents` to find audio must learn about tracks: residency,
undo budget, clipboard budget, lost audio, session autosave, closing a file.

**B. A track is a document record owned by a session (chosen).** Tracks stay
in `appState.documents` with a `sessionId`; a session holds their order.

Why B:

- **What happens when a place is missed.** `releaseUnreferencedBuffers`
  deletes any audio it cannot reach from a known timeline, undo step or
  clipboard. Under A, one missed walk DELETES a track's audio. Under B, one
  missed filter shows a stray tab.
- **Much of the editor is per track already.** Plugin settings and chains are
  kept per document id, applies are pinned to one, measurements are keyed on
  one, and Noise Reduction jobs land on one.
- `state` follows the focused track with no change to the 37 files that read
  `state.segments`.

What B costs: the UI must stop treating every document as a tab. The places
are few: `FileTabs`, `FilesPanel`, `MobileFileSheet`, `MobileTopBar`, the file
shortcuts in `editorShell.js`, and the unsaved and close checks. They read one
new computed list, `openItems` (files without a session, and sessions).

### 3.2 The records

```js
session = {
  id, name,
  trackIds: [],            // order, top to bottom
  focusId,                 // the track `state` follows
  sampleRate,              // fixed when the session is made
  selection, playhead, isPlaying, isLooping, markers,   // shared by all tracks
  selectionScope: 'track' | 'all',
  revision, savedRevision,
}

track = {                  // today's document, plus:
  sessionId,               // null for an ordinary file
  clips: { [clipId]: { name, color } },
  mix: { gainDb: 0, pan: 0, mute: false, solo: false },
}
```

The `state` proxy sends each field to its owner. For a track in a session,
`selection`, `playhead`, `isPlaying`, `isLooping` and `markers` go to the
session; the rest stay on the track. For an ordinary file nothing changes.

A single file is NOT turned into a one-track session. It stays a file, and
"Add to a session" copies its segments, sharing its audio.

### 3.3 Changing focus is not changing file

`activateDocument` stops playback. Moving between tracks of one session must
not. So focus gets its own function, which:

1. swaps plugin settings as a tab switch does today;
2. moves the effect chain to the new track (section 6);
3. keeps the transport running.

⚠ **The chain must not follow by surprise.** Today a file with nothing saved
inherits the last-used chain, switched on. In a session that would put one
speaker's compressor on the next speaker just by clicking a track. A track
with no chain of its own inherits the settings, but starts BYPASSED.

## 4. Clips and edits

### 4.1 A clip is a run of tagged segments

Each audio segment gains `clipId`. A clip is a run of neighbouring segments
with the same `clipId`; its start and length come from the segments. A gap is
a silence segment with no `clipId`. The track's `clips` map holds what belongs
to the clip as a whole.

The other option was clips as objects holding their own segments, flattened
for the readers. It is tidier on paper. But segments are what 12 writes in
`useEditorState.js` change, and every one of those edits (cut, silence, apply,
smoothed joins) would have to be rewritten against clips. Tags leave them
alone.

⚠ A clip is NOT one segment, as stage 2's section 8 suggests. A smoothed cut
bakes a 5 ms crossfade into a segment of its own, and an apply on part of a
clip splits it in three.

Rules:

- **`clipId` must survive every edit.** Splitting a segment today rebuilds it
  from a fixed list of fields and drops anything else (checked), and so does
  autosave. `splitSegmentsAtTime`, `smoothJoins`, `replaceRegionWithBuffer` and
  `sessionSnapshot.js` need the field. `clips.js` and `monoClip.js` copy the
  whole segment and keep it already.
- **`normalizeClips` runs after every edit.** One id on two separate runs
  means the clip was cut in two: the second run gets a new id and a copy of
  the properties. Neighbouring silences merge.
- **Split** gives the right-hand part a new id even though the two still touch.
- **An apply over several clips keeps them.** The new source is laid back
  under each clip's own span and the gaps stay gaps. An effect's tail into a
  gap is dropped.

### 4.2 Placing and moving

- A track's segments stay packed end to end, as `recalcOutputStarts` requires.
  Position is made of gaps, so every reader keeps working.
- Moving a clip lifts its run, leaves a gap, and puts it down in a gap
  elsewhere, on this track or another.
- Clip positions land on the sample grid (`onGrid`), or two tracks cannot line
  up.
- Clips on one track cannot overlap. A dragged clip stops at its neighbour.
- A paste or a drop past the end of a track first fills the space with a gap.

### 4.3 ⚠ Cut must not break sync

In a single file, Cut closes the gap. On one track of a session, that moves
everything that speaker says afterwards out of step with everyone else.

| Selection covers | Cut and Delete | Paste and Insert Silence |
|---|---|---|
| This track (default) | leave a gap | fill a gap; refused when there is no room |
| All tracks | close the gap on every track | open space on every track |

"All tracks" is the podcast edit: take ten seconds out of the conversation.
It is one undo step, made of today's operation run on each track. If any
track's edge audio is still loading, the whole edit waits and lands together,
or not at all.

Everything else that changes a track's length follows the same rule. Remove
Silences on one track leaves gaps. Mix Paste may lengthen the last clip but
never moves one. Trim works on the session only with "All tracks".

### 4.4 Room for clip gain and fades

When they come, they belong in the mix (section 6), not in the segment
readers. The measurement cache identifies audio by source and position and
would not see a gain change (checked), so a gain inside the readers would
return stale levels to every compressor. In the mix they come after the
effects. Someone who wants to level a clip BEFORE a compressor uses Volume,
as now.

### 4.5 Undo

One undo stack per session, in the order the user worked. An entry holds the
state before the edit of only the tracks it changed (segments, clips,
revision), the track order if that changed, and the selection and focus. An
undo brings its track into focus, so the change is seen.

- Tracks have no stack of their own. `historyFor` resolves a track to its
  session, so the existing byte budget applies once per session.
- Deleting a track is an undoable step: the record moves into the entry. It
  must not go through `closeDocument`, which frees audio.
- An apply's pin checks the TRACK's revision, so an edit elsewhere does not
  refuse it.
- Gain, pan, mute and solo are not undo steps. They mark the session unsaved,
  and a double-click resets a knob.

## 5. Playback

### 5.1 ⚠ Not one scheduler per track

`playbackScheduler.js` says multi-track runs one instance per track on the
same clock. Tested in Chromium on a real `AudioContext`, with each track's
samples encoding their own position:

| Test | Furthest two tracks were apart |
|---|---|
| 24 tracks, uncut | 8 to 11 ms |
| 24 one-hour tracks, 1,200 pieces each | 51 ms |
| 8 tracks, one of them held up by a late chunk | 625 ms, never recovered |
| 24 tracks given one start time | 0 |

Each instance reads the clock for itself in `start`, and stalls alone. Stage
2's check of 24 timelines tested memory and dropouts, not alignment.

### 5.2 One scheduler, several lanes

`start` takes a list of lanes, `{ segments, output }`. A pass is the pieces of
every lane, merged in time order, each piece naming its lane. One clock, one
end, one loop, one stall: tracks cannot drift, because there is nothing to
keep in step. The editor's single file is one lane.

What changes inside, since two pieces can now sound at once:

- **Stall.** Pieces already sounding on other lanes are stopped at the frame
  the stall holds at; the resumed pass plans every lane from there. Today they
  would play on and then be heard twice.
- **Region changes.** The re-plan starts from where the next unscheduled piece
  begins. That becomes one position per lane, or a long piece already sounding
  is scheduled again.
- **Start.** Plan first, then read the clock, then start 50 ms ahead (the lead
  is reasoned). Planning 24 heavily edited tracks and booking their first
  pieces took 40 to 57 ms.

The last point also fixes a small fault in today's editor. With 5,000 pieces,
the first piece of a file started 11 ms late and overlapped the next one in
three runs out of three; with 300 pieces it did not.

The pass ends at the longest track. Mute and solo are gains and never change
the plan, so unmuting is instant.

### 5.3 Memory

`hotWindows` covers the active file only. For a session it covers every
track's playhead window, plus the selection's edges on the focused track, or
on all tracks when the selection covers them. Stage 2 measured 288 MB for 24
timelines.

## 6. Mixer and effects

```
lane ─ delay, or the effect chain if in focus ─ to stereo ─ mute/solo ─ gain ─ pan ─┐
lane ─ ...                                                                          ├─ master ─ out
```

- **The focused track runs through the one `EffectChain`**, whose output
  becomes a setting instead of always `destination`. Plugin windows, the
  Effect Chain, meters and presets need no change.
- **Every other track is delayed by the chain's latency.** NATURAL De-Esser is
  200 ms and would otherwise be plainly out of step. A `DelayNode` set to a
  whole number of samples was exact at four lengths from 50 to 13,331 samples
  (checked in Chromium). When the latency changes during playback, the mix is
  muted for that long, as `muteStaleTail` does at Play.
- ⚠ **Make a mono track stereo before the panner.** `StereoPanner` plays a
  centred mono input 3 dB down (measured 0.70711), so a voice would drop 3 dB
  on joining a session. Made stereo first, centre is exactly 1.
- **Meters:** one per track after its gain, one on the master.

**Why not live effects on every track.** From the timings recorded in
`CLAUDE.md`, DeReverb costs about 0.24 ms per channel per audio block. Eight
stereo tracks of it are 3.8 ms of work in a 2.7 to 2.9 ms block. One focused
track is what the audio thread can promise on an ordinary laptop, and applying
is how the editor already works.

**Effects set up but not applied.** Another track's chain is not heard, and
Mix down will not include it. The track header says so, and Mix down asks
first, offering to apply them.

**Locks.** An apply holds its track in focus until it ends, as it holds its
file today, because applies read live plugin settings while they run. Play,
seek and the mixer keep working. Letting the user edit another track meanwhile
means changing the 20 or so plugin applies to take their settings at the start.
That is worth doing, but it does not block this work.

## 7. Mix down

`renderMix` reads each audible track a window at a time (`readRegionFrames`),
applies gain and pan, adds them, and writes a rendered source to disk as
streamed applies do. The result opens as a new, unsaved stereo file named
after the session.

From there everything exists: Save in any format, loudness normalize,
Statistics, the Effect Chain, sharing. Nothing downstream learns about tracks.

- **The arithmetic is the mixer's.** Both use the same gain and pan formulas.
  24 tracks summed by the browser matched a plain 32-bit loop bit for bit in
  Chromium. A test holds the two together.
- Tracks add up, so the peak can pass 0 dB. The file is 32-bit float, so
  nothing is lost; a toast gives the peak and offers Loudness Normalize.
- "Export tracks" (one file per track, all starting at 0) reuses the zip
  export.
- It writes a temporary copy the size of the mix, about 1.4 GB an hour in
  stereo. A direct save that skips it can come later.

## 8. Adding audio

- Dropping several files asks once: open as files, or as one session. Each
  becomes a track starting at 0.
- "Add tracks" and a drop on the track area add to the open session.
- Long files use the streaming import (`importStreamedSource` already returns
  a source with no document). Files import one at a time, and one that fails
  does not stop the rest.
- Every source is converted to the session's rate when it is added. The region
  readers index by the rate they are given and do not convert.
- Mono stays mono until the mixer, which halves memory and disk.

## 9. Saving a session

### 9.1 Autosave

Tracks are documents, so autosave stores their audio already. It needs:

- a `sessions` list in the manifest, and `clipId`, `clips` and `mix` per track;
- `MANIFEST_VERSION` unchanged. A bump would discard recovery copies users
  have now. An older build ignores the new keys and restores the tracks as
  separate files;
- ⚠ a session kept WHOLE. Today a document whose audio is not stored yet is
  left out of the manifest, which would restore a session with a speaker
  missing. While any track is incomplete, the previous manifest stands;
- a session always counts as worth keeping until its session file is saved.

### 9.2 Session file

The owner's correction (January 2027): the first draft put all audio inside
one file. Multi-track editors keep the two apart (Cool Edit Pro, Audition,
Reaper), and several let the user choose. So does this.

**By default the session file LINKS to its audio:**

```
Episode 12/
  Episode 12.crisp          small JSON: tracks, clips, mix, markers, plugin
                            settings, and the list of audio files
  anna.wav, ben.wav         the user's recordings, never copied or changed
  Episode 12 Audio/         audio the editor made: applied effects, joins
    <id>.wav                32-bit float, written once
```

- **Why this is better than one file, apart from being familiar.** Audio in
  the editor never changes once made, so a Save writes the small session file
  and only the audio made since the last Save. One file with everything would
  be written again in full, gigabytes, on every Save.
- **The editor's own audio must still be written somewhere.** An applied
  compressor exists nowhere else. That is the audio folder; recordings are not
  copied into it.
- Files in the audio folder that a saved session no longer uses are left
  alone, since another copy of the session may use them. "Clean up unused
  audio" is a separate, confirmed action.

**Folder access.** A page is given no file paths, and being given one file
does not give it the files beside it. It can be given a FOLDER
(`showDirectoryPicker`, Chrome and Edge on a computer), as the working folder
is today. So the first Save asks for the session's folder, and opening a
session from another computer asks for it once. This browser remembers the
folder (IndexedDB) and asks again only for permission.

**Finding recordings.** The session file stores each one's path relative to
the folder, its size, its date and its length.

1. Inside the session folder: found by path.
2. Elsewhere on this computer: found through the file handle this browser
   kept. The handle does not travel, so Save says which recordings are outside
   the folder and offers to copy them in.
3. Not found: the session still opens. Those clips show as missing and play
   silence, and "Locate files" takes a folder and matches by name and size.
   Saving keeps the missing links; Mix down refuses until they are found or
   the clips removed.

⚠ **A recording can change outside the session.** The editor's own Save can
replace an original. A file whose size or date differs is not used silently:
the clip positions were made against the old audio. It is shown as changed,
with "Use it anyway" and "Locate".

**The choice, in the Save dialog:**

| | What it writes | For |
|---|---|---|
| **Link to audio** (default) | the session file and newly made audio | everyday work |
| **Copy audio into the session folder** | the same, plus every recording | keeping a project together |
| **Save a packed copy** | one ZIP of the whole folder | sending, archiving, Firefox and Safari |

- A packed copy unzips to a working session folder, so there is one format,
  not two. The editor also opens the ZIP directly.
- **Firefox and Safari cannot write to a folder**, so there the packed copy is
  the only Save (see below).
- Past 4 GB the ZIP needs zip64, which `zip.js` lacks. An hour of mono float is
  0.7 GB, so six treated tracks pass it. It is written a window at a time.
- Opening reads recordings through the streaming import and made audio
  straight into chunks. If the audio device runs at another rate, sources are
  converted, as a restored session is today.
- The session file carries a version. A newer one is refused with a message,
  never half read.
- ⚠ A session file is untrusted, like a share link. Sizes, ids and settings
  are checked against the same whitelists, and a path may not leave the folder.
- The session file is written last, after its audio, so a Save cut short
  leaves the previous one working.

**Firefox and Safari.** A page there can READ a folder the user picks
(`<input webkitdirectory>`), but cannot write to one or update a file.

- **Opening a linked session works.** "Open session folder" takes the folder,
  finds the `.crisp` file in it (asking which, when there are several) and
  matches recordings by relative path, then by name and size. The same checks
  for missing and changed recordings apply. Opening a `.crisp` file alone asks
  for its folder.
- **Nothing about the folder is remembered.** The browser gives files, not
  handles, so it is picked again on each visit, and a recording outside it has
  to be located each time. The browser may word its prompt as an upload; the
  dialog says the files stay on the computer.
- **Saving downloads a packed copy**, in full, every time. After opening a
  linked session, the first Save says that the folder itself is not updated.
- **Autosave is not a saved project**, and the editor says so: browser storage
  can be cleared, Safari may clear a site not visited for about a week, and a
  private window may keep nothing. It suggests Chrome or Edge for long
  sessions.
- Files read this way are the user's own on disk, so long ones go through the
  streaming import unchanged.

None of this has been tried in either browser. Step 5a checks folder reading
first, with multi-gigabyte files, before the dialog is built on it.

## 10. Build order

Each step keeps the editor working and the suite green. Nothing shows in
production until step 6; sessions sit behind `release: 'dev'` until then.

| Step | What | Done when |
|---|---|---|
| 1 | **Lanes in the scheduler** (5.2) | Existing playback tests pass. New ones cover a stall, a loop wrap and a region change on 1, 2 and 24 lanes. `playback:check` measures 0 frames between 24 tracks on a real context, including after an underrun |
| 2 | **Sessions, tracks, clips, undo, autosave** (3, 4, 9.1) | Random edit sequences on 8 tracks undo back to the start exactly, and lose no audio with everything evictable. Under "this track" no edit moves another clip. Autosave restores a session whole |
| 3 | **Mixer and Mix down** (6, 7) | An offline render of the mixer equals the mixdown. One centred track at 0 dB equals its file |
| 4 | **Focus and effects** (3.3, 6) | With a 200 ms effect previewed, tracks stay aligned to the sample. Changing focus does not stop playback |
| 5a | **Session file, linked** (9.2) | Round trip in the same browser and rate is exact. A second Save rewrites no audio. Moved, missing and changed recordings are reported, never silently replaced. Damaged files are refused. A linked session opens from its folder in Firefox and Safari |
| 5b | **Packed copy** (9.2) | Unzips to a session that opens. Past 4 GB works. Opens in Firefox and Safari |
| 6 | **Track UI** | Its own design. 24 lanes scroll and zoom smoothly on an ordinary laptop |

Steps 1 and 2 do not depend on each other. Step 1 is small and worth shipping
alone, for the late-start fix. Step 2 is the largest.

Autosave is part of step 2, not a later one: a build that can make a session
must be able to recover it.

**What the UI step starts from.** `renderWaveform` already takes a segment
list. `WaveformArea.vue` (1,610 lines) holds zoom, scroll, pointer handling and
drawing for one timeline; zoom and scroll have to move out so lanes can share
them, and only visible lanes should draw.

**Before step 1 ships:** listen to playback in Chrome, Firefox and Safari. The
stage 2 notes say nobody had, and that the phone test was never run. Every
measurement here is Chromium only.

## 11. Decisions for the owner

Agreed by the owner (January 2027): 1, 2 and 4. Open: 3, 5 and 6.

1. **Cut on one track leaves a gap** (4.3). AGREED. The alternative,
   closing it as in a single file, breaks sync silently.
2. **A clip dragged into another stops at its edge** (4.2). AGREED for the
   first version. The alternative is to cover what is underneath, as some
   editors do.
3. **Live preview on the focused track only** (6). Recommended; it is what
   keeps this the size it is.
4. **Comparing takes:** one take per track with solo is enough to start.
   AGREED. Grouped takes with "use this phrase from take 3" could follow.
5. **The session file links to its audio** (9.2), with copying the audio in and
   a packed copy as choices. Recommended, revised after the owner's objection
   to one file holding everything.
6. **Plan:** which parts are Free and which are Pro is open. It changes nothing
   above; the gate would be an entry in `src/auth/plans.js`.

## 12. Risks

- **Undo across tracks (step 2)** has the most ways to lose work. That is why
  its test is random edit sequences rather than a list of cases.
- **The clip tag** is lost by any code that builds a segment by hand. A guard
  test should fail on a segment built from scratch outside `operations.js`.
  Three exist today: `joins.js`, `sessionSnapshot.js`, and a temporary one in
  `regionApply.js`.
- **Disk use.** Applying to a mono hour writes 0.7 GB, and undo keeps the
  audio it replaced. Eight tracks treated twice is about 11 GB, past the 8 GB
  undo allowance, so older steps will go sooner than in a single file.
- **Clock drift between recorders.** Speakers recorded on separate devices
  slowly part over an hour. This design does not correct that, and podcast
  users will meet it.
- **24 waveforms drawing at once** has not been measured.
