# Multi-track editing — design

> Status: DESIGN, nothing built (December 2026). Follows
> `docs/disk-backed-audio-stage-2.md`, whose section 8 lists what that work
> left ready. Section 11 lists the decisions that are the owner's.
>
> Scope (owner, December 2026): 8 to 24 tracks, for multi-speaker podcasts and
> for editing several voiceover takes. NOT a music DAW: no 100+ tracks. Every
> track may have its own effects; they do not all run live (6.2).

---

## 1. Summary

- A **session** is an ordered list of **tracks**. A track is the record the
  editor calls a document today, owned by a session (section 3).
- **One scheduler plays every track.** Not one scheduler per track: that
  drifts, measured (section 5).
- **Clips are tags on segments**, so the edits and readers that exist keep
  working (section 4).
- **Every track has its own adjustable effects.** They run live on the track
  being worked on; the others play a copy rendered in the background. Apply is
  there for baking effects in, and is not required (section 6).
- **Mix down makes a new stereo file.** Save, export, loudness and mastering
  then work on it with no changes (section 7).
- **A small session file links to its audio.** Work in progress is a draft in
  the browser, Save writes to the session's folder where the browser allows
  it, and Export session downloads the whole session as one ZIP (section 9).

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
- Effects running LIVE on several tracks at once, or any on the master.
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
  effects: {               // the track's chain (6.2)
    slots, bypassed,       // as a file keeps its chain today
    measured,              // the levels and profiles it was solved with
  },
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
with no chain of its own starts with an EMPTY one. "Copy effects to…" puts one
track's chain on others, on purpose.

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
- Gain, pan, mute and solo are not undo steps, and neither are effect
  settings, as today. They mark the session unsaved, and a double-click resets
  a knob.
- A rendered copy (6.2) is never in an undo entry. An undo brings back the
  track's own audio, and whatever no longer matches is rendered again.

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
- **Changing one lane during playback**, for a render that has just landed
  (6.2), uses the same per-lane position: pieces already booked stay, and the
  lane's new list takes over from the first piece after them.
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
on all tracks when the selection covers them. A track playing a rendered copy
(6.2) keeps the copy's window in memory in place of its own. Stage 2 measured 288 MB for 24
timelines.

## 6. Mixer and effects

### 6.1 The mixer

```
lane ─ delay, or the effect chain if live ─ to stereo ─ mute/solo ─ gain ─ pan ─┐
lane ─ ...                                                                      ├─ master ─ out
```

- **The live track runs through the one `EffectChain`**, whose output becomes
  a setting instead of always `destination`. Plugin windows, the Effect Chain,
  meters and presets need no change.
- **Every other track is delayed by the chain's latency.** NATURAL De-Esser is
  200 ms and would otherwise be plainly out of step. A `DelayNode` set to a
  whole number of samples was exact at four lengths from 50 to 13,331 samples
  (checked in Chromium). When the latency changes during playback, the mix is
  muted for that long, as `muteStaleTail` does at Play.
- ⚠ **Make a mono track stereo before the panner.** `StereoPanner` plays a
  centred mono input 3 dB down (measured 0.70711), so a voice would drop 3 dB
  on joining a session. Made stereo first, centre is exactly 1.
- **Meters:** one per track after its gain, one on the master.

### 6.2 Effects on every track, rendered in the background

Added at the owner's request (January 2027). The first draft of this design
previewed effects on the focused track and played every other track dry until
its effects were applied.

**Why not run them all live.** A page's live effects share ONE audio thread,
where a desktop DAW spreads tracks over every core and some work ahead. From
the timings in `CLAUDE.md`, DeReverb costs about 0.24 ms per channel per audio
block, so eight stereo tracks of it are 3.8 ms of work in a 2.7 to 2.9 ms
block. Lighter effects fit on more tracks, but a limit that depends on which
effects and which laptop is not one we can promise. Workers do use every core,
and recorded tracks can be rendered before they are needed.

**What the user sees.** Each track keeps its chain and it is always heard. The
open effect responds at once. Nothing has to be applied. A track being
rendered shows a thin progress line in its header.

**Which track is live.** The focused track, and only while its chain or one of
its plugin windows is open. Clicking a track does not change how it sounds.
Close the windows, or move to another track, and it goes back to its rendered
copy once that is ready.

**The rendered copy.** The track's own segments stay the truth, and every edit
works on them. The copy is a second segment list over rendered sources, which
only the scheduler and Mix down read. Each piece records the audio it was made
from (source, offset and length, including the run-in before it) and the chain
it went through. A piece is valid wherever that same audio plays, so moving a
clip moves its piece with it.

| What changed | What is rendered again |
|---|---|
| Gain, pan, mute, solo | nothing: they come after the effects |
| An effect's setting, or a slot added, removed or reordered | the track, from the playhead outwards |
| A cut, paste, silence or moved clip | about 4 s after each join, longer chains a little more, plus 6 s of run-in per effect before it |
| The chain bypassed and turned on again | nothing |

**Why a few seconds is enough** (measured January 2027, Node). 3.48 s was cut
from a voice-like signal and the render after the cut compared with the
original's. This is the largest difference, in dBFS, in the 2 s that begin at
each time:

| Effect | 0.5 s after | 2 s | 4 s | 6 s |
|---|---|---|---|---|
| LA Vintage 2A | −138 | exact | exact | exact |
| LA Classic 76 | −157 | exact | exact | exact |
| De-Esser, CLASSIC | −56 | −120 | −151 | exact |
| De-Esser, NATURAL | −181 | exact | exact | exact |
| Reso Tame | −50 | −132 | −163 | exact |
| PHATaSS, CLEAN | −120 | −157 | −151 | −151 |
| VoxPressor | −62 | −131 | −163 | exact |
| De-Esser, LA Vintage 2A, EQ | −63 | −125 | −153 | −181 |
| LA Classic 76, LA Vintage 2A, Reso Tame | −48 | −115 | −163 | exact |

Each row is the worst of two or three synthetic signals. Hum Remover, Hi-Freq
Limiter, Plosive Tamer, Air Boost, Cambridge Inflator, EQ and the Soft Clipper
at a fixed ceiling were run on one signal: −163 dBFS or exact from 2 s. So the
old copy can be joined back on 4 s after the edit, 6 s with a margin. ⚠ Real
recordings have not been measured.

⚠ **Only when the cut is a whole number of 512 samples.** With the same cut 77
samples longer, several effects never came back to the old samples (Reso Tame
−34 dBFS at worst, VoxPressor and the De-Esser −45 to −72), because they work
in blocks and the blocks now fall elsewhere. So a patch is rendered on the
block grid of the audio AFTER the edit, and starts at the join, where the
sound changes anyway, with a few milliseconds of crossfade to the old copy on
its left.

**Measured values are kept with the track.** Most effects first measure the
whole file: its level, its peak, its noise. Measured again after every cut,
they would move slightly, and the whole track would have to be rendered for a
change nobody hears. So they are measured when the chain changes and then
held, in `effects.measured`. They are measured again when the track gains audio
they never covered (a paste, an import, an apply). Removing or moving audio
does not: a ceiling measured on more audio still holds on less of it.
SoftRoom's learned noise profile works this way already.

**What plays until a render is ready:**

1. The previous copy, when only settings changed. It is in time, and only its
   sound is out of date.
2. The track without effects, where there is no copy, such as the seconds
   after a fresh cut. The header says so.

It should be rare. Rendering starts once the controls have rested for a second,
while the track is still live, and works outwards from the playhead. New pieces
join beyond what the scheduler has booked (10 s), so a finished render is heard
up to 10 s late during playback and at once after Play or a seek.

**How long it takes.** Ten minutes of stereo applies in 14 to 17 s per effect
in Chromium on the 4-core test machine (`npm run apply:check`). So an hour
through three effects is roughly five minutes of background work the first
time, less for mono, and a patch after an edit is a second or two (both
estimated from that figure, not measured).

**Background work gives way.** One queue for the session: the focused track
near the playhead, then other tracks near the playhead, then the rest. It uses
all cores but two, pauses while an Apply, a mixdown or a server upload runs,
and drops a job whose settings have changed. Reads from disk for playback come
first.

**Effects that cannot be patched.** DeReverb, SoftRoom Denoiser, Tube
Saturation (not in production) and the Soft Clipper on its adaptive threshold
remember too far back, so they are not rendered in chunks today. A chain
holding one is rendered from the join to the end of the track after an edit,
with the 4 s pre-roll their Apply uses, and the old copy plays meanwhile
wherever the audio has not changed. DeReverb's own notes measured tails within
0.15 dB from different starts, so joining it with a crossfade may be fine. That
is a listening test, not a given.

**Not in a chain:** Auto Leveler and Noise Reduction stay Apply-only.

**Live and rendered are not always the same samples.** LA Classic 76 raises
its render by up to 1.9 dB at light settings, which preview does not, and
DeReverb never repeats itself exactly. A track can shift slightly when its copy
takes over. Measuring LA Classic 76's trim for the preview too, once the copy
exists, removes the larger one.

**Apply still exists**, as "Bake effects in": it writes the copy into the track
as one undo step and empties the chain. It frees the work of keeping the copy
up to date, and it is how a selection gets its own treatment.

**Disk.** A copy is 32-bit float: 0.7 GB an hour in mono, 1.4 GB in stereo.
Four treated speakers are about 3 GB, 24 mono tracks about 17 GB. Copies are:

- outside the undo allowance, and deleted as soon as they are replaced;
- kept alive by being listed in `allSegmentLists`. Missing that loses a copy,
  which is rendered again, never the user's audio;
- never written to the session folder, a draft or an export (9.2);
- dropped first when the disk fills, the track used longest ago first, and its
  header says its effects are not being heard.

With no working disk at all, a track's effects are heard only while it is
live, and Mix down renders them as it goes.

### 6.3 What the plugins need first

Every chain plugin has a `render(segments, start, end)` that reads its live
settings, measures, and renders, in one call. Background work needs that in
two parts:

- `prepare(segments)` reads the settings, measures, and returns plain data;
- `renderFrom(prepared, segments, start, end)` uses only that data, and runs
  for any track whether or not it is in focus.

This is the largest piece of work here, one plugin at a time, with the existing
preview and apply tests as the check. ⚠ A background render that reads live
settings would put the focused track's compressor on someone else's voice. A
guard test should fail on any read of plugin state inside `renderFrom`.

It also removes today's lock. An Apply holds its file in focus until it ends
because it reads live settings as it goes; with the settings taken at the
start, the user can move to another track. Until a plugin is converted, its
Apply holds its track as now, while Play, seek and the mixer keep working.

## 7. Mix down

`renderMix` reads each audible track a window at a time (`readRegionFrames`),
its rendered copy where it has effects (6.2), applies gain and pan, adds them, and writes a rendered source to disk as
streamed applies do. The result opens as a new, unsaved stereo file named
after the session.

From there everything exists: Save in any format, loudness normalize,
Statistics, the Effect Chain, sharing. Nothing downstream learns about tracks.

- **The arithmetic is the mixer's.** Both use the same gain and pan formulas.
  24 tracks summed by the browser matched a plain 32-bit loop bit for bit in
  Chromium. A test holds the two together.
- **Effects are included without being applied.** Mix down first finishes any
  copy still being rendered, and then reads the very samples playback does. A
  track whose effects cannot be rendered (no noise profile learned) is named,
  and the user chooses to fix it or leave its effects out.
- **Including track effects needs Pro** (decision 6). On Free, Mix down says so
  and offers the mix without them.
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

### 9.1 Autosave and drafts

Tracks are documents, so autosave stores their audio already. A session's
autosaved copy is its DRAFT (9.2): the same store, named and listed on the
start screen. It needs:

- a `sessions` list in the manifest, and `clipId`, `clips`, `mix` and `effects`
  per track;
- `MANIFEST_VERSION` unchanged. A bump would discard recovery copies users
  have now. An older build ignores the new keys and restores the tracks as
  separate files;
- ⚠ a session kept WHOLE. Today a document whose audio is not stored yet is
  left out of the manifest, which would restore a session with a speaker
  missing. While any track is incomplete, the previous manifest stands;
- a session always counts as worth keeping until it is saved to a folder.
  Where the browser cannot do that (Firefox, Safari) the draft is the working
  copy and is kept after an Export too, since the next visit reopens from it;
- a date per draft where the browser cannot save to a folder and the editor
  is not an installed app: seven days after it was last opened, shown on the
  draft, and the editor deletes it then. Safari deletes a site's storage after
  seven days of Safari USE without a visit to the site, which is never fewer
  than seven calendar days, so the date is one the browser should keep. Where
  the browser can save to a folder, drafts are kept as autosave keeps unsaved
  files today.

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
  Episode 12 Audio/         audio the editor made: baked-in effects, joins
    <id>.wav                32-bit float, written once
```

- **Why this is better than one file, apart from being familiar.** Audio in
  the editor never changes once made, so a Save writes the small session file
  and only the audio made since the last Save. One file with everything would
  be written again in full, gigabytes, on every Save.
- **The editor's own audio must still be written somewhere.** An effect baked
  in with Apply exists nowhere else. That is the audio folder; recordings are
  not copied into it.
- **Track effects are saved as settings, not audio** (6.2), with the values
  they were measured with. Their rendered copies are made again on opening,
  from the playhead outwards. So treating a track adds nothing to the session's
  size, on disk or in an export. ⚠ A later version of an effect may sound
  different. Baking it in is how to keep a sound for good, and the session
  file records which version made it.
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

**Draft, Save, Export.** Three states, with one meaning each in every
browser (the owner's Export boundary, January 2027):

| | What it is | Where | Permanent? |
|---|---|---|---|
| **Draft** | kept in the browser automatically while working (9.1) | every browser | no |
| **Save** | writes the session to its folder, only what changed | where a page can write to a folder: Chrome and Edge on a computer | yes, as a linked folder |
| **Export session** | downloads one ZIP of the whole session | every browser, identical | yes, and it opens anywhere |

- The amber unsaved dot and the close prompt clear on a Save or an Export,
  never on a draft being kept. A draft then reads "Exported 2 January, changed
  since" once it is edited again.
- Which of Save and Export is the main button follows what the browser can do
  (`showDirectoryPicker` present or not), never its name. The rest of the UI
  is shared.

**Save, where the browser can write to a folder.** The Save dialog offers:

| | What it writes | For |
|---|---|---|
| **Link to audio** (default) | the session file and newly made audio | everyday work |
| **Copy audio into the session folder** | the same, plus every recording | keeping a project together |

- The session file is written last, after its audio, so a Save cut short
  leaves the previous one working.
- Once a session is saved to a folder its draft is dropped: the folder is the
  session.

**Export session.** The boundary: an exported session opens COMPLETE, on any
computer, in any supported browser, with nothing else needed.

- **In:** the session file, all made audio the session uses, and every
  recording it uses, as the user's original files.
- **In, with the session file:** each track's effect settings and the values
  they were measured with. Left out, the same session would sound different on
  another computer.
- **Out:** undo history, clipboards, rendered copies of track effects, and made
  audio no clip uses any more.
- ⚠ **Recordings are always included.** An export without them was considered
  and dropped: it opens with clips missing wherever the recordings were moved,
  renamed, edited or never existed, and Export is what a Firefox or Safari
  user relies on once a draft is gone. It saves less than it seems: a
  recording goes in as its own file (an hour of 16-bit mono WAV is 0.3 GB),
  while made audio is 32-bit float (0.7 GB for the same hour).
- It unzips to a working session folder, so there is one format, not two. The
  editor also opens the ZIP directly, and the instructions say to drop the ZIP
  or the folder, whichever the download left: Safari on a Mac unzips a
  downloaded ZIP by default ("Open safe files after downloading"), but users
  and managed Macs turn that off, and an iPhone does not unzip.
- The file name carries the date and time, so a second export is not
  "Episode 12 2.zip".
- The dialog shows the size before it starts.
- Past 4 GB the ZIP needs zip64, which `zip.js` lacks. An hour of mono float is
  0.7 GB, so six tracks with baked-in effects pass it. It is written a window at a time.

**Opening.**

- Opening reads recordings through the streaming import and made audio
  straight into chunks. If the audio device runs at another rate, sources are
  converted, as a restored session is today.
- The session file carries a version. A newer one is refused with a message,
  never half read.
- ⚠ A session file is untrusted, like a share link. Sizes, ids and settings
  are checked against the same whitelists, and a path may not leave the folder.

**Firefox and Safari.** A page there can READ a folder the user picks or drops
(`<input webkitdirectory>`, `webkitGetAsEntry`), but cannot write to one or
update a file. So there is no Save: the session is worked on as a draft, and
Export session is the main button.

- **The first draft of this section had Save download the whole ZIP every
  time.** The owner's objection (January 2027): that is not usable. Audio
  never changes once made, so the browser's own storage (OPFS) can be written
  as a folder is in Chrome — the small session file and the audio made since.
  Closing and reopening then needs no ZIP; only permanence does.
- **A draft is not called saved.** The owner's second objection: a list of
  sessions in browser storage reads as permanent, and a user returns after two
  weeks to find the work gone. So nothing about a draft uses the word Save,
  the start screen's list is headed "Drafts in this browser", each row says
  "Not exported" or when it was, and the amber dot stays on until an Export.
- **A draft has a date** (9.1): "Kept in this browser until 9 January", seven
  days after it was last opened. Opening it moves the date. A draft within two
  days of its date is marked on the start screen with Export session beside
  it. ⚠ The app sends no email, so nothing reaches a user who stays away past
  the date; the date makes that a choice they were told about, it does not
  prevent it.
- **In an installed app the wording changes.** When the editor runs as an
  installed app (Home Screen, Dock; `display-mode: standalone`), drafts carry
  no date and read "Kept in this app", with the last export still shown:
  clearing website data or deleting the app removes them all the same.
- ⚠ **`navigator.storage.persisted()` does NOT drop the date.** The first
  draft of this treated a granted `persist()` like an installed app. WebKit
  describes persistent mode as protection from eviction under storage
  pressure, granted by its own heuristics (being a Home Screen app is one);
  nothing found says it stops the seven-day deletion in a tab, and one
  developer reports the deletion despite a grant. The editor still asks, since
  it costs nothing, but a tab always shows the date.
- ⚠ **Installing does not carry drafts over.** An installed app has its own
  storage, apart from Safari's, so drafts made in a tab are not in it. The
  offer to install is made BEFORE the first draft; once a tab holds drafts it
  says to export them first and open the export in the app.
- **Opening a session copies it in.** The user drops the session folder or an
  exported ZIP; the editor finds the `.crisp` file (asking which, when there
  are several), matches recordings by relative path, then by name and size,
  and makes a draft of it. The same checks for missing and changed recordings
  apply. Opening a `.crisp` file alone asks for its folder. ⚠ The folder on
  disk is not updated afterwards, and the editor says so once.
- **Recordings are kept with the draft**, as autosave keeps an opened file's
  own bytes today, so nothing has to be located again on the next visit. They
  take disk space twice. A recording changed outside the editor afterwards is
  not noticed.
- The browser may word a folder prompt as an upload; the dialog says the files
  stay on the computer.
- One line explains the difference where it applies: "This browser can't save
  to a folder, so Export session downloads a file", and suggests Chrome or
  Edge for long sessions.
- On an iPhone or iPad the share sheet (`navigator.share` with files) offers
  "Save to Files" with a place to choose. Its size limit is unknown.

**Not in the first version: a copy in the account.** Cloud storage in place of
browser storage for drafts, kept 24 hours, was considered and dropped: the
browser already keeps a draft longer than that, the editor needs OPFS
regardless, every draft would have to be uploaded, and recordings would leave
the computer by default. A time limit does cap the cost, so a 30-day safety
copy for Pro accounts, beside the draft and uploaded in the background, is the
version worth pricing later. It is the only thing that protects a user who
never exports and stays away.

None of this has been tried in Firefox or Safari. The Safari storage facts
were looked up (January 2027) from search summaries of WebKit's posts and bug
tracker and from secondary sources; the pages themselves were not read:

| Fact | Standing |
|---|---|
| Storage deleted after seven days of Safari use without a visit | stated by WebKit (2020) |
| That rule covers OPFS | probable: WebKit's list predates OPFS, secondary sources say all script-writable storage |
| A Home Screen app is exempt | stated by WebKit: its own counter, reset by use; its own domain skipped |
| A Dock app on a Mac is exempt | one user's claim in a bug thread |
| `persist()` alone protects a tab | not supported (above) |
| Safari on a Mac unzips a downloaded ZIP | default, per Apple's guide; whether that holds for a download the page generates was not found |

Step 5a checks on real devices, before the dialog is built: OPFS in a Safari
tab past day seven, a Dock app's data past day seven, whether our generated
ZIP is unzipped, and folder reading with multi-gigabyte files.

## 10. Build order

Each step keeps the editor working and the suite green. Nothing shows in
production until step 6; sessions sit behind `release: 'dev'` until then.

| Step | What | Done when |
|---|---|---|
| 1 | **Lanes in the scheduler** (5.2) | Existing playback tests pass. New ones cover a stall, a loop wrap and a region change on 1, 2 and 24 lanes. `playback:check` measures 0 frames between 24 tracks on a real context, including after an underrun |
| 2 | **Sessions, tracks, clips, undo, autosave** (3, 4, 9.1) | Random edit sequences on 8 tracks undo back to the start exactly, and lose no audio with everything evictable. Under "this track" no edit moves another clip. Autosave restores a session whole |
| 3 | **Mixer and Mix down** (6, 7) | An offline render of the mixer equals the mixdown. One centred track at 0 dB equals its file |
| 4a | **Focus and live effects** (3.3, 6.1) | With a 200 ms effect previewed, tracks stay aligned to the sample. Changing focus does not stop playback |
| 4b | **Effects rendered in the background** (6.2, 6.3) | Each plugin renders the same from prepared data as it does today, in focus or not. After random edits, each patched stretch matches a render on its own block grid to −130 dBFS outside the joins, and no edit leaves an out-of-date piece. Playback of 8 tracks has no underruns while copies render. Mixdown equals playback |
| 5a | **Session file, linked** (9.2) | Round trip in the same browser and rate is exact. A second Save rewrites no audio. Moved, missing and changed recordings are reported, never silently replaced. Damaged files are refused. In Firefox and Safari a session folder opens as a draft, the draft reopens after a reload with nothing located again, and the device checks 9.2 lists are done |
| 5b | **Export session** (9.2) | Unzips to a session that opens complete on a computer that never had the recordings. Past 4 GB works. Opens in Firefox and Safari. A draft's date, its warning and its deletion work |
| 6 | **Track UI** | Its own design. 24 lanes scroll and zoom smoothly on an ordinary laptop |

Steps 1 and 2 do not depend on each other. Step 1 is small and worth shipping
alone, for the late-start fix. Steps 2 and 4b are the largest. The plugin half
of 4b (6.3) depends on nothing else and helps single files too, so it can start
at any time. 4b comes before 5a because the session file stores what it
measures.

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

Agreed by the owner (January 2027): 1, 2 and 4 to 7. Changed at the
owner's request: 3. Still open: whether multi-track itself is free (6).

1. **Cut on one track leaves a gap** (4.3). AGREED. The alternative,
   closing it as in a single file, breaks sync silently.
2. **A clip dragged into another stops at its edge** (4.2). AGREED for the
   first version. The alternative is to cover what is underneath, as some
   editors do.
3. **Effects on every track** (6.2): live on the track being worked on,
   rendered in the background on the rest. It replaces live preview on one
   track with everything else applied by hand.
4. **Comparing takes:** one take per track with solo is enough to start.
   AGREED. Grouped takes with "use this phrase from take 3" could follow.
5. **The session file links to its audio** (9.2), with copying the audio in as
   a choice. AGREED, after the owner's objection to one file holding
   everything.
6. **Plan** (6.2, 7). AGREED: hearing effects on every track is free; a mixdown
   that includes track effects needs Pro, as applying a chain does today.
   Exporting or baking in a track with its chain follows the same rule, or it
   would be the way round it. A Free user can still mix down with the track
   effects left out, and can apply the free effects one at a time as now. The
   gate is an entry in `src/auth/plans.js`, checked before rendering starts.
   Whether multi-track itself is free is still open.

7. **Draft, Save, Export** (9.2). AGREED. The Export boundary is the owner's
   (January 2027). With it: an export always includes the recordings;
   Firefox and Safari work on a dated draft in the browser and have Export
   session in place of Save; no cloud copy in the first version.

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
- **Out-of-date copies.** The worst fault 6.2 could have is a mixdown with an
  old version of a track in it. A piece is used only when the audio and chain
  it records match the track's now, checked where it is read and not only when
  something changes.
- **Background work and weak laptops.** Long renders make heat and noise, and
  drain a battery. All cores but two is a guess to be measured.
- **Clock drift between recorders.** Speakers recorded on separate devices
  slowly part over an hour. This design does not correct that, and podcast
  users will meet it.
- **24 waveforms drawing at once** has not been measured.
