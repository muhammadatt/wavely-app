# Cool Edit Pro 2.1 gap analysis and feature backlog

What Cool Edit Pro 2.1 (2003, the last release before it became Adobe Audition 1.0) could do that crisp.fm cannot, as a working list. The focus is audio editing and analysis; effects are listed only where a major one is missing.

First written December 2026 against the features crisp.fm ships in production.

## How to keep this up to date

- Change a row's **Status** in the same commit that starts or ships the feature: `Not started`, `In progress`, `Shipped`, or `Won't do`. Keep shipped and rejected rows, so nobody re-raises them.
- Put the branch, PR, registry id or the reason for a "won't do" in **Notes**.
- Keep each **ID** for good. New ideas take the next free number.
- **Value** and **Size** are judgements, not measurements. Size: S = small, M = medium, L = large. No usage or demand data was checked.
- **†** = the Cool Edit side comes from general knowledge, not from a source below. Check it before quoting it publicly, and drop the mark once it is confirmed. None are left: the last ones were checked against the manual in December 2026.

## Suggested order

Priorities, not commitments. Move IDs between steps as plans change.

1. **Quick wins:** ~~A2 statistics with noise floor~~ (shipped), ~~E5 insert silence~~ (shipped), ~~E10 mono/stereo conversion~~ (shipped), ~~E6 smooth joins at cuts~~ (shipped)
2. **Markers and silence:** E1, E2, E3 and E15. One silence detector can drive all of them. Built, hidden from production pending tweaks
3. **Next up** (owner, December 2026), in this order:
   1. ~~**E4 Mix Paste**~~ (shipped): overlap with a level control only; Cool Edit's modulate mode is left out
   2. ~~E16 vertical zoom~~ (shipped): the zoom alone; time formats wait until someone asks
   3. ~~**A3 frequency analysis of the selection**~~ (shipped), without playing. Its framed FFT (`dsp/averageSpectrum.js`) is the start of what A1 needs
   4. ~~**A1 spectral view**~~ (shipped), display only
4. **After the spectral view:** E8 selection by frequency
5. **Repair:** X1 click removal, X2 clip restoration
6. **Larger projects:** E7 batch processing (left out of the next round, owner, December 2026), E9 recording (undecided: it changes the pitch from "upload a file" to "record here")

## TwistedWave, for comparison

Read December 2026 (manual at `https://twistedwave.com/doc/`, §4.6–4.8, §4.12,
§11). Cool Edit remains the model this backlog tracks; these are the places
where a second reference disagrees with it, and what we took.

- **TwistedWave HAS NO RANGES.** A marker is a point, full stop, and "an area
  between a pair of markers corresponds to a track" (§11.4) — ranges are
  implied by consecutive markers. Cool Edit's point-or-range object is what we
  built and what we keep; it is the one that can say "this piece and not the
  gap after it". Worth knowing that a shipping editor gets by without it.
- **Markers are manipulated in the ruler lane** (§11.1), as ours are: add by
  clicking the ruler, move by dragging. **Remove by dragging a marker out of
  the ruler is now SHIPPED** (December 2026, `isDropOut` in `markerDrag.js`):
  drag one more than 48 px clear of the lane, either direction, and it is
  removed on release. The threshold is generous on purpose — the lane is 18 px
  tall and a drag along it wanders, so a small one would turn an ordinary
  nudge into a deletion. The marker VANISHES while the drag is out, so the
  preview is the warning; dragging back brings it straight back, a cancelled
  drag removes nothing, and it is one undo step like every marker edit.
  Double-click now renames a flag in place (label only). Still lacking: typing
  a marker's **position**; positions are set by dragging.

  ⚠ THE PANEL'S ✕ WAS THE ONLY ROUTE AND IT WAS HIDDEN (owner, December 2026,
  asking whether one existed at all): `opacity: 0` until the row was hovered,
  so removing one marker was something you had to already know about — and on
  a touch screen, where there is no hover, it could not be reached at all. It
  is always drawn now. A hover-only control is not a control on a device that
  cannot hover; the phone shell shows this same panel.
- **Auto Extend to Crossing** (§4.6) is one switch that moves selection edges
  AND the insertion cursor to the nearest zero crossing. Since markers are
  added at the cursor, that one switch puts every marker on a crossing without
  the user thinking about it. Ours is two switches (`snapZero` for selection,
  `snapMarkersZero` for marker drags, December 2026) because we also let a
  marker be dragged directly, which TwistedWave's cursor rule does not cover.
- **The silence detector analyses on open and sets its own threshold**, with
  the parameters behind an **"Expert mode"** (§4.7.1). That is the argument for
  collapsing ours (done, December 2026). Its result also offers a menu of
  ACTIONS — Select Silences, Select Sounds, Place Markers, Delete Silences,
  Delete Silences and Mark — and **auto-selects what it found so you can hear
  it before committing**. We have none of that; it is the shape E3 should take.
- **Transients: Tab moves the cursor to the next transient, Shift-Tab selects
  to it** (§4.8), and the detection threshold lives in Preferences, off the
  panel entirely. Keyboard stepping between hits is a better auditioning
  gesture than our double click and we do not have it — see **E22**.
**Beat Slicer, December 2026 review:** a re-scan now REPLACES the slicer's own
earlier slices in the scanned span (`replaceSlices` in `markers.js`; slices
carry `kind: 'slice'`, hand-made and phrase ranges are untouched, a name
follows its hit) — it used to add, and a Sensitivity change stacked
overlapping ranges. While the panel is open the waveform shows the hits as
dashed lines (`slicerPreview.js`, `useSlicer().watchPreview`), so Sensitivity
is set by looking. Where two ranges meet, the ruler lane draws one small notch
rather than two pennants. The Markers list rows are two lines (name over
time and length).

**Markers and Beat Slicer panels, second pass (December 2026):** the marker
list and Export ranges sit ABOVE Find phrases and Silences; a range row's time
selects the range and the row the playhead is in is marked; Make point / Make
range are words, not glyphs; Hear ‹ › PLAYS the silence; a silence scan
outlives the panel (module-level in `useAutoCue.js`, dropped when the timeline
it was found on changes); a label import ADDS to the list, skipping rows
already there (it replaced the list). Beat Slicer: Prev / Next, Play this
slice (`sliceAround`), Extend ‹ ›, and a rough tempo from the previewed hits
(`audio/tempoEstimate.js`, null when they sit on no grid). A selection made by
Play this slice / Extend does not bound the slicer's scan (`navSelection`).
Later the same month (owner): Prev / Play / Next are one row; Play pressed
again REPLAYS its slice (`playedSliceFor`) and Next after it is the following
slice; the count line holds its height and its last figure during a re-scan;
and the panel has its own Export ranges button (the Markers dialog).
The primary button is the NEXT STEP (`sliceState` in `useSlicer.js`): Slice at
hits until there are slices; then Export is primary and the button reads
Re-slice, disabled while the slices match the hits; Re-slice is primary again
once a setting or an edit moves the hits (matched within 25 ms, since a
committed edge snaps to a zero crossing).
The ‹ Extend / Extend › buttons were REMOVED from the panel (owner); the
`{` `}` keys still extend the selection hit by hit.
Find silences MOVED OUT of Markers into its own rail tool, **Remove Silences**
(Edit → Arrange, `remove-silences`, dev; `RemoveSilencesPanel.vue`; owner,
December 2026): it deletes pauses, an edit, and only shared the phrase
detector. The detector and its settings stay shared with Mark phrases.
While that panel is open each found silence is SHADED coral on the waveform
(`silencePreview.js`, `shadeSpans` in the renderer), the one Hear is playing
stronger — shading rather than marker ranges, which would be listed, exported
and left behind after the delete.
Its settings are its own (owner, December 2026): **Threshold** and **Maximum
silence** (`audio/silenceTrim.js`, kept as `wavely:silence-trim`), not the
phrase detector's four fields. Every silence longer than the maximum is cut
DOWN TO it from its middle (7 s at a 3 s maximum loses the centre 4 s); the
shading, Hear and the delete all act on that middle. Once a result is showing,
a settings change finds again after 250 ms.
Still not built: Merge (needs multi-select), and Shrink selection to audio
still lives under Find phrases.

**Markers on the waveform (December 2026):** a right click (touch: long press)
on a flag opens that marker's menu — Rename, Select range / Go to marker, Play
range, Make point / Make range, Delete (`openContextMenu`'s `markerId`). A
double click on a flag renames it in place (`markerInlineRename.js`). The lane
over a range picks the range up WHOLE, length kept (`hitMarkerBody`,
`setMarkerTime`); a press that does not move is still a seek. A finger gets a
22 px radius in a 40 px lane and can drag a flag. Touch was not tried on a
device or in emulation.

⚠ **"SPLIT AT MARKERS" WAS REMOVED** (owner, December 2026, asking what it
did). It cut the EDL's segment list at every marker and nothing else:
measured on a 6 s file with four markers, 1 segment became 5 and the render
was BIT-IDENTICAL — same duration, same samples, zero difference. Nor was it
visible: the waveform renderer reads segments only for peaks and never draws
a boundary, nothing snaps to a segment edge, zero-crossing search reads
straight across them, and no count is shown anywhere. It cost an undo step
and changed nothing perceptible. It came from the first plan's "split in
place (timeline only)", the cheap stand-in from before file export existed —
and sat directly above Export ranges, reading like the control that splits a
file into pieces. Splitting in place would only mean something in an editor
where clips are objects you can grab and move; ours is selection-based.
Cool Edit's Split by Markers meaning is Export ranges.

⚠ **THE PLAIN SPLIT WENT TOO** (owner, December 2026, once the measurement
above was in). Both halves were the same no-op: measured on a 6 s file, split
at the playhead took 1 segment to 2 and split at the selection's edges took
it to 3, and BOTH renders were bit-identical — same duration, same 264600
samples. Gone with it: the rail panel, the registry entry, the phone's
(dev-only) Split button, `useSelectionActions.split`, `performSplit` and
`performSplitAtSelectionEdges`. `splitAtPlayhead` STAYS — cut and trim are
built on it; it was the user-facing operation that had nothing to show for
itself, not the primitive. ⚠ Guarded by `test/ui/splitRemoved.test.js`,
because "every editor has Split" makes this an obvious-looking gap to
re-fill and the reason it is absent cannot be seen from the UI. It comes
back the day clips become objects you can grab and move.

- **Split by Markers** (§11.4) opens a list of the files it will write, named
  from the markers and numbered, **each editable and each with a checkbox to
  skip it**. Our Export ranges writes all of them blind. See **E23**.
- **The clip list** (§12) has per-row **play / paste / delete** buttons — the
  per-row Play we added to the marker list in December 2026.

## Editing

| ID | Feature in Cool Edit Pro | crisp.fm today | Value | Size | Status | Notes |
|---|---|---|---|---|---|---|
| E1 | Cue List: unlimited named markers and ranges | **Markers**: one object that is a point **or** a range (manual p. 87), named, dragged by either edge, Make Range / Make Point, label import and export, slice export | High | M | In progress | Registry `markers` (Edit → Arrange), December 2026; merged on `claude/auto-cue`. ⚠ HIDDEN FROM PRODUCTION (`release: 'dev'`, December 2026, owner) pending a few more tweaks. No Merge or Auto-Play control yet (`mergeMarkerIds` exists and is tested); no sortable columns — see `docs/markers-cool-edit-review.md` |
| E2 | Auto-Cue: finds non-silent phrases and marks them | **Find phrases** in the Markers panel: Mark phrases (a range per phrase), Shrink selection to speech, and Set levels from audio | High | M | In progress | December 2026; on `claude/auto-cue` until merged. The detector is `src/audio/dsp/phraseDetect.js`, the four fields of the manual's dialog (p. 76) kept per browser in `phraseSettings.js`. **Find Beats and Mark is superseded, not reproduced**: it is a separate RISE detector (settings Decibel Rise in dB and Rise Time in ms — owner, December 2026; the manual's OCR mangles every dialog screenshot, so an earlier claim here that no beat parameter existed was reading OCR noise as absence). In its place E21 is a true transient slicer, which finds a kick under a sustained bassline where a rise detector cannot. ⚠ Reasoned and tested on synthetic material only; no real narration has been through it | ⚠ HIDDEN FROM PRODUCTION (`release: 'dev'`, December 2026, owner): built and merged, waiting on a few more tweaks. The gate is the registry entry PLUS the `M` shortcut, the `]` `[` `}` `{` keys and the Selection Edges marker-snap card, each of which reaches the user on its own.
| E3 | Delete Silence (Cool Edit p. 73; TwistedWave §4.7) | **Shipped** — Find silences, step through them, Delete them / Delete and mark the cuts | High | S | In progress | December 2026, `claude/auto-cue`. `performDeleteSpans` removes many spans as ONE undo step, back to front (a forward pass leaves every later span pointing past where its audio now is), and `mark` puts a marker at each cut — which is the span's start MINUS everything removed before it, not the span's start. ⚠ WHAT WE CANNOT COPY: TwistedWave previews by SELECTING every silence at once ("In order to preview the silences detected, they will automatically be selected") and offers Select Silences / Select Sounds. Our selection is a single range — it has no disjoint form — so the preview is serial instead: ‹ Hear / Hear › steps through them one at a time. Same check, made one at a time. ⚠ Deletes WHAT THE PANEL IS SHOWING rather than re-scanning, so a settings change after the scan cannot quietly delete something else. Remaining from Cool Edit: `Limit Continuous Silence to` and `Mark Deletions in Cue List` as named options. | ⚠ HIDDEN FROM PRODUCTION (`release: 'dev'`, December 2026, owner): built and merged, waiting on a few more tweaks. The gate is the registry entry PLUS the `M` shortcut, the `]` `[` `}` `{` keys and the Selection Edges marker-snap card, each of which reaches the user on its own.
| E4 | Mix Paste: overlap or modulate the clipboard onto existing audio, with level control | **Mix Paste**: adds the current clipboard to the audio from the playhead on, at a level of −40 to +12 dB. A clip that runs past the end makes the file longer | High | M | Shipped | Registry `mix-paste` (Edit → Clipboard), December 2026; on the branch until merged. Overlap only: modulate is left out. No loop-to-fill (Cool Edit's Loop Paste), which room tone under a long selection would want |
| E5 | Generate silence of a set length | **Insert Silence**: 0.01 s to 10 min, at the playhead, the start or the end | High | S | Shipped | Registry `insert-silence` (Edit → Arrange), December 2026 |
| E6 | Zero Crossings: move selection edges in or out, or automatically on every edit | **Selection Edges**: both edges inward or outward, or one edge step by step. Every cut, paste and silence also gets a 5 ms crossfade (on by default), and edges can snap to zero crossings while selecting | High | M | Shipped | Registry `selection-edges` (Edit → Arrange), December 2026; on the branch until merged. The crossfade is baked into a tiny clip at the join (`src/audio/joins.js`), so nothing that reads the timeline had to change. Joins at the edges of an applied effect are not smoothed |
| E7 | Batch processing and scripts | Bulk export only | High | L | Not started | Sprint 5 in `CLAUDE.md` |
| E8 | Marquee selection in the spectral view: edit a time and frequency range | None | Medium–high | L | Not started | Needs A1 |
| E9 | Recording, including timed record | None | Medium–high | L | Not started | |
| E10 | Mono/stereo conversion | **Convert Channels**: stereo to mono (mix both, keep left or right only, or a custom mix) and mono to stereo | Medium | S | Shipped | Registry `convert-channels` (Edit → Channels), December 2026. The custom mix came with E13 |
| E11 | Editing the left or right channel alone | Edits always hit every channel | Medium | L | Not started | |
| E12 | Sample-level zoom, with samples that can be dragged | Zoom stops at 2000 px/s, about 22 samples per pixel at 44.1 kHz | Medium | M | Not started | `MAX_PIXELS_PER_SECOND` in `src/audio/zoom.js`. The zoom alone is the smaller half |
| E13 | Reverse, Invert, Channel Mixer | **Reverse**, **Invert Polarity** and **Channel Mixer** (left and right shares from −200 to 200 %, eight presets), all on the selection | Low–medium | S | Shipped | Registry `reverse`, `invert`, `channel-mixer` (Edit), December 2026; on the branch until merged. Inverting one side is a mixer preset |
| E14 | Snapping, five clipboards, Paste to New, Copy to New | **Selection to New File** (in Clipboards), **Paste to New File**, **Clipboards** (the last five cuts and copies, any of which can be kept), and snapping to zero crossings, ruler marks and the playhead | Low–medium | M | Shipped | Registry `paste-to-new`, `clipboards` (Edit → Clipboard; the `copy-to-new` menu entry was removed December 2026); snapping is in `selection-edges`. December 2026; on the branch until merged. Snapping to cues waits for markers |
| E15 | Splitting a file into pieces | **Export ranges** turns marker ranges into files; the standalone Split action is gone | High | M | In progress | December 2026: the no-op `split` operation was REMOVED (measured bit-identical — splitting changed no audio, and segment boundaries are invisible in this editor), and splitting now means exporting marker ranges as files, which is hidden with Markers. `splitAtPlayhead` stays, since cut and trim are built on it |
| E16 | Vertical zoom and choice of time formats | Zoom only | Low–medium | S | Zoom shipped | Vertical zoom, December 2026 (`audio/verticalZoom.js`); on the branch until merged. Desktop only: Up / Down, Alt + wheel, or the − / + in the waveform's corner; kept per file. Time formats not started |
| E17 | Play List of looped cue ranges | Loop plays one selection | Low | M | Not started | Needs E1 |
| E18 | Tone, noise and DTMF generators | None | Low | S | Not started | |
| E19 | Import audio from CD | None | Low | — | Won't do | Not possible from a browser |
| E20 | 128-track multitrack | None | — | L | Not started | 8 to 24 tracks for podcasts and voiceover takes, not 128: designed in `docs/multi-track.md` (December 2026) |
| E21 | — (**beyond Cool Edit**: its beat finder was a rise detector) | **Slice at hits**: transient detection by spectral flux, in the Markers panel — one Sensitivity control, slices that tile the scan, ReCycle / Slice-X style | Medium | M | In progress | December 2026, on `claude/auto-cue` until merged. `src/audio/dsp/transientDetect.js`. Supersedes E2's Find Beats half. Finds a kick under a sustained bassline, where every level- or rise-based test fails: measured in the browser, the level detector marks 1 range on that file and this marks 8. ⚠ Synthetic material only. ⚠ Known wart: flux measures spectral CHANGE, not loudness, so a faint broadband tick out-fluxes a loud narrowband kick (measured 587 against 315) — on a record, crackle can take a slice point off the kick beside it. A band-weighted flux is the real answer and needs real material to tune against. ⚠ A hit at sample 0 is never reported (its rise is in the frame-0 artifact), which costs nothing for slicing because the slices always cut at 0. | ⚠ HIDDEN FROM PRODUCTION (`release: 'dev'`, December 2026, owner): built and merged, waiting on a few more tweaks. The gate is the registry entry PLUS the `M` shortcut, the `]` `[` `}` `{` keys and the Selection Edges marker-snap card, each of which reaches the user on its own.
| E22 | Transient navigation (TwistedWave §4.8: Tab to next transient, Shift-Tab to select to it) | **Shipped** — `]` / `[` step the playhead by hit, `}` / `{` extend the selection to one | Medium | S | In progress | December 2026, `claude/auto-cue`. `audio/transientNav.js` (pure) + `composables/useTransientNav.js`; buttons on the Beat Slicer panel so the keys are findable. ⚠ NOT ON TAB: Tab is focus navigation in a browser — the tab row runs a roving tabindex and a keyboard user entering the app presses Tab first, so taking it globally locks them out and taking it only when nothing is focused takes exactly the press that lets them in. Uses the Beat Slicer's own detector and settings, so the hits you step through are the slices you would get. Marks nothing. | ⚠ HIDDEN FROM PRODUCTION (`release: 'dev'`, December 2026, owner): built and merged, waiting on a few more tweaks. The gate is the registry entry PLUS the `M` shortcut, the `]` `[` `}` `{` keys and the Selection Edges marker-snap card, each of which reaches the user on its own.
| E23 | Split by Markers' file list (TwistedWave §11.4) | **Shipped** — Export ranges opens the list first | High | M | In progress | December 2026, `claude/auto-cue`. `slicePlan()` / `sliceDocumentsFromPlan()` + `ExportRangesDialog.vue`: every range as a row with a tick, an editable name, its start and its length, plus a duplicate-name warning. ⚠ NUMBERS ARE NOT CLOSED UP after an untick — a row's number came from its place in the file, and renumbering would make "take 03" mean different audio depending on what else was exported. ⚠ An edited name survives a re-plan, matched by marker id. | ⚠ HIDDEN FROM PRODUCTION (`release: 'dev'`, December 2026, owner): built and merged, waiting on a few more tweaks. The gate is the registry entry PLUS the `M` shortcut, the `]` `[` `}` `{` keys and the Selection Edges marker-snap card, each of which reaches the user on its own.

## Analysis

| ID | Feature in Cool Edit Pro | crisp.fm today | Value | Size | Status | Notes |
|---|---|---|---|---|---|---|
| A1 | Spectral View: a spectrogram of the whole file | **Spectral view**: the main view as a spectrogram, per channel, log or linear frequency | High | L | Shipped (display) | December 2026 (`dsp/spectrogram.js`, `audio/spectrogramCache.js`); on the branch until merged. WAVE / SPECTRAL in the waveform's corner, or Fix → Analysis → Spectral View. Desktop only. Brightness and a readout under the pointer added in review. Not built: a resolution control, the overview strip, editing in it (E8) |
| A2 | Statistics: peak, clipped-sample count, DC offset, min / max / average RMS | **Statistics** window: all of these per channel, plus noise floor, true peak, LUFS and an optional comparison with podcast, music, broadcast or ACX levels | High | S | Shipped | Registry `statistics` (Fix → Analysis), December 2026. DSP in `src/audio/dsp/statistics.js` |
| A3 | Frequency Analysis at the cursor or selection, without playing | Selection or whole file | Medium–high | M | Shipped | December 2026: the Spectrum Analyzer's SELECTION source (`dsp/averageSpectrum.js`); on the branch until merged. Average and per-frequency peaks of the selection. Not built: the spectrum at the cursor alone, holding several traces to compare, per-channel traces |
| A4 | Phase Analysis for stereo | None | Low–medium | M | Not started | `ModulaCorrelation.vue` is built, used only in the dev gallery |
| A5 | RMS histogram | None | Low | S | Not started | Could sit inside the Statistics window (A2) |
| A6 | Statistics extras: ~~copy the figures as text~~ (shipped), adjustable RMS window, leave DC offset out of RMS, choice of sine or square 0 dB reference, actual bit depth | **Copy as text** button in the Statistics window, December 2026; none of the others | Low | S | In progress | Manual pp. 205–207. Text is built in `src/audio/statisticsText.js` |

## Major effects

| ID | Feature in Cool Edit Pro | crisp.fm today | Value | Size | Status | Notes |
|---|---|---|---|---|---|---|
| X1 | Click/Pop Eliminator | No dedicated tool. Noise Reduction's Deep Clean (Pro) removes some clicks | High | M | Not started | The server has a `clickRemove` stage, not exposed as an editor tool |
| X2 | Clip Restoration: rebuilds clipped peaks | None | High | M | Not started | |
| X3 | Time stretch and pitch shift | None | Medium | L | Not started | Also a search phrase in `seo-tool-pages.md` |
| X4 | Reverb, delay, chorus, flanger | None | Low | M | Not started | Low priority for narration |
| X5 | VST plugin hosting | None | — | — | Won't do | Not practical in a browser |

## Where crisp.fm is ahead

Non-destructive editing; LUFS and true-peak targets; AI noise reduction and dereverb; de-essing, plosive control, voice leveling and modeled compressors; before/after share links.

## Sources

The crisp.fm side was read from the code. The Cool Edit side comes from the manual and reviews; the manual was searched for the features listed, not read end to end.

- [Cool Edit Pro 2 manual, full text (Internet Archive)](https://archive.org/details/cool-edit-pro-2-manual). Statistics is on pages 205–207
- [Cool Edit Pro 2 manual (Scribd)](https://www.scribd.com/document/52610880/Cool-Edit-Pro-2-Manual)
- [Cool Edit Pro 2 manual (PDFCoffee)](https://pdfcoffee.com/cool-edit-pro-2-manual-pdf-free.html)
- [Cool Edit Pro 1.2 addendum](https://www.inventati.org/akusmatik/base/tutorials/manual/cep12add.pdf)
- [zZounds listing for version 2](https://www.zzounds.com/item--THKSYNCP1)
- [Audition 1 manual (ManualsLib)](https://www.manualslib.com/manual/233438/Adobe-22011292-Audition.html)
- [KVR forum on marquee selection](https://www.kvraudio.com/forum/viewtopic.php?t=69343&start=15)
- [Cool Edit 96 review (RAP)](https://rapmag.com/a/98/sep98/cool-edit-96-review)
- [Adobe Audition (Wikipedia)](https://en.wikipedia.org/wiki/Adobe_Audition)

**Review fixes for Markers, Beat Slicer and Remove Silences (December 2026).** Nine findings from the PR review. Remove Silences: a selection Hear made is not scanned as a region (`isHeardSelection`; the scan covers what the result on screen covered); the silence result is its own record (`silenceScan`), so a phrase scan in Markers no longer blanks it; the Maximum silence field keeps its own text and only a real number reaches the setting. Waveform: a range held by its span cannot be dragged out to delete (only a handle can) and goes back when carried out of the lane; a second finger ends a touch marker drag uncommitted. Beat Slicer: "up to date" now asks the commit itself (`sliceRangesWouldChange`, the same placement and rule run dry) instead of matching times within 25 ms, so zero-crossing snaps and slices matching imported ranges read right; a failed preview scan leaves Re-slice enabled; re-slicing a selection clips old slices that straddle its edge, so nothing overlaps.

**Copilot review fixes (December 2026).** Remove Silences: anything over Threshold ends a silence (`validMs` 0, was 25 — a 10 ms hit in a pause was cut); a setting changed during the first Find re-finds. Beat Slicer: the commit scan has its own worker owner; Play keeps the region selected before it; a one-slice result replaces old slices; the dashed lines are the cuts a slice would make (`slicerPreview.cuts`), not every hit; an in-flight preview is stale the moment a setting moves; a name follows its hit when the old slice straddled the span. Markers: a range moved to the end cannot snap past the file; a label row running past the end is matched at its clipped end, so importing twice adds nothing.
