# Markers against Cool Edit Pro: a review of the branch

December 2026, written against `claude/amazing-lamport-ny4e9g` (markers, seams, slice export)
and `docs/cool-edit-pro-gap-analysis.md` rows E1, E2, E3, E6, E14, E15.

**Every Cool Edit claim below was read from the manual**, so none carries the gap doc's `†`.
Source: the Cool Edit Pro 2.0 manual OCR text, which archive.org serves directly at
`https://archive.org/cors/cool-edit-pro-2-manual/cool-edit-pro-2-manual_djvu.txt` —
the `/download/` path 302s to a CDN host this environment does not allow, and `/stream/`
returns the item page, so **use `/cors/`**. Page numbers below are the manual's own.

One value could not be read: the default dB in Auto-Cue's "Signal is below ___ dB" is
OCR'd as garbage. The companion duration (140 ms) and the "valid" pair (−34 dB, 25 ms) are
legible.

---

## 1. The model is the thing to change

**Cool Edit (p. 87):** there is ONE object, a Cue.

> "Cool Edit Pro has four types of Cues. **Each type can be a point or a range.**"
> "A point refers to an exact cursor position within a waveform… A **range** has both a start
> time and an end time… If a Cue is a range, you can drag its beginning and end points to
> different times."

A cue carries `Label`, `Begin`, `End`, `Length`, `Type`, `Desc` (p. 89). The Cue Handle
context menu (p. 89) converts between the two in place: **Make Range** ("The Cue Handle is
split into two handles, one yellow and one blue") and **Make Point** ("the start time of the
range becoming the time for the point Cue").

**Ours:** points only. A slice is *derived* as the span between adjacent markers. `markers.js`
says so in its own header: "Storing regions as well would mean two representations of one
fact."

**That reasoning was wrong, and the branch has already paid for it three times.**
Cool Edit does not store two things. It stores one thing with an optional `end`. An optional
field is not a second representation.

What the derived-span model has cost so far:

1. **The owner already spotted it.** `Crisp.fm To Do List.txt`: *"Split at markers adds split
   points at markers, but labels are tied to markers not split points."* In our model a name on
   a marker names *the span that marker opens* — an indirection with no referent on screen. On
   a range cue the label belongs to the range it names.
2. **`kind: 'gap'` is an invention to patch the gap.** Because a span has no object, "this
   stretch is dead air" had to be smuggled onto the marker that opens it. That is exactly the
   bug found in review: deleting a gap left its opener still flagged, which re-designated the
   *following* audio as dead air and ate it on a second click (10 s → 9 s → 2 s). Cool Edit
   needs no gap flag at all — Auto-Cue marks **the phrases** as ranges, and anything outside a
   range is silence by omission.
3. **Slices must tile the file.** Derived spans cannot overlap, nest, or leave holes. A narrator
   marking three takes in a forty-minute file wants three files, not seven spans minus four
   gaps. Cool Edit is explicit that export acts on ranges: *"At least one of the cues must be a
   cue range in order for the Batch button to be active"* (p. 90).

### Recommendation

Adopt the cue shape. One object, optional end:

```js
// Marker: { id, start, end?, name, note? }
//   end == null  → a point
//   end != null  → a range
```

- `markerSpans()` stops deriving and starts *reading* — ranges are the slices.
- `kind: 'gap'` is **deleted**, along with `performDropGaps`, `toggleGapMarker` and the gap
  veil. "Delete the gaps" becomes "delete everything that is not a range", which is the
  inverse selection and needs no flag.
- `MARKER_EPSILON`, `normalizeMarkers`, the `markersAfter*` edit-following transforms and the
  zero-crossing snap all survive unchanged; a range just transforms both of its ends.
- **Keep `Make Range` / `Make Point` as explicit commands.** They are the owner's line 81
  ("keep 'convert markers to split'") in Cool Edit's own vocabulary, and they are how a user
  gets from "I tapped M twice" to "this is one named take".

This is the one change worth doing before the branch merges. Everything else below is additive.

---

## 2. Markers and split points are different things, and Cool Edit cannot help us here

Cool Edit's cue list is **annotation only**. A cue never cuts the waveform; Cool Edit is a
destructive editor with no segment timeline, so there is nothing to cut. Splitting happens at
export (Batch → Save to Files) or by hand.

We have an EDL. Our seams are **structural** — real segment boundaries. So we have a concept
Cool Edit lacks, and the owner's instinct in line 81 is right and is *ours*, not Cool Edit's:

| Thing | What it is | Cool Edit equivalent |
|---|---|---|
| **Marker** (point) | An annotation at a time | Basic cue, point |
| **Range** | A named span of audio | Basic cue, range |
| **Split point** | A real boundary between segments | *none* |

Keep them distinct in language and on screen. The branch already draws them distinctly —
amber flags in the top gutter for markers, cool blue-white hairlines with a wedge at the foot
for seams — and that should stay. The commands should mirror it:

- **Add marker** (M) — annotation
- **Split at playhead** — structural
- **Convert markers to splits** — the owner's phrase, crossing from one to the other

Do **not** merge the two into one "marker that is also a cut". That was Cool Edit's constraint,
not a design choice.

---

## 3. Language

| Ours today | Cool Edit | Recommend | Why |
|---|---|---|---|
| Markers (panel) | Cue List | **Markers** | "Cue" lost to "Marker" everywhere after 2003 — Audition CC, Reaper, iZotope all say Marker. Our audience is narrators, not Cool Edit veterans. Conform on structure, not on a dead word. |
| — | Make Range / Make Point | **Make Range / Make Point** | Adopt verbatim. Precise, reversible, already the owner's ask. |
| "slice" | range / phrase | **Range** in the UI, `slice` only in code | "Slice" is ours and undefined for a user. |
| Gap marker | *(none)* | **Delete the concept** | See §1. |
| "Split at N markers" | *(none)* | **Convert markers to splits** | Owner's wording; says what it does to the timeline. |
| "Export N slices" | Batch → Save to Files | **Export ranges to files** | "Batch Process Phrases" is a worse name than ours; keep the shape, not the label. |
| "Mark selection edges" | Add (with a selection highlighted) | **Add range from selection** | Cool Edit makes ONE range from a selection (p. 88), not two markers. Ours makes two. Under the new model this falls out correctly. |
| "Snap to zero" | Snap to Zero Crossings | **Snap to zero crossings** | One of five snapping modes — see §5. |

Columns for the list (p. 89): **Label, Begin, End, Length**. Ours shows time + name only.
`Length` is the one a narrator actually scans ("is this take the right length?").

---

## 4. UI

Cool Edit's Cue List is a dockable window with sortable columns and six controls: **Edit Cue
Info, Auto-Play, Add, Del, Merge, Batch** (pp. 89–90). Worth taking, in order of value:

1. **Auto-Play** — "the cue will automatically play whenever the cue is selected in the Cue
   List". For a narrator auditioning takes this is the single most useful control in the
   window, and we already have region playback. Cheap.
2. **Length column** — see above.
3. **Merge** — "combine highlighted entries… into a single, combined cue that spans the
   earliest and latest locations". Natural once ranges exist.
4. **Edit Cue Info** — type an exact Begin/End. We only allow dragging, which cannot hit a
   number a spec gave you.
5. **Multi-select** (Shift/Ctrl) for Del and Merge.

⚠ **Our 280 px rail cannot hold four columns.** Either give Markers a floating window (the
Modula chassis already does docking, headers and a footer) or accept a two-line row. The rail
is the constraint to resolve before copying the Cue List's shape.

Also from the owner's list, with no Cool Edit equivalent and worth doing: **double-click
between two markers to select that span.** Cool Edit has no such gesture; it is a good one.

---

## 5. Adjacent gap-analysis rows

### Bundle with this branch

**E6 (Zero Crossings) and E14 (Snapping) — the half of each that is small.**

Our `snapToZero` is used in exactly one place (`placeMarkerTime`), so it moves markers and
nothing else. Selection edges never snap. That is a dead end dressed as a feature, and its
checkbox sitting inside the Markers panel tells the user it is marker-only.

Cool Edit makes both of these *edit-wide*:

- **Edit > Zero Crossings** (p. 75), six commands on the **selection**: Adjust Selection
  Inward, Adjust Selection Outward, Adjust Left Side to Left, Adjust Left Side to Right,
  Adjust Right Side to Left, Adjust Right Side to Right.
- **Edit > Snapping** (p. 77), five modes: Snap to Cues, Snap to Ruler (Coarse), Snap to Ruler
  (Fine), Snap to Zero Crossings, Snap to Frames (Always).

⚠ **E6's row should be split.** It is sized M with the note "a crossfade has to be added
everywhere the timeline is read". That is true of the *crossfade-at-joins* half and false of
the *zero-crossing selection adjustment* half, which is `snapToZeroCrossing` applied to
`state.selection` and is an afternoon. Split the row so the cheap half is not blocked by the
expensive one.

Recommend now: promote snapping from a marker checkbox to **Snap to markers + Snap to zero
crossings**, applied to selection edges and the playhead, and move the control out of the
Markers panel. Leave the ruler and frame modes.

### Next branch, together

**E2 (Auto-Cue) + E3 (Delete Silence) — one detector, and Cool Edit literally shares the dialog.**

The two features use the *same four fields* (pp. 73 and 76):

> Audio is "silence" when: Signal is below **[—] dB** for more than **140 ms**
> Audio is "valid" when: Signal is above **−34 dB** for more than **25 ms**
> plus a **Find Levels** button that scans and fills the boxes in

This confirms the gap doc's "One silence detector can drive all of them" — in Cool Edit it is
not merely shareable, it is the same contract in two places. Build it once.

Then:
- **E2** `Find Phrases and Mark` — "marking non-silent regions as Basic cues". Range cues, one
  per phrase. This is the owner's "Adding markers automatically" and "Smart split".
- **E2** `Adjust Selection to Phrase` — shrinks the selection past leading/trailing silence.
  Tiny once the detector exists, and useful every day.
- **E3** `Delete Silence`, with its two distinctive params:
  - **Limit Continuous Silence to** — keep *this much* pause rather than removing it all.
    The manual: "a setting of 150 ms or so will leave a more realistic, natural-sounding pause".
  - **Mark Deletions in Cue List** — every removal becomes a cue. This is E3 depending on E1,
    and a reason to land E1's model first.
- **Find Levels** is the sleeper. Suggesting a threshold from the file beats making a narrator
  guess at dB, and we already measure gated RMS and noise floor everywhere.

### Already built, re-point it

**E15 (Splitting).** Our slice export should export **ranges**, not derived spans, per §1.
Two things from Cool Edit's Batch dialog (p. 90) we are missing and the owner asked for:

- **Add silence before / after**, in seconds — the owner's "with leading/trailing silence".
  Note it belongs to the *export*, not to the split.
- **Filename Prefix + Seq. Start** — "Cool Edit Pro automatically adds numbers after the prefix
  (phrase02, phrase03…)". Ours derives the base from the document name with no control. A
  prefix field and a start number are small and are what a narrator needs to produce
  `ch04_01.wav`.

Fades at slice edges — also on the owner's list — have **no Cool Edit equivalent**. Ours to design.

### Not adjacent

**E1** is this branch; its row should move to `In progress` with the branch name.

---

## 6. What not to copy

- **Cue types Basic / Beat / Track / Index** (p. 87). Beat is for music loops; Track and Index
  exist only for burning CDs ("Indexes are markers within a CD track"). All four are dead
  weight for narration. If chapter export ever lands, Track cue is its ancestor — note it and
  move on.
- **"Batch Process Phrases"** as a name.
- **A dockable, sortable, six-button window** at our panel width (§4).
- **"Cue"** as the user-facing noun (§3).

---

## 7. Suggested row edits to `cool-edit-pro-gap-analysis.md`

| ID | Change |
|---|---|
| E1 | `Not started` → `In progress`; note the branch. Add: cue = point **or** range, per manual p. 87 |
| E2 | Note the exact Auto-Cue submenu and the four detector fields (p. 76); depends on the detector, not on E1 |
| E3 | Note `Limit Continuous Silence to` and `Mark Deletions in Cue List` (p. 73); shares E2's detector verbatim |
| E6 | **Split the row**: selection-edge zero-crossing adjustment (S, 6 commands, p. 75) vs crossfade at joins (M). Only the second is large |
| E14 | Name the five snapping modes (p. 77); note our `snapToZero` is a marker-only partial |
| E15 | Note Batch Process Phrases: ranges only, prefix + sequence numbering, add-silence-before/after (p. 90) |
