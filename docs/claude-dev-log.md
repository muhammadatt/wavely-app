# Instant Polish — Development Log (full history)
> This is the full, verbatim development journal previously kept in the root `CLAUDE.md`.
> It has been moved here because the root `CLAUDE.md` is auto-loaded by AI coding agents
> (including GitHub Copilot code review) as repository-wide "agent instructions" on every
> request. At ~360KB this file alone was large enough to exceed Copilot's PR review prompt
> budget, causing `Error: Prompt too big after adding PR context` on every pull request.
>
> The root `CLAUDE.md` now contains a condensed, high-signal summary. This file preserves
> the complete narrative history for anyone who wants the full detail — it is not
> auto-loaded as agent context.

# Instant Polish — CLAUDE.md
> Project intelligence for Claude Code | Last updated: May 2026 | Codebase status: ~60 source files, ~10,000+ lines

---

## What This Project Is

**Instant Polish** is a browser-based audio editor targeting voice actors, audiobook narrators, podcasters, and anyone with an audio file that needs to sound better — no software download, no learning curve.

The core product loop: upload → process → hear the cleaned result in-browser → export (gated by tier).

**Design reference:** The Brain.FM ad (comparison-style marketing, before/after clarity, audience-specific proof points) is a useful visual framing model for marketing assets. The product itself follows a remove.bg model: universal task positioning, audience-specific intelligence delivered through presets.

---

## Usage Modes

The product serves three distinct user types. Architecture decisions must accommodate all three.

**Mode 1 — One-click preset user**
Upload → select preset → master → export. Editing is minimal or absent. The server-side preset chain is the entire product for them.

**Mode 2 — Edit-then-preset user**
Trim/cut/clean up the file first, then run the preset chain on the result. May apply spot operations (e.g. normalize a quiet passage) before mastering. The preset chain is still the final step.

**Mode 3 — Manual power user**
Builds their own processing chain through successive manual operations — noise reduction, normalize, compress applied to selections or the whole file, tweaked to taste. May never use presets, or uses them as a starting point and refines from there.

---

## Workflow Phases

Processing follows a natural two-phase flow:

**Phase 1 — Editorial**
Trim, cut, delete, silence regions, add silence, split. Spot processing (normalize, compress, noise reduce) applied to selections or the whole file. This is where the user shapes and cleans the content.

**Phase 2 — Mastering (server)**
The full preset chain. Produces a compliance-checked, level-matched, export-ready file. This is typically the final step and should be run on the complete, edited file.

**The natural order is: Edit → Master.** Users should not normalize or compress specific passages *after* mastering — doing so can break compliance. However, edge cases exist: a narrator may finish a file, get it mastered, and then need to add a few seconds of room tone or silence a small passage. These post-master touch-ups are level-neutral or near-neutral and should be supported without forcing a full re-master. The export UI should always display current compliance status (pass/fail) so the state of the file is self-evident — no lecturing, just clear signal.

---

## Architecture Overview

### Hybrid Client/Server Processing

Processing is split between client and server based on operation type. This is not a clean "everything server-side" model.

| Operation | Where | Rationale |
|---|---|---|
| Trim, cut, delete, silence, split | Client | Pure segment manipulation — no audio data touched |
| Normalize | Client | Linear operation, expected to feel instant. Quality gap vs. server is acceptable for spot work |
| Compression | Client | Interactive parameter tweaking expects immediacy. Two emulations — OptoSmooth (LA-2A opto) and FET Punch (1176 FET) — each a kernel run in an AudioWorklet for preview and in an OfflineAudioContext for apply, so the two are sample-identical. Both run their gain cell and saturator 4x oversampled (`src/audio/dsp/oversample.js`); detector and ballistics stay at base rate. Each reports 50 samples of latency, which the apply path compensates |
| Scheps Parallel | Client | A composite: two fitted Pultec stages around the existing OptoSmooth kernel, blended against a delay-compensated dry path. One worklet node, so the blend's alignment and the preview/apply equivalence are both structural rather than wiring the caller has to get right |
| Manual EQ and VoiceRx | Client | Two separate plugins, each a biquad cascade cheap enough to run live — the whole usability argument depends on hearing the change while moving the control. VoiceRx's analysis is a client port of Stage 3a — measurement-driven, so it needs no corpus, no reference curve and no preset |
| Noise reduction | Server (DeepFilterNet3) | Quality gap vs. RNNoise is significant and user-visible. Modal wait is normal for this operation |
| Full preset chain | Server | Always server-side |

**Why not route normalize and compress through the server too:** Users expect these to feel fast — a 10-second wait to normalize a 30-second selection would feel broken even with a progress modal. The quality delta between client-side and server-side normalize/compress is acceptable for spot editing. For Mode 1/2 users, the preset chain re-applies these operations at the end anyway with full compliance targeting.

**Why noise reduction must be server-side:** RNNoise (the client-side alternative) produces meaningfully worse results than DeepFilterNet3. For a product positioning on audio quality, shipping an inferior NR path for spot edits is not acceptable. The processing modal pattern normalizes the wait — every major audio tool works this way for NR.

### Full Preset Chain — Server Request Shape

```json
{
  "file": "<uploaded audio>",
  "preset": "acx_audiobook",
  "output_profile": "acx"
}
```

**Server response (preset chain):**
- Processed audio blob (WAV or MP3 per tier/preset)
- Processing report JSON (measurements, ACX certification if applicable, quality advisory flags)
- Waveform peak data JSON (~1000 points for canvas rendering)

The audio the user hears in-browser after mastering is **identical** to the download. There is no separate preview quality.

### Async Job Architecture

The server uses a job-based async model to avoid proxy timeouts on long-running operations (Cloudflare 524 at ~100s):

- `POST /api/process` returns `202 Accepted` immediately with a `jobId`
- Client polls `GET /api/jobs/:jobId` every 3 seconds until status is `complete` or `failed`
- `GET /api/jobs/:jobId/download` streams the processed file
- Jobs are held in-memory; they expire after 1 hour. A server restart loses in-progress jobs.
- Rate limit: 30 requests per 15-minute window per IP

**This is the only submission model for preset chain processing.** Do not add a synchronous path — even short files can take 30+ seconds once dereverberation and source separation are in the chain.

### Non-Destructive Editing Model

Original audio data is never modified until export. All edits are segment pointer manipulations (EDL model). Source buffers are immutable. Processing — both client-side and server-side — produces new buffers into the pool.

Key data structures: `Segment`, `SilenceSegment`, `Timeline` (ordered segment array), `EditorState`. See Wavely spec for full definitions.

---

## Preset + Output Profile Architecture

These are **independent** selections. A preset governs the character of processing. An output profile governs the loudness target, peak ceiling, and measurement method, and determines whether ACX certification runs.

### Presets (four at launch)

| Preset ID | Display Name | Audience | Channel Output |
|---|---|---|---|
| `acx_audiobook` | ACX Audiobook | Audiobook narrators | Mono |
| `podcast_ready` | Podcast Ready | Podcast hosts | Preserve original |
| `general_clean` | General Clean | Everyone else (default) | Preserve original |
| `noise_eraser` | Noise Eraser | Severely noisy recordings where standard processing has failed | Mono |

**Default preset:** `general_clean` — or `acx_audiobook` if the user has previously selected it.

### Output Profiles (three)

Output profiles are loudness targets, not compliance standards. They govern what the processing chain tries to achieve — they do not imply certification.

| Profile ID | Display Name | Normalization Target | Peak Ceiling | Measurement |
|---|---|---|---|---|
| `acx` | ACX Audiobook | -20 dBFS RMS | -3 dBFS | Unweighted RMS, full-file ungated (ACX standard) |
| `podcast` | Podcast / Streaming | -16 LUFS integrated | -1 dBFS | K-weighted LUFS (EBU R128) |
| `broadcast` | Broadcast | -23 LUFS integrated | -1 dBFS | K-weighted LUFS (EBU R128) |

### Default Pairings

| Preset | Default Output Profile |
|---|---|
| `acx_audiobook` | `acx` (locked) |
| `podcast_ready` | `podcast` |
| `general_clean` | `podcast` |
| `noise_eraser` | `podcast` |

**When output profile overrides preset:** the output profile wins on normalization target and peak ceiling. Example: `podcast_ready` + `acx` output profile → file processed with podcast character at ACX loudness levels.

**UI rule:** For `acx_audiobook`, hide/lock the output profile selector to `acx`. There is no meaningful reason to process an audiobook without targeting ACX levels, and surfacing the choice adds confusion.

**UI rule:** For `noise_eraser` with `acx` output profile, surface a warning: "ACX compliance is not recommended for Noise Eraser output. Separation artifacts may cause ACX human review rejection even if measurements pass."

---

## Processing Pipeline Architecture

The pipeline is **fully config-driven**. There is no hardcoded stage ordering. Each preset declares its own `stages` array in `src/audio/presets.js`, and the pipeline runner in `server/pipeline/index.js` executes those stages sequentially via a stage registry. This means:

- Adding or reordering stages for a preset is a data change in `presets.js` only — no changes to the runner
- Stages can carry inline config: `{ noiseReduce: { model: "rnnoise" } }` overrides that stage's defaults for that one call
- The same stage function can appear multiple times in a preset's chain (e.g. `noiseReduce` called twice with different models, `compression` called in multiple passes)
- Stage results accumulate in `ctx.results`; absent stages produce no orphaned keys in the report JSON
- There is no separate "Noise Eraser pipeline" — `noise_eraser` is a preset with its own `stages` array, executed by the same runner as every other preset

**Source of truth:** `src/audio/presets.js` — all preset and output profile definitions live here. The server re-exports from `server/presets.js`.

### Available Stages (stage registry in `server/pipeline/stages.js`)

**Pre-processing & measurement:** `decode`, `monoMixdown`, `measureBefore`, `measureAfter`, `peakNormalize`, `analyzeFramesRaw`, `remeasureFramesPostNr`

**Noise & tonal:** `humDetect`, `hpf`, `noiseReduce` (DF3 / RNNoise / DTLN switchable per call), `spectralSubtraction`, `clickRemove`, `dereverb`

**Voice enhancement:** `correctiveEQ`, `referenceEQ`, `airBoost`, `clipGainDeEss`, `deEss`, `resonanceSuppressor`, `breathReduce`, `vocalExpander`

**Dynamics:** `compress` (multi-pass, crest-factor driven), `parallelCompress`, `autoLevel`, `vadGate`

**Separation & extension (Noise Eraser):** `tonalPretreatment`, `separateVocals` (Demucs or ConvTasNet), `separationValidation`, `bandwidthExtension` (AP-BWE or LavaSR)

**ClearerVoice path:** `clearerVoiceEnhance` (mossformer2_48k or frcrn_16k)

**Special effects:** `harmonicExciter`, `vocalSaturation`, `roomPresence`

**Output & reporting:** `normalize`, `truePeakLimit`, `acxCertification`, `qualityAdvisory`, `encode`, `extractPeaks`, `roomTonePad`

### Key Processing Notes

**Frame analysis (`analyzeFramesRaw` / `remeasureFramesPostNr`):**
- Establishes the canonical noise floor measurement used by all downstream stages
- Runs multiple times per preset to refresh metrics after heavy processing passes
- Noise floor from this analysis drives silence exclusion thresholds, NR skip conditions, and ACX compliance checks

**Noise Reduction (`noiseReduce`):**
- Model is switchable per call: `df3` (DeepFilterNet3), `rnnoise`, or `dtln`
- `acx_audiobook` runs DF3 then RNNoise in sequence; `noise_eraser` runs DF3 before separation
- `skipBelowDb` option skips the call entirely if the measured noise floor is already below the given threshold
- **Never force a pass.** If noise floor can't reach -60 dBFS without artifact risk, report failure. Do not over-process.
- Noise floor enforcement only applies when `output_profile = acx`. For other profiles, reduction is applied for quality only.

**Compression (`compress`):**
- Crest-factor driven, not fixed-ratio. `targetCrestFactorDb` sets the target; the compressor adjusts ratio dynamically up to `maxRatio`.
- Most presets run 2–3 serial compression passes with decreasing target crest factors
- Followed by `parallelCompress` (wet/dry blend with VAD gate and integrated clip-gain de-esser)

**Vocal Expander (`vocalExpander`):**
- Frequency-selective silence-floor attenuator. Not a gate — soft-ratio, band-weighted, calibrated per file.
- Detection band: 80–800 Hz. Attenuation softened above 800 Hz via `highFreqDepth` to preserve consonants.
- Threshold set from post-compression silence P90 + headroom offset; skipped if already below -72 dBFS.
- Emits a `vocal_expander` key in the report; raises `over_expansion` advisory flag when it reaches into quiet speech.

**Auto Leveler (`autoLevel`):**
- VAD-gated gain riding — reduces level variance across voiced segments before final normalization.
- Must not run after `normalize` — gain riding post-normalization breaks compliance targets.

**Normalization & reporting:**
- `normalize`: `acx` output profile → ungated full-file unweighted RMS (FFmpeg `volumedetect`) — matches ACX's own measurement method. `podcast`/`broadcast` → K-weighted integrated LUFS (EBU R128) with pipeline silence exclusion (`noise_floor + 6 dB`) for elevated-room-tone recordings.
- `acxCertification`: runs for all presets when `output_profile = acx`. Six-point deterministic pass/fail. The `acx_certification` key is **absent** (not null) from the JSON for other output profiles.
- `qualityAdvisory`: runs for all presets and output profiles. Probabilistic flags (`info` / `review`), no aggregate score, each with a "Mark as reviewed" checkbox.

See `docs/instant_polish_compliance_model_v2.md` for full flag definitions, JSON structure, and UI model.

### Preset Character Distinctions (do not converge)

- **ACX Audiobook:** Clean, transparent, controlled dynamics. Highest priority on noise reduction quality and artifact-free output. Conservative compression. Dual NR pass (DF3 → RNNoise).
- **Podcast Ready:** Punchy, intimate, compressed. More aggressive EQ. LUFS target (not RMS). Stereo preserved for dual-host. Vocal saturation + room presence added for character.
- **General Clean:** Pragmatic. Uses ClearerVoice enhancement for broad-band cleanup. More aggressive de-esser. No strong tonal character.
- **Noise Eraser:** Voice extraction, not noise reduction. Prioritizes noise removal over voice transparency. Uses Demucs source separation. Output may have a "dry booth" quality.

---

## ACX Certification and Quality Advisory — Key Rules

**ACX certification is the only formal certification standard.** Podcast and broadcast loudness targets are norms, not standards. Streaming platforms normalize on playback — there is no external body to certify against. Do not present pass/fail framing for `podcast` or `broadcast` output profiles.

**The tool certifies technical compliance. It does not certify ACX acceptance.** ACX also applies a human quality review. The quality advisory flag system addresses this separately.

**Advisory flags are not failures.** A technically certified file with advisory flags is valid and submittable. Flags inform the user's review decision — they do not gate the download or export.

Full specification: `docs/instant_polish_compliance_model_v2.md`.

---

## ACX-Specific Features

These apply only to the `acx_audiobook` preset:

- **Room tone padding:** Stage `roomTonePad` is implemented and available in the stage registry — auto-detect and pad head (0.75 s) and tail (2 s) using actual room tone from the file's quietest silence segment. Not digital silence. Currently not included in the `acx_audiobook` stages array.
- **ACX compliance report:** ✓ Implemented — Per-file six-point technical certification + quality advisory flags. `acxCertification` runs for all presets when `output_profile = acx`.
- **Plosive and breath detection:** ✓ Implemented — Surfaces as quality advisory flags for manual review before ACX submission.
- **Batch processing (Creator tier gate):** ✗ Not yet implemented — Multi-phase: batch analysis → per-file processing → cross-chapter consistency pass. Consistency pass aligns RMS (< 1 dB deviation from batch median) and spectral centroid (< 15% deviation) across chapters. This is the **primary value prop for narrators**. Planned for Sprint 5.

**The cross-chapter consistency problem is the highest-value unsolved pain in ACX narration.** Single-file tools don't address it. Instant Polish batch mode will. This is not yet built.

---

## Implementation Status

### Complete (as of May 2026)

**Frontend:**
- Vue 3 (Composition API) production app — not a PoC
- Non-destructive timeline editor: trim, cut, delete, silence, split, fade, volume, copy/paste
- Undo/redo stack (50-item cap). **Each entry carries the name of the operation that created it**, and undo/redo announce it ("Undid cut", "Redid normalization") on the same toast every edit already uses — undo was the one step in the loop with no feedback, so the only way to tell a no-op undo from a working one was to look at the waveform. The label travels with the state onto the redo stack, so redo names the same operation. Unlabelled entries fall back to a bare "Undone" rather than inventing a name. **The label is used verbatim and is therefore authored in reading form** — lower case for ordinary operations, its own case for anything opening with a name ("VoiceRx", "Scheps Parallel"). A rule deriving that from the label shipped first and was wrong on three of nine real labels ("voiceRx", "airBoost", "scheps Parallel"); it cannot be made right, because "Scheps" and "Silence" are the same shape. Pinned in `test/ui/undoHistory.test.js`.
- **Save / Save As write the file back to disk, and the first Save is always a Save As.** Edits used to exist only until an export, so the loop had no "keep what I have and carry on" step. `Save` (Ctrl+S) renders the timeline and writes it over a destination the user has already named, via the File System Access API; `Save As` (Ctrl+Shift+S) picks that destination. **A handle is only ever taken from a *save* picker, never from an open picker or a drop** — this app encodes 16-bit WAV only, so a Ctrl+S that silently inherited the source file's handle would overwrite a 24-bit master with a reduced-depth render of itself. That is why the first Save on any document prompts, whatever route the file arrived by. Handles are also deliberately **not** persisted to IndexedDB: a document does not survive a reload (buffers are in memory), so a restored write target would have nothing left to write.
- **Dirtiness is a revision comparison, not "has any undo history".** The old test (`undo.length > 0`) could only ever go one way, so a file stayed "edited" forever and the close guard nagged about work already on disk. Each document carries a `revision`, bumped on every mutation, and a `savedRevision`; **the revision travels on each history entry**, so undoing back to the state that was last saved reports clean again and redoing re-dirties. Stack depth cannot do that — the 50-entry cap shifts the bottom off. Same predicate drives the tab marker, the Save button's dot, the close confirmation and the `beforeunload` guard, so the four cannot disagree. Pinned in `test/ui/fileSave.test.js`.
- **Where there is no write API (Firefox, Safari), Save falls back to a download** — same bytes through the same render, just via the download folder. A dead button on two of three browsers is worse than an inelegant one.
- Waveform visualization (Canvas 2D, peak caching, device pixel ratio support)
- **A selection needs 4 px of travel before it exists.** Reported as accidental selections from ordinary clicks in the waveform, and the cause is that a click is never perfectly still — a couple of pixels between mousedown and mouseup was enough to leave a sliver of selection behind, and everything downstream then acts on the sliver: Space plays it instead of the file, the effect windows apply to it, and the trim operations light up. The threshold latches, so dragging out a selection and pulling back to a two-pixel one is still a selection; only the opening move decides. `SELECTION_DRAG_THRESHOLD_PX` in `WaveformArea.vue`.
- **A selection's edges are draggable.** A selection that can only be made in one gesture has to be remade from scratch every time it lands a few pixels off, which at any working zoom is most times. Grabbing an edge within 6 px anchors the drag on the *opposite* edge, so from mousedown on the gesture is identical to making a selection — including dragging one edge clean past the other, which `setSelection` normalises rather than inverting. Two deliberate differences from the create gesture: **the 4 px threshold does not apply** (there is no sliver to protect against when the selection already exists, and a 3 px nudge of a boundary is the common case), and **the playhead does not move** — trimming a boundary is not seeking. The cursor turns to `ew-resize` on hover, because a hit target with nothing to say it is one is discoverable only by accident. When both edges are inside the hit radius — a short selection, or a zoomed-out one — the nearer wins, ties to the end. Geometry is in `src/audio/selectionDrag.js` rather than the component so the numbers that decide the feel can be tested without a canvas; pinned in `test/ui/selectionDrag.test.js`.
- Playback with A/B before/after comparison
- **Looping is scheduled on the audio clock, not restarted from an animation frame.** Reported as latency when a loop restarts, and it was: the frame that noticed the end fired up to one refresh interval *after* it, then started nodes at `currentTime`, which the render quantum rounds up again. Measured against a frame-stepped fake context, the old path put **8.4–15.4 ms of silence (mean 13.0) at every seam** — and that is a floor, since it models neither the quantum nor real rAF jitter. The next pass is now booked 150 ms ahead at the exact context time the current one ends, so the seam is sample-accurate by construction and the animation frame only moves the playhead. `test/ui/playbackLoop.test.js` measures the gap from the scheduled start times rather than leaving it to the ear — the seam is the kind of defect that is obvious in a room and invisible on a stopwatch, which is why it went unmeasured.
  - **A repeat starts at the loop region, not where the first pass started.** Playing a whole file from the middle loops back to the top; playing a selection loops the selection. That was the old behaviour too and it is easy to lose when the restart moves into the engine.
  - **Moving the selection moves the loop, live.** Reported from use: dragging a selection edge under a running loop kept looping the old region until playback was restarted, which makes auditioning a boundary by ear a stop/adjust/start cycle per attempt — most of what the draggable edges are for. `setPlaybackRegion` re-scopes the sounding transport against the same audio clock the seam uses, so a region change is no more of a gap than a repeat is: **an end moved later schedules only the tail past the old end, joined at the old end's context time**; an end moved earlier stops the sounding nodes at the new end instead of the old; a repeat already booked into the lookahead window is cancelled and rebooked against the new region. A moved *start* needs none of that — it is where the next repeat begins, so it lands at the seam like any other loop bookkeeping. **One case jumps, and only one**: an end dragged behind the play position leaves nothing of the pass to play out, so a looping transport wraps immediately and a non-looping one ends — the alternative is playing audio the user has just excluded. A drag is a stream of these calls rather than one, so the shrink-then-extend path is pinned too: each shrink stops the sounding node early, and the extension has to pick up at exactly that instant or the drag leaves a hole mid-region. **Clearing the selection is deliberately not a region change** — it happens on every click in the waveform, and re-scoping playback on a stray click is worse than letting the loop run on.
  - **The de-esser's envelope needed `stopTransport(when)` to make this work.** It stopped its modulator immediately, so booking the next pass ahead of the seam would have cut the tail off the pass still sounding. It now stops the outgoing one *at* the seam, with the `onended` handler guarded on node identity so the outgoing one cannot clear `running` for the pass that replaced it. Its meter is re-anchored on a shorter 60 ms lead for the same reason — re-anchoring points the meter at a pass that has not started, and that window is kept under two animation frames.
- Preset panel (4 presets) + output profile panel (3 profiles) with dynamic UI rules
- Processing report panel (measurements, ACX certification, advisory flags)
- **OPTOSMOOTH'S TUBE DRIVE KNOB IS GONE: THE OUTPUT STAGE IS FIXED AND DRIVEN BY LEVEL, WHICH IS WHAT THE HARDWARE DOES.** An LA-2A has no saturation control — the T4 cell attenuates, the Gain knob feeds a 12AX7 makeup amplifier, and how hard those valves are pushed is a consequence of the level reaching them. A knob scaling the curve's drive was really moving **the level at which the stage saturates**, which is a property of the valve and its supply.
  - **The mechanism was already half there and is now the whole of it**: makeup is applied BEFORE the shaper, as on the unit, so Gain drives the valves. Measured THD through the tube stage alone (`cellMod: 0`) — by **input level** (gain 0): **0.030 / 0.077 / 0.148 / 0.297 / 0.638 / 1.342 %** at −40 / −24 / −18 / −12 / −6 / −1 dBFS; by **Gain** at a fixed −18 dBFS input: **0.148 / 0.297 / 0.638 / 1.581 / 4.571 %** at 0 / +6 / +12 / +18 / +24 dB; and by **Peak Reduction** at a fixed +12 dB of Gain: **1.581 → 0.798 → 0.171 → 0.113 %** across PR 0 / 40 / 70 / 90 — more compression is LESS valve saturation, because the cell backs the level off before the valves see it.
  - **⚠ THAT LAST ROW WAS RECORDED HERE AS "the hardware behaviour" AND IS THE OPPOSITE OF IT.** It is a correct consequence of an OUTPUT-STAGE nonlinearity, which is the wrong place — see the paper below. With the cell modulation that now ships, the same sweep runs **1.581 / 1.478 / 2.043 / 2.094 %**, rising. The valve figures above are still true of the valves and are what `test/dsp/la2aTube.test.js` pins at `cellMod: 0`.
  - **⚠ AND EVERY THD FIGURE IN THIS SECTION DATED BEFORE THE CELL MODULATION IS ~0.31 % TOO HIGH, FROM SPECTRAL LEAKAGE IN THE TEST'S OWN DFT.** The probe was 220 Hz against SR 48000 — 218.18 samples per cycle — so no whole-sample window is a whole number of cycles and the fundamental leaked into every harmonic bin. Invisible while the tube stage sat well above the floor; it became the ENTIRE measurement at the quiet end once the drive was recalibrated (−40 dBFS read 0.31 % against a true 0.03 %, and the level sweep appeared to span 5× rather than 44×). The probe is **200 Hz**, an exact divisor, and every figure above is re-measured through it.
  - **⚗ THE STATIC CURVE, MEASURED: RATIO FIXED AT 3:1, KNEE 20 dB -> 5 dB.** A three-parameter soft-knee model fitted to the reference ramps, rms **0.017-0.078 dB**: LALA at knobs 60/75/90 gives ratio **1.98 / 1.98 / 2.00 : 1** with knee **1.0 / 1.0 / 2.0 dB**; CLA-2A at 60/75 gives **4.08 / 3.92 : 1** with knee **6.5 / 5.0 dB**. Two findings. **(1) BOTH HOLD THEIR RATIO FIXED ACROSS THE KNOB** — ours was the only one of the three that drifted (3:1 -> 4:1 with drive), so the drift is now gone. 3:1 is the documented compress-mode figure and sits between two emulations that disagree by 2x, neither of which is hardware. **(2) THE KNEE WAS THE BIGGER ERROR.** The references bracket it at 1-6.5 dB against our 20 — three to twenty times too wide, and most of why our delivered slope on program came out at two thirds of our own static curve: at moderate drive the operating point never left the knee, so the ratio above it never applied. 5 dB is a choice inside the measured band, not a fit, because the references disagree by 6x on it too. ⚠ LIMIT mode is untouched and still unmeasured — every capture is compress mode.
  - **⚠ THE KNEE AND THE TAPER ARE COUPLED, AND THE COUPLING BIT IMMEDIATELY.** The taper is fitted to T1 = O1 − drive(knob), where O1 is the overshoot at which OUR curve reaches 1 dB — a property of the knee. Narrowing the knee moved O1 from **0.83 to 4.56 dB** and put the just-committed taper **3.58 dB** off the reference. Re-fitted: **`SC_DRIVE_MAX_DB` 23.55 -> 26.93**, span essentially unchanged (50.36 -> **49.89**, the knob law's own slope), taper still exactly 1. LALA now tracks to **0.09 dB at every knob**. Recorded on the constant: change the knee, re-run the taper.
  - **⚠ AND THE CREST PROBLEM BARELY MOVED, WHICH IS THE EXPECTED RESULT.** Crest change vs dry at 2/4/6/8 dB of gain reduction went **-0.92/+2.69/+5.26/+7.31 -> -0.37/+2.95/+5.01/+6.68**, and the delivered slope 0.401 -> 0.457 against a reference 0.651. The static curve is now measured rather than invented, which was the point; it was never the thing making the compressor expand crest. That remains the ballistics, and the attack in particular.
  - **⚠ A SWALLOWED `--` LOOKS EXACTLY LIKE "NO FLAG WAS PASSED", AND THE SCRIPT THEN BLAMED THE USER FOR IT.** On Windows `npm run la2a:ballistics -- --stimulus` can reach the script with an **empty argv** — PowerShell and some npm/shell combinations eat the separator — so it fell through to capture-fitting and printed *"No captures. Run with --stimulus first"* at someone who had just run exactly that. **Every mode now has its own npm script with the flag baked in** (`la2a:stimulus`, `la2a:selftest`, `la2a:detector`, `la2a:taper`, `la2a:taper:selftest`), so nothing depends on `--` forwarding; the repo already had the pattern in `robustness:real`. Both fall-through messages now also detect an empty argv and say so, because a diagnostic that accuses the user of not doing the thing they did is worse than no diagnostic.
  - **⚗⚗ THE WAVES DEMO MUTE IS A TIMER, NOT RANDOM DAMAGE — SO THE STIMULUS NOW DODGES IT, AND THE LOST EVENTS COME BACK.** The demo silences 1 s in every 20, and it had been costing real measurements: the CLA-2A frequency capture lost **both** its 400 Hz and 3 kHz probes — exactly the pair that decides whether the side-chain carries a real HF emphasis — and the retrigger capture lost two of its five gaps. Measured across **nine captures from three sessions at five knob settings, file lengths 98–162 s**, the pattern is identical every time: **first mute at 20.01 s, then every 20.00 s, lasting 0.99 s.** Edges are sharp — last clean sample 19.99, dead by 20.01, dead until 20.99, clean again at 21.01 — so a 0.1 s guard each side is generous, leaving an **18.80 s clean window**.
  - **THE SHIFT COMES OUT OF THE REST BETWEEN EVENTS AND NEVER FROM INSIDE ONE**, which is what makes it free: the rest exists to let the cell go dark and only ever gets longer, so no measured quantity moves. ⚠ **The retrigger's condition→gap→test group is scheduled as ONE span**, because the gap IS the measurement and nothing may be inserted into it. Selftest output is identical to a hundredth of a dB on the new timings, which is the check that the reschedule changed nothing.
  - **⚠ IT ONLY WORKS BECAUSE EVERY SPAN FITS, AND THE GUARD FOR THAT HUNG BEFORE IT FAILED.** The longest protected span is the 10 s burst at 18.00 s against the 18.80 s window — **0.8 s of slack**. Testing the overflow by bumping the burst to 12 s did not raise the assertion, it **spun forever**: pushing past a mute is only progress if the span then fits before the NEXT one, so for an over-long span every push lands on another mute and the search chases `t` indefinitely. `scheduleClear` now rejects `span > CLEAN_WINDOW_S` up front. **The bug existed only because the infeasible case was tested rather than assumed.**
  - **⚠ `ramp.wav` IS BYTE-IDENTICAL AND ITS CAPTURES ALL STILL STAND** — a continuous sweep cannot dodge a periodic mute, and does not need to, since muted samples are excluded by the fit. So the taper, the ratio and the knee, which were all fitted from the ten committed ramp captures, are untouched. Only `bursts` / `retrigger` / `frequency` / `staircase` need re-rendering.
  - **⚗ THE LALA ANOMALY HAS A LIKELY CAUSE — ITS EMPHASIS CONTROL — AND THE EVIDENCE SUPPORTS IT. `npm run la2a:emphasis` added to settle it, and to fit the two side-chain constants that rest on nothing.** ⚠ **LALA's frequency take was NOT at its own ramp take's settings**: its ramp at knob 60 predicts **2.33 dB** of reduction at −18 dBFS and its frequency capture measures **4.81 dB** at the same probe and level. The method is not to blame — the identical comparison on our own kernel agrees to **0.01 dB** (ramp predicts 8.66, step measures 8.67), so there is no ramp-vs-step bias to hide behind.
  - **AND LALA'S TILT LANDS EXACTLY WHERE A PARTIALLY-ENGAGED EMPHASIS WOULD PUT IT.** Sweeping our own R37 across a synthetic capture of the same stimulus, detector-level tilt at 3 kHz vs 100 Hz: **r37 0 → +8.98 dB, 25 → +6.81, 50 → +4.59, 75 → +2.40, 100 (flat) → +0.27**. LALA measures **+5.00**, i.e. between our r37 25 and 50 — *not* flat. So its +5 dB is most likely the control engaged, not a property of the unit, which is what the sweep will confirm or kill.
  - **⚠⚠ AND THE SUSPECT WAS WRONG — LALA'S `HF` KNOB CANNOT DO IT, BECAUSE IT ONLY CUTS.** LALA's controls are **HPF 20–500 Hz, MF 0.5–10 kHz, MG −6..+6 dB, HF −10..0 dB (0 = FLAT)**; CLA-2A has **HI FREQ 0–100 (100 = FLAT)**. A knob that runs −10 dB to flat can only make the side-chain LESS sensitive to highs, i.e. drive the tilt NEGATIVE. It cannot produce LALA's **+5 dB** rise at 3 kHz. Caught before any captures were spent on it. ⚠ **The correct mapping**: CLA-2A's HI FREQ is the direct analogue of our R37 (same convention, 100 = flat); LALA's closest analogue is **HPF**, which also removes lows from the detector; LALA's HF is the opposite control.
  - **THE REMAINING CANDIDATE IS A SIDE-CHAIN MID BOOST, AND IT FITS THE SHAPE.** `MG` up to **+6 dB** centred by `MF` anywhere from 0.5 to 10 kHz would put a bump exactly where the measurement finds one — a modest rise to 1 kHz and a jump at 3 kHz — and +6 dB is the right size for a +5.00 dB detector tilt. Recorded as a candidate to test, not a conclusion; the last two guesses at this were both wrong.
  - **⚗⚗⚗ THE WAVES CLA-2A HAS A REAL OUTPUT STAGE — THE FIRST REFERENCE THAT DOES — AND IT FALSIFIES `tanh`.** Level sweep at Peak Reduction 0, Gain 0, noise floor **−175.1 dBFS**. H2 runs **−78.8 → −48.6 dBc** from −40 to −1 dBFS and H3 **−83.8 → −58.0**, where LAEA gave nothing but the numerical floor. The protocol is finally pointed at something that answers it.
  - **⚠ LEDGER ROW 6 (THE CURVE SHAPE) WAS 'AT ONE OPERATING POINT NOTHING DISTINGUISHES `tanh` FROM ANY OTHER ODD SHAPER'. EIGHT LEVELS DISTINGUISH IT, AND IT LOSES.** Fitted to the measured **H2 alone** a tanh does well — drive **2.39**, bias **0.0087**, **rms 0.87 dB** over 39 dB, reproducing even the flattening (measured slope **0.88 dB/dB** low, **0.50** near clip, against the model's flat 1.00). But that same fit puts **H3 at −14.9 dBc where the unit measures −58.0** — 43 dB of distortion that is not there. Fitted to **H2 AND H3 together** the best a biased tanh manages is **rms 12.45 dB**. That is a falsification, not a fit.
  - **THE REASON IS STRUCTURAL, NOT A BAD SEARCH.** The unit is **even-dominant at every level** — H3−H2 runs **−5.0 / −5.1 / −5.4 / −5.8 / −6.6 / −7.9 / −8.7 / −9.4 dB** — and both harmonics grow slowly. A tanh is an ODD function: its H3 is intrinsic and goes as level², while its H2 exists only through the bias. Forcing H2 up needs drive, and drive drags H3 up with it, so it cannot hold H3 *below* H2.
  - **⚠ NOT ACTED ON, DELIBERATELY.** This is one plugin; its output stage may be Waves' invention rather than the hardware's; and the paper (six hardware units, at 6 dB of reduction) says the distortion there is **odd and belongs to the CELL**. Both can hold — valves even at rest, cell odd under compression. ⚠ **Refitting to H2 alone would be actively worse**: drive 2.39 is 10× ours and would add 43 dB of H3 the reference does not have. What IS settled is that `tanh` cannot be the valve curve while the odd content is left to the cell.
  - **⚗ AND ROW 3 (H2 VERSUS FREQUENCY) IS ANSWERED, FAVOURABLY.** The −6 dBFS sweep returns **−49.1 / −50.1 / −50.6 / −50.7 / −50.6 / −50.2 / −48.1 dBc** at 50 / 100 / 200 / 500 / 1000 / 2000 / 5000 Hz — flat to **±0.5 dB** across 100–2000 Hz with a mild **1.5 and 2.5 dB** rise at the extremes, inside the level sweep's own scatter. **The memoryless assumption survives**, though the U-shape is real and a memoryless curve cannot make one.
  - **⚠ AND AT NOMINAL WE ARE ALREADY CLOSE, WHICH LOCATES THE PROBLEM PRECISELY.** At −18 dBFS, H2 model **−60.9** against measured **−58.5** — 2.4 dB, as it should be, since that anchor was fitted to the paper. **Every failure above is in the SHAPE, not the anchor**: the slope, and H3.
  - **⚗ THE TUBE TONES ARE NOW A ONE-BOUNCE, MUTE-SCHEDULED FILE PLUS A SPLITTER.** Each tone is only 3 s and the first demo mute lands at 20.01 s, so a tone bounced alone can never be hit — **the trap is the workflow anyone would actually use**, dropping all sixteen on one timeline and bouncing once. `concat_gain0_pr0.wav` (73.6 s) carries the 8 level tones, the 7 frequency tones and the noise-floor slot, each placed inside a clean window; `npm run la2a:tube:split -- <capture>` cuts it back into the exact per-tone filenames the fitter expects. ⚠ **The GAIN sweep stays separate** — same tone at different Gain positions cannot share a bounce, and at 3 s each those are mute-free anyway.
  - **⚠ AND TESTING IT FOUND A HAZARD THE SCHEDULING ALONE DOES NOT COVER: THE MUTE GRID IS RELATIVE TO THE RENDER, NOT THE FILE.** A bounce with head slop slides every tone into the mutes they were placed to avoid. Constructed the case — **1.37 s of pre-roll put a mute across 360 ms INSIDE one tone's analysis window while leaving the rest of the segment loud**, and a whole-segment silence test saw nothing wrong. The splitter now measures the slop (recovered 1.370 s exactly) and checks each tone's analysis window specifically, naming the tone and the slop.
  - **ROUND-TRIP VALIDATED ON A SYNTHETIC CAPTURE BEFORE ANY REAL ONE.** Levels and frequencies come back exact through the split (−46.0 / −7.0 / −12.0 dB at 1 kHz / 1 kHz / 50 Hz against a source scaled ×0.5), alignment recovers arbitrary head slop, and the fitter reads the result end to end — reporting harmonics at the numerical floor (−309 dBc) for a deliberately linear capture, which is the same null signature LAEA gave.
  - **⚗⚗ `TUBE_BIAS` CANNOT BE SETTLED THE WAY THE LEDGER SAID, AND THE TRIP TO THE PAPER WOULD HAVE BOUGHT NOTHING. The constant is unchanged; what changed is knowing why.** Three corrections, all measured:
  - **(1) THE SCALING LAW WAS WRONG. H2 goes as `drive · tanh(bias)`, not `drive² · tanh(bias)`.** Along the H2 = −63.80 dBc curve, `d·tanh(b)` is constant to three figures — **1.455 / 1.453 / 1.453 / 1.452 / 1.453 / 1.451 e−2** at bias 0.02 / 0.04 / 0.06 / 0.10 / 0.20 / 0.40 — where `d²·tanh(b)` varies **19-fold** across the same points. This is the error that made H4 look promising.
  - **(2) H4 DISCRIMINATES IN PRINCIPLE BUT IS UNMEASURABLE.** ⚠ My first conclusion — that H4 carries no information — was itself wrong, and came from a **kernel measurement returning a flat −106 dBc, which is that measurement's NOISE FLOOR**, not a property of the shaper. Analytically H4 spreads **53 dB** across the bias range. It still cannot settle the constant: at the level the shaper actually sees at the paper's operating point (~−24 dBFS) the model puts H4 between **−127 and −180 dBc**. A measured H4 would not select a bias, it would falsify the shaper. **A test caught this — the assertion I wrote from the floor artefact failed immediately.**
  - **(3) A LOUDER INPUT DOES NOT HELP EITHER, WHICH IS THE TRAP WORTH RECORDING.** Fed straight into the shaper, H2 fans out with level exactly as wanted (**9.1 dB** of spread at +6, **40.3** at +24). Through the whole kernel it does not: at plugin input −18 / −12 / −6 / 0 / +6 dBFS the spread is **0.0 / 0.0 / 0.0 / 0.1 / 0.1 dB**, because **the compressor absorbs the level** — gain reduction runs 6 → 22 dB across that sweep, holding the shaper at a nearly constant operating point, which is what a leveller is *for*. Only gain BEFORE the shaper moves it, and the makeup's +24 dB maximum buys just **3.2 dB**.
  - **SO THE ROUTE IS THE BENCH CAPTURE, ALREADY ITEM 1 ON THE LEDGER'S OWN LIST.** The valves must be driven hard for the even series to separate, and nothing at the paper's operating point does that. Two tests now pin the corrected reasoning (`la2aTube.test.js`) so it cannot rot back.
  - **⚗⚗⚗ THE LALA HAS AN OUTPUT STAGE TOO, AND IT IS A POLYNOMIAL WITH NO QUADRATIC TERM — `x + a₃x³ + a₄x⁴`, TWO CONSTANTS FOR 21 MEASURED NUMBERS.** Level sweep at Gain 0 / PR 0, fundamental gain **−0.24 dB at every level**. Slopes of dBc against input: H2 **3.06**, H3 **1.95**, H4 **2.92** dB/dB. A memoryless nonlinearity's Hₙ must go as (n−1) dB/dB, so H3 and H4 are textbook and **H2 at 3 is not a second-order term at all** — it is the quartic's own 2f product. cos⁴ fixes H2:H4 at 1/2 : 1/8 = **12.041 dB**, and the measurement gives **12.00 / 12.00 / 12.10 / 12.10 / 12.10 / 12.10 / 12.10 dB** at every level from −30 to −1 dBFS. Recovered from `y = x + a₃x³ + a₄x⁴`: **a₄ = 3.281e−2 from H2 and 3.259e−2 from H4 independently** (0.7 % apart), **a₃ = 1.102e−3**, all constant to four figures across 30 dB. The frequency sweep is flat to **0.3 dB** from 50 Hz to 5 kHz, so memoryless is the right class.
  - **⚗⚗ A SECOND INDEPENDENT FALSIFICATION OF `tanh`, FAILING DIFFERENTLY FROM THE CLA-2A'S.** A biased tanh's H2 exists only through the bias and goes as level¹; LALA's goes as level³ and there is **no level¹ component down to −159 dBc**, which is an absent quadratic rather than a small one. The shipped model misses by **76.2 dB** at −40 dBFS and **28.8 dB** at nominal −18. ⚗ The two references now **agree on the one structural thing** — both output stages are even-dominant (LALA H3−H2 **−17.5 dB** at −18 dBFS, CLA-2A **−5.8**), which no odd function can produce — and **disagree on the law**, so refitting to either alone is picking a side. ⚠ Still not acted on, same reasoning as the CLA-2A entry.
  - **⚠ THE FIRST LALA GAIN SWEEP WAS FIVE COPIES OF THE STIMULUS TONE, AND THE REPORT RENDERED THAT AS A FLAT KNOB RATHER THAN A BROKEN CAPTURE.** All five labels (32/50/65/80/100) returned H2 **−309.8** dBc, H3 **−156.9**, THD 0.000 — matching the unrendered tone's own **−311.4 / −156.9**. The cause is in the protocol, not the operator: the concat bounce is ONE Gain position (`concat_gain0_pr0.wav`), and the gain sweep needs one bounce per Gain position, which the splitter's closing line says and nothing downstream checked. ⚗ **Now flagged per row.**
  - **⚠ A FIXED dBc THRESHOLD CANNOT CATCH IT, WHICH IS WHY THE CHECK IS AGAINST THE STIMULUS.** My first attempt tested both harmonics against −200 dBc and **did not fire**: H2 is at the float floor but **H3 is at −157**, so any cutoff low enough to flag the one clears the other. A float32 sine is not spectrally pure and its impurity is **per-harmonic and level-dependent** — measured on our own tones, H2 sits at **−311 dBc** and H4 at **−291** at every level while **H3 wanders between −157 and −186**. The tone file is the only reference that sees both, and it is already on disk in `TONES_DIR`.
  - **⚠⚠ AND THE SILENCE-BASED NOISE FLOOR IS THE WRONG INSTRUMENT — WHICH I ALSO GOT WRONG FIRST, IN THE OPPOSITE DIRECTION.** LALA's `noise_silence.wav` reads **−299.1 dBFS** against the CLA-2A's −175.1, and I wrote a guard declaring it an unrendered file. **It is a real render** — **288000 of 288000 samples nonzero, peak 1.1e−15**, where the synthesised tone is exactly zero throughout — from a plugin that is simply clean on digital silence. The defect is real but different: nothing in an eight-point sweep comes within 6 dB of −299, so **`nearFloor()` was inert for the whole run** and every point was fitted as clean. ⚗ A stimulus-referenced guard now sits alongside it. ⚠ **It does not bind on this dataset either** — at −40 dBFS the LALA's H3 is −148.4 against the stimulus's −162.2, 13.8 dB clear — so it is armed, not vindicated.
  - **⚠ THE −40 dBFS ROW IS OFF THE TWO-TERM FIT AND THE CAUSE IS UNRESOLVED.** Every other level matches `a₃`/`a₄` to four figures; that row alone reads H2 **3.4 dB low** and H4 **4.3 dB high** against the prediction, collapsing H2−H4 to **4.30 dB** where the other seven agree on 12.04. Its absolute levels are **−199.1 and −203.4 dBFS** — 96 dB above the silence floor and ~127 dB above the stimulus's own H2/H4 — so **neither floor explains it**, and a small `x²` or `x⁵` term would push H2 the wrong way. Recorded as unexplained rather than assigned a mechanism, and **excluded by hand** from the coefficient recovery above, which is why that quotes −30..−1 dBFS.
  - **⚗⚗ LALA'S GAIN IS PURE POST-NONLINEARITY MAKEUP — IT CANNOT DRIVE THE OUTPUT STAGE, AND TWO POINTS SETTLE IT BECAUSE THE RESULT IS A NULL.** Bounced at knobs 0 / 50 / 65 on the same −18 dBFS tone, the fundamental moves **−18.24 → −10.24 → −4.17 dBFS** (+8.00 and +14.07 dB, distinct files by checksum) while **H2 / H3 / H4 stay at −89.7 / −107.2 / −101.8 dBc at all three** — identical to 0.1 dB. A gain that scales harmonics and fundamental together sits AFTER the curve. ⚠ **The CLA-2A does the opposite**: the same sweep moved its H2 by **12.1 dB** from g32 to g65, so Waves puts the Gain before its output stage and Analog Obsession puts it after. ⚗ Ours follows Waves — `makeup is applied BEFORE the shaper` — so this is a third axis on which the two references disagree, recorded rather than acted on. ⚗ It also **retires a contamination worry about the polynomial above**: the level sweep was captured at Gain 0, and the knob provably cannot have touched the curve.
  - **AND IT ANSWERS THE PROTOCOL'S OWN QUESTION ABOUT THE KNOB LABEL.** The gain sweep exists because a Gain label is not assumed to read in dB; on LALA it turns out not to matter, because the stage the sweep was meant to drive is upstream of the control. **Two positions is a sufficient sweep whenever the harmonics do not move** — the third and fourth points only add resolution to a slope that is zero.
  - **⚠ AND THE GAIN MATCHER WAS THE ONE PLACE NOT SHARING `captureFor`'s MISSING-MINUS TOLERANCE.** A DAW round trip drops the level's sign (`_-018dbfs` → `_018dbfs`); `captureFor` has tolerated that for the level and frequency sweeps for some time, but the gain sweep globs `CAPTURES_DIR` with its own regex and reported a correctly bounced pair as **"no gain-sweep captures found"**. Hit twice — once on the CLA-2A set, which was renamed by hand instead. Now optional in the pattern and **warned about**, the same way `captureFor` warns.
  - **⚗⚗ THE CLA-2A'S TWO DRIVE AXES CROSS-VALIDATE TO 0.1 dB, WHICH IS WHY ITS GAIN SWEEP IS USABLE AND LALA'S IS NOT.** Waves ships a **Trim** knob alongside Gain, so its Gain has no reason to be the output control — and the data says it is not. **Gain 32 is unity** (fund −18.08 dBFS from a −18 tone) and reads H2 **−58.5 dBc**, exactly the level sweep's own −18 dBFS row; **Gain 50** lands the fundamental at −1.15 dBFS and reads **−48.6**, exactly the level sweep's −1 dBFS row. Two independent overlaps, both to 0.1 dB. ⚗ So the CLA-2A's gain sweep is a genuine extension of its level sweep and the two fit as **one curve spanning −40 to +9.2 dBFS of stage input — 49 dB**. LALA's Gain is downstream of the curve, so its sweep adds no drive; **its level sweep already carries the whole of its level dependence**, which is real and steep.
  - **⚗⚗⚗ AND THE TWO REFERENCES NOW DISAGREE BY MORE THAN WE DISAGREE WITH EITHER — AT EVERY LEVEL, ON BOTH THE MAGNITUDE AND THE LAW.** H2 in dBc: at **−40 dBFS** ours −82.9, CLA-2A −78.8, LALA −155.7 (**76.9 dB apart**); at nominal **−18** ours −60.9, CLA-2A −61.8, LALA −89.7 (**28.0**); at **−1** ours −43.9, CLA-2A −48.6, LALA −38.7 (**9.9**, the curves crossing); at **+9.2** ours −33.7, CLA-2A −40.7, LALA −8.1 (**32.6**). **Ours lies between them at every point.** Slopes in dB per dB of input: H2 **ours 1.00 / CLA-2A 0.77 / LALA 3.06**, H3 **ours 2.00 / CLA-2A 0.66 / LALA 1.95**. We are bracketed on H2 and we match LALA on H3. ⚠ Note **CLA-2A's H3 slope of 0.66 is not reachable by any memoryless polynomial** — a genuine third-order term goes as level², and a sub-unity slope over the whole 39 dB means its output stage is a near-level-independent character rather than a curve being driven.
  - **⚗⚗ SO THE TUBE STAGE IS DONE, AND THE DECISION IS TO NOT REFIT.** Every question the protocol was built to answer is answered: the stage is **memoryless** (both frequency sweeps flat — LALA to 0.3 dB, CLA-2A to ±0.5 dB across 100–2000 Hz), **level-driven**, **even-dominant** on both units, and our anchor is **0.9 dB from the CLA-2A at nominal**. What is left is not our error, it is a **10–77 dB disagreement between two emulations, neither of which is hardware**, and any refit picks a side. ⚠ **`tanh` remains falsified as *the* curve** — it cannot produce CLA-2A's magnitude and H3 jointly, and its slope of 1.00 is wrong for both references — but at our own operating point it is **even-dominant by 21.7 dB** and no worse placed than a shaper fitted to either reference would be against the other.
  - **⚠⚠ AND THE REFRAMING THAT MATTERS MORE THAN ANY OF IT: EVERY ONE OF THESE SWEEPS IS AT PEAK REDUCTION 0.** They measure the valve stage **at rest**, and the paper — six hardware units, Moore JAES 74(1/2) — says the distortion that gives an LA-2A its character is **odd, rises WITH compression, and belongs to the T4 cell**. That is `cellMod`, which is fitted to the paper and is not what these captures test. So this protocol has been measuring, very carefully, the least consequential part of the model, and the reference disagreement it exposed is an argument for leaving the valve constants where the hardware paper put them rather than for moving them. ⚗ **The unmeasured thing with actual product exposure is LIMIT mode** — no ratio, no knee, and the `Safety Limit` preset ships on it.
  - **⚗⚗⚗ AND THE AUDIBLE DISTORTION IS NOT THE TUBE STAGE AT ALL — IT IS `cellMod`, IT IS PURELY ODD, AND ITS SERIES DECAYS SLOWLY.** Reported as "a bit harsh against the references", measured per mechanism on a −18 dBFS 1 kHz probe (`tube: false` / `cellMod: 0` isolate them). **The valves are inaudible at every depth**: H2 −60.9 → −72.4 dBc from PR 0 to 85 (it FALLS, because the cell backs the level off first), H3 −82 to −90, and **nothing above H4 clears −140 dBc**. `cellMod` alone at PR 70 gives **H3 −33.8 (2.0 %), H5 −48.9, H7 −58.8, H9 −65.8**, with **even harmonics absent to −230 dBc**. Decay H3→H5→H7→H9 is **15.1 / 9.9 / 7.0 dB** — a pure-odd series running out to the ninth is the textbook signature of harsh, and it is 30 dB above anything the tanh contributes. **Tuning `TUBE_DRIVE_LIN` or swapping the tanh cannot change what is being heard.**
  - **⚠ ALIASING WAS THE FIRST SUSPECT AND IT IS NOT GUILTY.** `cellMod` is computed at BASE rate and only linearly interpolated up, so its 2f ripple is not oversampled and |x| folds for content above a quarter of the rate — the hypothesis was that HF program aliases into the modulator. Measured by FFT, classifying every bin as fundamental / harmonic / inharmonic: at PR 75 the inharmonic total sits at **−76 to −80 dB**, **45 dB below the harmonic content**, at probes from 1 to 8 kHz. Killed cheaply.
  - **⚠ AND `DETECTOR_S` DOES NOT SHAPE THE PROFILE EITHER — MY SECOND HYPOTHESIS, ALSO WRONG.** Swept **0.5 → 16 ms**, a 32× range, the H3−H9 spread moves **32.0 → 32.9 dB** and total odd THD **2.076 → 2.104 %**. The reason is structural: `rel = rect/env − 1` smooths `env`, but the ripple's SHAPE comes from `rect`, the raw `|x|`, whose Fourier series is fixed. Smoothing the envelope only makes the divisor more constant. **So no existing constant tunes the character — `CELL_MOD_MAX` scales the whole series and nothing tilts it.**
  - **⚗ WHAT DOES TILT IT IS SMOOTHING THE RECTIFIER, WHICH IS ALSO THE PHYSICALLY RIGHT MISSING PIECE — A PHOTORESISTOR CANNOT FOLLOW `|x|` INSTANTANEOUSLY.** One-poling `rect` before the ratio, measured at PR 70: **none** H3 −33.8 / H9 −65.8, spread **32.0 dB**, THD 2.076 %; **2 ms** H3 −51.1 / H9 −92.7, spread **41.6 dB**, THD 0.279 %; **0.2 ms** spread **42.1 dB**. ⚠ **0.5 ms nulls the modulation entirely** (−85.1 dBc) because it equals `DETECTOR_S` and drives `rel` to zero — a pole to avoid, not a setting. The tuning procedure this implies: **the rectifier pole sets the character, `CELL_MOD_MAX` restores the amount**, since holding H3 at the paper's value after 2 ms of smoothing needs depth ×7.3 (0.1225 → ~0.89), which approaches the `m > 0.05` clamp. ⚠ **Not implemented** — measured on a patched copy, and it moves a constant fitted to hardware.
  - **⚗⚗ THE DISTORTION BENCH — the five constants made movable so the stage can be judged BY EAR, without becoming a product control.** `src/audio/effects/la2aTuning.js` holds `cellMod` / `cellModMax` / `cellModTauDb` / `rectLpMs` / `tube` / `tubeDriveLin` / `tubeBias` as module state, and `LA2ATuningPanel.vue` is a collapsed section inside the OptoSmooth window. ⚠ **It is deliberately NOT part of the patch**: nothing here is in `LA2A_DEFAULTS`, so a tuning session cannot be serialised into a preset, an undo entry or a saved file and follow the work to another machine. ⚠ **And it is gated off in production** — dev builds, or `localStorage['wavely:la2a-bench'] = '1'` on a deployed preview, which is what makes an A/B against the reference plugins possible on a Vercel URL. **The no-drive-knob decision is untouched**: the valves are still driven by level alone, and this is a bench instrument for deciding what the constants should be, not a knob for the operator.
  - **THE INVARIANT THAT MAKES IT SAFE IS THAT AN UNTOUCHED BENCH EMITS NOTHING.** `la2aTuningOverrides()` returns only keys that DIFFER from the shipping constants, so `toKernelParams` produces a byte-identical object to the one it produced before the file existed, and each kernel constant defaults to the module constant it shadows — so "at defaults" and "as shipped" are the same state by construction rather than by two lists agreeing. Pinned by `test/dsp/la2aTuning.test.js` (8 tests): the empty-override shape, and a **sample-identical** check between passing nothing and passing every default explicitly. **972 tests pass.**
  - **⚠ IT MERGES IN `toKernelParams`, WHICH IS A HIDDEN INPUT AND IS THE POINT.** Preview (`la2aCompressor.js`) and offline apply (`applyLA2ARegion`) both build kernel params there and nowhere else, so one merge point is what keeps them sample-identical; threading the tuning through every caller would rely on none of them forgetting. The live node re-reads it through a new `refreshKernelParams()` — there is no param name to set, because there is no patch param. ⚠ **A tuning change is treated as a COMPRESSION change for makeup**, since the valve constants move where the peak lands and the cell constants move how much reduction is applied; without that the tracker's extrema describe the old settings, exactly as after a Peak Reduction move.
  - **⚠ TWO OF MY OWN TEST EXPECTATIONS WERE WRONG AND THE MEASUREMENTS CORRECTED THEM.** (1) I probed at **200 Hz**, inherited from `la2aTube.test.js`, where a THIRD odd source dominates both mechanisms under test — the compressor's own gain ripple, at **H3 −58.3 dBc with the cell AND the valves both off**. At 1 kHz that floor is −85.0 and the mechanisms separate; the probe moved. (2) I asserted **auto-makeup FALLS with valve drive**. It rises — 0.2388 / 0.7164 / 1.4328 give **−0.023 / +0.052 / +0.512 dB** — because the shaper is normalised to unity small-signal gain, so more drive does not make the stage louder, it makes it saturate sooner, which flattens the peak and leaves more room under the ceiling. ⚗ That test exists because the `atanh` inverse in `liveAutoMakeupDb` reads the same constants and would otherwise be **the one thing the bench could silently desynchronise** — the symptom would be a wrong export level, not a sound.
  - **⚗⚗ THE REMAINING "DELIVERY GAP" (86 % vs 105 %) IS NOT A DEFECT — IT IS A RELEASE-SPEED DIFFERENCE BETWEEN THE TWO REFERENCES.** At 68 % it genuinely was a bug (the old slow stage parked a fixed share of the reduction; the ratio matched `FAST_FRACTION` to two figures). That stage is gone, and what remains behaves entirely differently.
  - **THE NUMBER IS SET BY RELEASE AND ALMOST NOT AT ALL BY ATTACK.** Sweeping ours on the same pair: shipping **86 %**, attack 1 ms fixed **85 %** (i.e. the attack does nothing), release ~10× faster **100 %**, both fast **99 %**, everything near-instant **112 %**.
  - **⚗ AND OUR RELEASE MATCHES THE REFERENCE IT WAS FITTED TO.** Fitting a one-pole compressor model to each recovered gain envelope at block rate — validated first as a control, since it tracks a release we set ourselves (**130 → 160 ms, 60 → 85, 20 → 23**): **UAD pair reference 76 ms, ours 160 ms**, and the **CLA-2A `bursts.wav` 158 ms** (47 % gone in 100 ms, single-pole equivalent — a DIRECT measurement rather than an inference from program). **So the UAD releases about twice as fast as the CLA-2A, we match the CLA-2A, and 86 % is what a CLA-2A-like release delivers on this material.** Chasing 105 % means adopting the UAD's release and abandoning a burst capture, which is the better kind of evidence.
  - **⚠ THE 105 % ITSELF DESERVES SUSPICION AND ITS PROVENANCE IS LOST.** Its "static 0.813" is a **hardcoded historical figure with nothing in this log behind it**, and a unit delivering MORE than its own static curve is odd on its face. Recorded as an observation about one plugin, not a target.
  - **⚠ TWO HYPOTHESES WERE KILLED CHEAPLY BEFORE THE ANSWER.** (1) *The slopes are fitted over different level ranges* — static over −32..−16 dBFS, dynamic over −36..−24 — which with a 5 dB knee should read shallower at the bottom. Measured: **0.668 over both**, because at the matched knob 98.1 the threshold is far enough below that the knee never bites. (2) *Event-based release measurement from the pairs* — abandoned after the data showed the UAD pair has **one gap ≥ 200 ms in 39 seconds**, so the release had to be fitted from dense material instead.
  - **⚗⚗ THE DEEPER CAPTURES SETTLE THE MECHANISM AND CONFIRM THE CONSTANTS WITHOUT MOVING THEM.** LALA at knob 90 (8.9–11 dB of reduction, against 1.5–9 at knob 60): **the 100 Hz probe reads 8.85 / 8.86 / 8.90 dB across the full HF sweep.** At 8.85 dB there is ample room to fall and it does not move — **a control that cut lows could not do that.** The boost-not-cut finding is now solid at a depth where cutting would have been unmistakable.
  - **THE SOFT POINT IS FIRM: 200 and 400 Hz come out IDENTICAL at both depths** — +0.19 and +0.67 / +0.68 dB of reduction, seven dB of depth apart. ⚠ **1 kHz and 3 kHz SATURATE at knob 90**, all three settings pinning at **11.00 dB**, so those two constraints still come from knob 60. The two captures are complementary, not one superseding the other. Re-fitting against all six constraints (100 / 200 / 400 / 1000 / 3000 Hz plus the manufacturer's 15 kHz) returns **5975 Hz and 21.0 dB — the shipping values unchanged — at rms 0.51 dB.**
  - **⚠ CLA-2A'S "HI FREQ" IS NOT R37, AND AT PR 65 THE DATA IS FINALLY DEEP ENOUGH TO SAY SO.** Swept 100 → 0 it takes **8.4 / 13.2 / 13.3 / 12.0 / 9.2 dB OUT** of the side-chain at 100 / 200 / 400 / 1000 / 3000 Hz — a broadband loss, deepest in the mids and shallowest at both ends. Neither pre-emphasis nor the shape the manufacturer describes. **This is why the earlier PR 50 read made it look like a drive control**: it partly is one. Recorded as a divergence in the reference, and deliberately NOT used as a constraint on the model, which follows the hardware description and LALA.
  - **⚗⚗⚗ R37 IS PRE-EMPHASIS — A BOOST OF HIGHS — AND THIS FILE ARGUED THE OPPOSITE FOR MONTHS. FIXED.** The manufacturer's own description of the trimmer: *"It controls sidechain pre-emphasis, providing **up to 17dB of boost at 15kHz**... it makes the compressor **more sensitive to high frequencies, similar to how a de-esser works**."* Our note reasoned that R37 is a passive trimmer, that a passive network cannot boost, and therefore that emphasis had to be achieved by discarding lows — plausible, self-consistent, and contradicted by both things that can settle it.
  - **AND THE MEASUREMENT AGREED WITH THE MANUFACTURER BEFORE THE QUOTE ARRIVED.** LALA's HF control (vendor-documented as "an enhanced version of the original unit's R37") swept 0 → −10 dB leaves the **100 Hz probe unmoved (1.53 → 1.58 dB)** while 3 kHz rises **4.03 → 9.05**. Ours cut lows: **11.58 → 5.18** at 100 Hz. ⚠ Not an artefact of LALA's shallow depth — removing 10 dB of low-end drive would push 1.53 dB of reduction to essentially zero. **Two independent authorities, one measured and one documentary.**
  - **⚠ THE OLD PLOSIVE MEASUREMENT WAS REAL AND WAS NEVER EVIDENCE FOR THE OLD MODEL.** It found that a high shelf from unity barely moves the reduction on a 120 Hz thump (0.06 dB across the knob) and concluded the model must be wrong. That IS pre-emphasis behaving correctly — the knob was never a plosive filter. **Reading it as one is what inverted the mechanism**, and the test that pinned it ("winding R37 counter-clockwise makes the cell ignore low frequencies") passed for as long as the model was wrong.
  - **CONSTANTS: `SC_EMPH_HZ` 5975, `SC_EMPH_MAX_DB` 21.0**, fitted to BOTH authorities at once — LALA's implied boost (1.34 / 4.84 / 10.04 dB at 400 / 1000 / 3000 Hz) and the manufacturer's 17 dB at 15 kHz. Realised **0.96 / 4.01 / 10.87 / 16.84, rms 0.62 dB**. ⚠ **Fitted to the DISCRETE filter, not an analog idealisation, which is why 21 dB buys a 17 dB shelf**: the corner sits at 27 % of Nyquist where `1 - exp(-2πf/SR)` no longer lands the pole where the continuous formula says — trusting that mapping first gave a shelf measuring **13.68 dB at 15 kHz against the 17.05 intended**. These constants are therefore sample-rate dependent in a way the old ones were not.
  - **⚠ BLAST RADIUS, MEASURED ON REAL NARRATION — AND SCHEPS WAS DELIBERATELY LEFT ALONE.** Peak GR / delivered depth, before → after: **Scheps (r37 0) 13.02 → 20.33 / 7.05 → 9.87** ⚠ *measured at PR 78, which is NOT this plugin's default — at its real default `squash` 62 the peak went **7.62 → 15.00 dB***, Plosive Rider (45) 8.82 → 11.47, Audiobook Glue (82) 9.62 → 10.53, **Narration Level (100) unchanged** — the flat position is an algebraic identity under both models, which is the check that nothing leaked. Restoring Scheps' old drive is a one-line change but that is a **character decision on a shipping plugin, not part of a bug fix**, so it was flagged rather than folded in — and then made deliberately, below. ⚠ **The figure first quoted here ("PR 78 → 56.1") was measured at the wrong operating point**: `squash` maps straight through to Peak Reduction and its default is 62, not 78. Backing the trimmer off instead does not work: it takes r37 to 100, which is the trick switched off.
  - **⚗ SCHEPS' DRIVE PUT BACK: `squash` 62 → 40, MEASURED, NOT GUESSED.** Left uncorrected, the default patch's peak reduction would have gone **7.62 → 15.00 dB**. 40 returns it to **7.64**. End-to-end on real narration the default patch now lands within half a dB of where it was: peak **−1.37 → −0.93**, rms **−16.41 → −16.11**, crest **15.04 → 15.18** — the auto output trim and the 0.35 mix absorb most of the wet path's change.
  - **THE OFFSET IS CONSTANT ACROSS THE KNOB, WHICH IS WHY A NEW DEFAULT SUFFICES.** Matching the old reduction at squash 45 / 62 / 80 / 95 needs **−21.9 / −22.0 / −21.9 / −21.9** knob units: the taper is linear, so a fixed drive boost is a fixed knob shift. ⚠ **An offset inside the mapping was rejected** — it would cap Peak Reduction at 78 and make the knob's last fifth unreachable. Moving the default is also what this file did last time the operating point moved (80 → 62 after the taper re-fit).
  - **⚠ PEAK IS PRESERVED, AVERAGE IS NOT, AND NO SINGLE NUMBER DOES BOTH** — pre-emphasis **redistributes** the reduction rather than scaling it. Old squash 62: peak **7.62** / average **2.00** dB. New 40: **7.64 / 1.23**. New 45.6 would give **9.52 / 2.01**. Peak is the figure this note has always quoted, and the layer is deliberately a little less dense because the cell now spends its reduction on sibilance instead of spreading it. Measured on one narration clip, so the number is material-dependent; the mechanism is not.
  - **⚗⚗ THE EMPHASIS SWEEP RAN ON BOTH UNITS. DIRECTION CONFIRMED, DEPTH ROUGHLY RIGHT, MECHANISM WRONG.** LALA HF **0 / −5 / −10 dB** gives raw GR tilt at 3 kHz of **+2.50 / +4.90 / +7.47 dB** — monotone, in the direction the vendor documentation says. **The user's reading was right and the measurement confirms it.**
  - **MY PREDICTION WAS CLOSE ON SPAN AND WRONG ON OFFSET.** Predicted +0.14 / +2.29 / +4.49; measured +2.50 / +4.90 / +7.47 — a consistent **+2.4 to +3.0 dB** error at every point, but a span of **4.97 dB measured against 4.35 predicted**. So `SC_SHELF_MAX_DB` ≈ 10 dB is about the right DEPTH; what we lack is LALA's **baseline HF tilt at FLAT** (+2.50 where ours is +0.18).
  - **⚠ AND THE EARLIER "HF WAS ENGAGED AT −5.5 dB" INFERENCE IS DEAD.** The original LALA capture's 3 kHz tilt was **+2.50**, which is exactly the new **HF-0 (flat)** row. That take was at flat; LALA's flat baseline is simply HF-tilted. ⚠ Suggestive rather than conclusive — the two captures sit at different depths (4.03 vs 1.53 dB at 100 Hz) — but it removes the reason to believe the control was touched.
  - **⚗⚗ THE STRUCTURAL FINDING: LALA BOOSTS HIGHS WHERE WE CUT LOWS.** GR at the 100 Hz probe is the tell, because cutting lows *must* pull it down. **Ours**: r37 100 → 0 takes 100 Hz from **11.58 → 5.18** while 3 kHz barely moves (11.76 → 11.17) — cuts lows. **LALA**: HF 0 → −10 leaves 100 Hz at **1.53 → 1.58** while 3 kHz rises **4.03 → 9.05** — boosts highs. ⚠ **Not an artefact of LALA's shallow depth**: removing 10 dB of low-end drive would push 1.53 dB of reduction to essentially zero, and it did not move at all. **This contradicts the R37 note's argument that a passive network cannot boost** — though the vendor calls theirs an "enhanced version", so it may deliberately depart from the hardware.
  - **⚠ BOTH SWEEPS ARE TOO SHALLOW TO FIT A LAW, WHICH IS ON ME — THE PROTOCOL ASKED FOR 12–15 dB AND THE KNOBS CHOSEN DO NOT REACH IT.** LALA at knob 60 gives only **1.53 dB** at 100 Hz (its ramp fit puts T1 at −20.42 dBFS, so a −18 dBFS probe has 2.4 dB of overshoot at 2:1). CLA-2A at PR 50: the **HI FREQ 0 and 25 rows are below threshold** (GR 0.0–3.3 dB) and unusable; only e75/e100 can be read, and across those the tilt moves only **+0.76 dB** while overall drive falls ~4 dB. **Re-capture LALA at knob 90** (T1 −35.42 → ~9 dB at −18 dBFS) **and CLA-2A at PR 65.**
  - **⚠⚠ AND THAT CORRECTION WAS ITSELF WRONG — HF *IS* THE R37 ANALOGUE, PER ANALOG OBSESSION'S OWN DOCUMENTATION, AND THE USER HAD THE CITATION.** *"HF - Will set sensitivity of compressor for high frequencies (**Enhanced version of original unit's R37 setting**)"*, against *"HPF: Will cut low end"* and *"MF / MG: Will set sensitivity of compressor for mid frequencies"*. **The error was reading direction off a numeric label instead of a function**: a control marked −10..0 dB looks like it can only cut, but on an R37 the depth is what is taken out of the LOWS, which makes the side-chain *more* sensitive to highs and moves the tilt POSITIVE. Third wrong call in this area, and the pattern is consistent — reasoning from names rather than from measurements. The user had flagged in advance that LALA's knobs do not map cleanly.
  - **⚗ AND THE CORRECTED READING FITS QUANTITATIVELY, WHICH THE WRONG ONE DID NOT.** Mapping **HF 0 dB → r37 100** and **HF −10 dB → r37 0**, our own measured sweep predicts LALA's detector-level tilt at 3 kHz: **0.0 → +0.27, −2.5 → +2.40, −5.0 → +4.59, −7.5 → +6.81, −10.0 → +8.98 dB**. LALA measured **+5.00**, implying **HF at about −5.5 dB** — engaged, not flat, which is exactly what its 2.5 dB disagreement with its own ramp take had already said independently. **Two unrelated lines of evidence now agree, and the original hypothesis was the user's.**
  - **⚠ `SC_SHELF_MAX_DB` IS 10 dB AND LALA'S HF SPANS EXACTLY −10..0.** That is either corroboration of a constant we guessed or both parties reading the same folklore, and the sweep is what tells them apart. It also turns the capture from an open sweep into a **falsifiable prediction**: LALA at HF 0 should return a tilt near +0.3 dB, and at −10 near +9.0.
  - **⚗ THE MEASUREMENT SEES SIDE-CHAIN FILTERS AND NOTHING ELSE, WHICH MAKES THE SWEEP SELF-DIAGNOSING.** Gain reduction is measured against the resting level **at the same probe**, so any static audio-path EQ divides out exactly. Verified rather than argued: a **−10 dB** and a **+6 dB** high shelf on our own kernel's OUTPUT both return **11.58 / 12.37 / 12.36 / 12.02 / 11.76 dB**, identical to no shelf. So a control that moves these numbers **is** in the side-chain and one that does not either is not or does nothing — **a sweep that reports no change is a result, not a failed capture.** It also rules out "LALA's HF was cutting the output" as an explanation outright.
  - **⚠ CLA-2A GOES SOMEWHERE OUR MODEL CANNOT REACH AT ANY SETTING, AND THAT IS A SEPARATE FINDING.** Its tilt is **−0.56 dB** at 3 kHz; every position of our emphasis produces a POSITIVE tilt (+0.27 at the flattest). If CLA-2A is right, we are missing a mechanism rather than a constant — the emphasis only ever removes lows, so nothing in it can make the side-chain LESS sensitive to highs than an 80 Hz high-pass alone.
  - **WHY THE SWEEP IS WORTH DOING BEYOND LALA: `SC_SHELF_HZ` (1 kHz) and `SC_SHELF_MAX_DB` (10 dB) are the only part of the side-chain with nothing behind them** — the R37 note says in as many words that neither the corner nor the depth is measured against hardware. The sweep fits both, from a stimulus that already exists, so it costs captures and no new tooling design. Validated on our own kernel first: five synthetic captures at r37 0/25/50/75/100 return a smooth, monotone family, and the flat position comes back flat.
  - **⚠ THE MODE REFUSES A STALE CAPTURE RATHER THAN TABULATING IT.** One rendered against the pre-scheduling stimulus reads **31.60 dB at two probes and 19.63 at a third** — a confident-looking table, not an error, because the event times simply point elsewhere. Length preflight plus a plausibility bound (−3 to 25 dB) now catch it and name the likely cause.
  - **⚗⚗ THE SIDE-CHAIN TILT QUESTION IS SETTLED, AND THE ANSWER IS THAT THERE IS NOTHING TO FIX — THE TWO REFERENCES DISAGREE AND WE SIT BETWEEN THEM.** The mute-scheduled stimulus delivered a complete **five-probe** CLA-2A frequency capture for the first time: preflight clean, per-event timing within **1.5 ms**, and — the check that matters — **re-rendered and reproduced to the hundredth of a dB**. Settled GR measured independently of the fitter (coherent detection over the last 200 ms of each hold) agrees with it to **0.02 dB**. Detector-level tilt vs the 100 Hz probe, each unit by its OWN static slope: **ours +0.00/+1.15/+1.11/+0.60/+0.20, CLA-2A +0.00/+0.19/−1.60/−2.30/−0.56, LALA +0.00/+0.90/+1.04/+1.56/+5.00** at 100/200/400/1000/3000 Hz. **They differ by 7.3 dB at 3 kHz**, CLA-2A falls where LALA rises, and ours lies between them at every probe above 200 Hz.
  - **⚠⚠ MY OWN #1 RECOMMENDATION WAS WRONG, AND THIS IS THE SECOND TIME THIS ITEM HAS BEEN OVERSTATED.** I ranked "the side-chain tilt is backwards" as the top next step on three-point evidence, then narrowed it once when normalising to detector level showed we already matched below 400 Hz. The complete capture reverses it outright: **ours and CLA-2A are qualitatively the SAME shape** — peak at 200 Hz, falling above it — and **LALA is the outlier**. Adding an HF tilt would have been picking a side between two emulations that contradict each other, on a control whose factory position is supposed to be flat.
  - **⚠ AND THE EARLIER THREE-POINT READ IS RETIRED, INCLUDING A LABEL I INVENTED.** It said **+1.50 dB at 1 kHz** against this capture's **−2.30**. Two of its five probes were lost to demo mutes; it predates the mute scheduling; and **its knob position was never stated by anyone — the "60" in `cla2a.60.frequency.wav` was my assumption when I named the upload**. Its gain reduction ran ~1.5 dB deeper throughout, so it may not even be the same operating point. ⚠ **A filename is not a measurement**: nothing downstream could tell that number apart from a stated one.
  - **THE SHAPE IS NOT A ONE-POLE TILT ON EITHER UNIT THAT HAS ONE.** CLA-2A peaks at 200 Hz, dips through 400–1000 and recovers at 3 kHz (12.94 / 13.08 / 11.75 / 11.23 / 12.52 dB). Whatever remains is not something a shelf would fix, and the `DETECTOR_S` coupling to `cellMod` — which blocked the only mechanism that moved it — no longer needs resolving.
  - **⚗⚗ THE SIDE-CHAIN'S FREQUENCY TILT IS A DETECTOR-RIPPLE ARTEFACT, AND FIXING IT WOULD BREAK THE DISTORTION MODEL. NOTHING CHANGED; THE DIAGNOSTIC IS NOW `npm run la2a:detector` and needs no capture.** The references take more gain reduction as the probe rises; ours peaks at 200 Hz and falls. The cause is not the filter: the detector's **MEAN** output tracks `SC_HPF_HZ` **exactly**, to a hundredth of a dB at every probe. But the ballistics ride the **RIPPLE**, and ripple collapses with frequency — **13.5 dB at 100 Hz, 8.2 at 200, 4.4 at 400, 1.8 at 1 k, 0.4 at 8 k** — so the level the cell acts on FALLS (peak envelope +0.78/+0.27/−0.56/−1.07 dB at 200/400/1000/3000 vs 100 Hz) where the mean rises (+1.50/+1.98/+2.12/+2.15).
  - **⚠ THE OBVIOUS FIX IS BLOCKED, AND MEASURED TO BE.** `cellMod` is driven by `rect / env - 1` — **the same ripple** — so lengthening `DETECTOR_S` deepens the cell modulation that `CELL_MOD_MAX` was fitted to hardware with. At 6 dB of reduction on a 220 Hz probe, **0.5 → 5 ms**: side-chain tilt over 100–1000 Hz **+0.60 → +1.37 dB** (references +1.50 and +1.56, so it genuinely fixes the tilt), THD **1.25 → 2.28 %**, and **H3−H2 +22.9 → +28.6 dB against the six hardware units' +25.7**. It buys the tilt and pays with the one distortion relationship that ever corroborated against hardware — and that corroboration was something nobody aimed at, which is what makes it worth keeping.
  - **⚠ AND MY OWN RANKING OF THIS ITEM WAS OVERSTATED, CORRECTED BY THE MEASUREMENT.** I recommended it as the top next step on the basis that both references corroborated the tilt. Converted to detector level (each unit's GR tilt divided by its OWN static slope, so units at different depths compare) the picture is narrower: **ours +1.15/+1.11/+0.60/+0.20, LALA +0.90/+1.04/+1.56/+5.00, CLA-2A +1.94/—/+1.50/—** at 200/400/1000/3000 Hz. **We already match both references below 400 Hz, which is where narration lives.** The divergence over 400–1000 Hz is ~0.9 dB, and the dramatic part — LALA's **+3.44 dB from 1 to 3 kHz** — rests on ONE reference, because the CLA-2A frequency capture loses **both** its 400 Hz and 3 kHz events to demo mutes.
  - **WHAT WOULD SETTLE IT: one clean CLA-2A frequency capture.** If it also jumps at 3 kHz the emphasis is real and belongs in the side-chain FILTER, where it is independent of `cellMod`. If it does not, the 3 kHz rise is a LALA quirk and only ~0.9 dB over 400–1000 Hz is in question — which is inside what R37 does anyway, and not worth a character change on two-emulation evidence. ⚠ **A large HF tilt baked in at the FACTORY-FLAT R37 position would also make every preset sibilance-sensitive**, which is a de-esser's job and not this plugin's.
  - **⚠ THE DIAGNOSTIC READS THE SHIPPING KERNEL WITH NO DEBUG HOOK IN THE AUDIO PATH** — the kernel writes its detector state back to `this.env` at the end of every block, so a block of ONE sample makes the whole envelope readable. Ripple is the quantity being measured and a 128-sample block would alias it away at the top probes. Slow, and it is a diagnostic.
  - **⚗⚗ THE RELEASE SPLIT IS GONE — ONE REDUCTION RECOVERING FAST THEN SLOWLY, AND THIS WAS THE PLUGIN'S LARGEST SINGLE DEFECT.** The old model held `FAST_FRACTION` of the reduction in a fast stage and the rest in a slow one, **each decaying toward its own share of the target**. A stage that owns a fixed share and cannot follow anything at speech rates is a PEDESTAL: constant attenuation on loud and quiet alike, doing nothing for peaks and pulling the body down. **The signature was exact** — delivered slope ÷ static slope came out at **68 %** against a `FAST_FRACTION` of **0.65**. Replaced by a single `gr` moving toward the target, with a release coefficient that slides from fast to phosphorescent as the recovery proceeds (`REL_FAST_S` 130 ms, `REL_SLOW_S` 1.8 s, `REL_PHASE_S` 260 ms). **The pedestal is gone by construction, not by retuning: nothing owns a fixed fraction of the reduction any more.**
  - **WHAT IT MOVED.** Delivery **68 % → 86 %** (reference 105 %). On the UAD pair we now **compress** crest where we expanded before — **+1.16 → −1.06 dB** vs dry, and crest-vs-depth is negative at every depth measured (−0.75 / −0.93 / −1.24 at 2 / 4 / 6 dB) where **every row used to say EXPANDING**. On the analog pair, crest change at 2/4/6/8 dB of gain reduction goes **−0.34/+2.96/+4.58/+5.49 → +0.19/+1.97/+2.98/+3.16**: much better at depth, slightly worse at the shallow end, and the error **stops growing with depth**, which was the qualitative failure.
  - **⚗ THE RELEASE CURVE ITSELF, MEASURED AND MATCHED.** Waves CLA-2A `bursts.wav`, gain reduction remaining after the step down normalised by the reduction at it — **CLA-2A** .843/.695/.527/.345/.151/.084/.053/.017 at 20/50/100/200/500/1000/2000/5000 ms, **ours now** .868/.708/.527/.333/.157/.094/.052/.010, **ours before** .735/.524/.402/.359/.334/.297/.236/.114. `fast%` 47 % against 47 %, where ours was 60 %. **The old row's STALL between 100 and 500 ms is the pedestal, visible directly in the data.**
  - **⚠ ONE POLE WITH A SLIDING COEFFICIENT BEAT A BI-EXPONENTIAL ON THE SAME DATA, so the structure is not merely the old one unstalled.** Fitting both to the curve above: a fixed-split bi-exponential reaches rms **0.0154**, the sliding pole **0.0104**, and the gap is almost all in the tail — at 2 s the sliding pole returns 0.052 against the reference's 0.053 where the bi-exponential gives 0.035.
  - **⚠ THE LDR MEMORY INTEGRATOR IS GONE, AND BOTH REFERENCES KILLED IT.** It lengthened the tail with exposure over a 0.5–5 s range. Across a **200x burst-length sweep** the CLA-2A's release rows are identical to three figures and its `fast%` never leaves 47 %; LALA's are identical outright. **Ours moved a lot** — 0.114 against 0.010 remaining at +5 s over the same sweep — so the exposure dependence was ours alone. ⚠ **The photomemory is not denied by this**: it has moved to where the evidence puts it, the ATTACK driven by the current reduction, which is the same physical claim carried by a state program material actually moves.
  - **⚠ THE DOCUMENTED "50 % IN 50–60 ms" IS NOT WHAT THE UNIT DOES** — it reaches 50 % at about **110 ms**. Recorded because the old `FAST_FRACTION` / `FAST_RELEASE_S` pair was built to hit the folklore rather than a measurement.
  - **⚗ THE ATTACK PREDICTION CAME TRUE, AND THE FIT IS STILL NOT TAKEN.** The attack ledger predicted that widening the cell-state band would make the retrigger capture fittable. It did: the band went **0.489–0.740 (ratio 1.51, unreachable) → 0.327–0.782 (2.39)** against the 1.78 the reference asks. But the fit now wants `ATTACK_DARK_S` of **20–45 ms**, and three things argue against it. **(1) It would make the original bug worse** — peak in the first 50 ms above settled, on a file that starts loud into a fully dark cell: **16.10 dB at 10 ms, 16.52 at 20, 16.63 at 30, 16.77 at 45**. **(2) It buys nothing on crest** — with the release fixed, crest at 2/4/6/8 dB moves under **0.3 dB** across the whole 20–45 ms range, so no acceptance criterion prefers it. **(3) The dark end is still extrapolated** — even widened, the test only reaches hNorm 0.327 and never observes a dark cell. **Left at 10 / 4.5. A hardware capture, or a stimulus that genuinely darkens the cell, is what settles it.**
  - **⚠ A TEST FAILED BECAUSE THE RELEASE MOVED AN ATTACK MEASUREMENT, WHICH IS WORTH KNOWING.** `la2aAttack.test.js` compares an onset from a dark cell against the same onset shortly after another. How lit the cell still is at the second onset is a property of the RELEASE — so replacing the split moved the margin from **5.70 dB to 3.10** with the attack constants untouched, failing a threshold calibrated against the old release. The gap is now 0.12 s rather than 0.4, which puts the cell back in a state where the attack is what is being measured (margin 6.68 dB). **The ordering is the claim; the size is a property of both ballistics together.**
  - **⚗⚗ THE ATTACK IS PROGRAM-DEPENDENT NOW — `ATTACK_S` IS GONE, REPLACED BY `ATTACK_DARK_S` 10 ms / `ATTACK_LIT_S` 4.5 ms BLENDED BY HOW LIT THE CELL IS.** A CdS cell's speed depends on the light it has already absorbed, so the familiar "about 10 ms" is an average over a behaviour, not a time constant, and a fixed coefficient cannot express it at any value. The state variable is **the current gain reduction**, `gr/(gr + MEM_HALF_DB)` — not the `memory` integrator, which was tried first and produced a spread in the WRONG DIRECTION (it discharges over 8 s, so across the 0.05–5 s gaps that decide this it moves only 0.545 → 0.39). The current reduction is also the better physics: a cell that is attenuating **is** lit, and it falls out correctly at every operating point — silent start → slow, mid-phrase → fast, after a long gap → slow again.
  - **⚠⚠ THE RETRIGGER CAPTURE CANNOT FIT THESE TWO CONSTANTS, AND WHY NOT IS THE REAL FINDING: THE BINDING CONSTRAINT IS THE RELEASE.** Across the 0.05–5 s gaps the test sweeps, our own cell state moves only **0.740 → 0.489**, because our release still leaves **2.4 dB of reduction standing after a FIVE SECOND gap**. Over a band that narrow the widest t63 ratio **any** monotone speed-up law can produce is 0.740/0.489 = **1.51**; the reference asks for 8.2/4.6 = **1.78**. Unreachable — and unreachable for a law-independent reason, so no choice of curve rescues it. Widen that band and the capture becomes fittable. **This is the same slow-stage pedestal already logged as the suspected root cause, now reached from a second direction and quantified.**
  - **⚠ AND THE HARNESS HAS A +3.0 ms ARTEFACT OF ITS OWN, IN THE OPPOSITE DIRECTION — THE 3.6 ms SPREAD LOGGED ABOVE IS REALLY ABOUT 6.6.** Run against a FIXED attack the retrigger plan returns **14.4 ms at a 0.05 s gap falling to 11.4 at 5 s**: a spread out of a kernel with none, because at a short gap the release is still moving and the `rest` the fit measures against moves with it. Every t63 spread this plan reports — ours or a reference's — sits on that, and the script now says so instead of calling `retrigger` a flat control. **An earlier note in this log put the floor at ~2 ms; that was an estimate, this is the measurement.**
  - **WHAT IT BUYS, AND THE NUMBER I DELIBERATELY DID NOT CHASE.** Crest change vs dry on the analog-unit dry Vox at matched median GR (2/4/6/8 dB): **−0.37/+2.94/+5.02/+6.67 → −0.34/+2.96/+4.58/+5.49**. Real, and still short of the reference (**+1.57 dB at 9.8 dB GR**). ⚠ Crest **alone** is matched at `ATTACK_LIT_S` ≈ **0.5 ms** (+1.48 at 8 dB) — an effective **~0.6 ms** attack in program, which is not an LA-2A at all and is flatly contradicted by the **4.6–8.2 ms** this same unit measures. That would be the right number from the wrong mechanism, hiding the release defect. **The constants are anchored to the reference's own measured endpoints instead, and the residual is left visible.**
  - **THIS IS NOT JUST "A FASTER ATTACK", AND ONE MEASUREMENT SEPARATES THEM.** A fixed attack fast enough to move crest also clamps the transient the LA-2A is loved for letting through. On a burst from 3 s of silence vs. the same burst 0.4 s after one (first 5 ms, gain vs. input): fixed 10 ms **−0.18 / −5.12 dB**, fixed 1 ms **−0.90 / −5.97**, program-dependent 10/4.5 **−0.19 / −5.89**. The program-dependent cell keeps the dark onset **indistinguishable from the 10 ms fixed attack** while catching the lit one **harder than a fixed 1 ms attack does**. Fixed-fast buys the second column by giving up the first.
  - **⚠ COEFFICIENTS ARE BLENDED, NOT TIME CONSTANTS — AND THAT IS A MEASURED CHOICE, NOT THE CHEAP ONE.** Interpolating tau costs an `exp` per sample and, at matched endpoints, does less: tau-blended 10/4.0 leaves **+5.82 dB** at 8 dB GR against **+5.49** for coefficient-blended 10/4.5. Blending coefficients puts more of the range near the lit end, which is where program material actually sits — **hNorm runs 0.73–0.87 on real speech and never approaches the dark end at all**.
  - **⚠ A DC TEST FAILED FOR A REASON THAT WAS NOT THE DC BLOCKER, AND THE WINDOW WAS THE BUG.** `la2aDcBlock.test.js` read residual DC over a 2 s tone skipping 1 s and got **−136.0 dBFS** against a −140 assertion. The blocker is fine: the residual keeps falling with tone length — **−136.0 / −145.8 / −154.0 / −166.3 dBFS at 2 / 3 / 4 / 6 s**, against −56.9 bypassed — because the slow release runs to 5 s and the LDR memory to 8, so the envelope is still creeping long after it is audibly settled, **and the creep IS a DC term**. A 2 s tone read from 1 s therefore pins the ATTACK's early trajectory, not the shaper's offset, and the new attack duly moved it. Now read from **3 s of a 4 s tone**; `rms` is unaffected and keeps the shorter window.
  - **⚗⚗ THE PEAK REDUCTION TAPER, RE-FITTED AGAINST A REAL LA-2A EMULATION — AND IT IS LINEAR.** Five LALA ramps at knobs 30/45/60/75/90 give T1 (the input level at which reduction reaches 1 dB) of **-5.43 / -13.01 / -20.67 / -28.07 / -35.67 dBFS**: spacings of 7.58 / 7.66 / 7.40 / 7.60 dB per 15 knob units, which is a straight line. Pinning the exponent to exactly 1 fits BETTER than leaving it free (**rms 0.053 against 0.090 dB**), so linearity is measured, not assumed. **`SC_DRIVE_MAX_DB` 36.24 -> 23.55, `SC_DRIVE_SPAN_DB` 105.9 -> 50.36, `SC_TAPER` 0.4247 -> 1.0** — 0.504 dB of side-chain drive per knob unit. The old LAEA-fitted law was **5.6 to 13.2 dB too hot at every position** and spanned 106 dB where the reference spans 50.
  - **⚠ THE TOP OF THE KNOB NOW DOES LESS, AND PRESETS DRIFT.** Max drive falls 54.24 -> 41.55 dB. Preserving each factory preset's old drive would need knobs of 64.7 / 84.2 / 90.0 for the current 45 / 60 / 65, and the **75** preset would need **101 — off the travel**. That is the finding, not a bug: the old law reached a depth a real unit does not. **Presets are deliberately NOT migrated yet.** Migrating by drive is wrong while the ratio is still unsettled (ours drifts 2.88-3.30:1, LALA is a fixed 2:1, CLA-2A a fixed 4.1:1), and migrating twice is worse than once — the re-audition belongs at the END of the sequence.
  - **⚠⚠ THE TWO EMULATIONS DISAGREE, ON BOTH AXES, AND NEITHER IS HARDWARE.** LALA: ratio **2.0:1**, taper **linear**. CLA-2A: ratio **~4.1:1** (slope 0.756, held across every knob), taper **compressive** — its threshold moves 16 dB between knobs 45 and 60 but only 4.5 dB between 75 and 90. Ours sits between them on ratio and, uniquely, **drifts with drive where both references hold theirs fixed**. So there is no single "LA-2A knob law" to recover; adopting LALA's is a CHOICE and is recorded as one. ⚠ Worth weighing against it: the documented compress-mode ratio is ~3:1, which **CLA-2A's 4.1 is nearer than LALA's 2.0**.
  - **⚠ TWO TESTS FAILED FOR THE RIGHT REASON AND BOTH WERE HARDCODED KNOB POSITIONS** — the same brittleness that bit `la2aTube.test.js` earlier. The DC-blocker test asserted an absolute DC level at `peakReduction: 60`; the knob is DRIVE, so re-fitting the taper moved what 60 means. Re-anchored to **84**, where the new law puts the drive 60 used to carry (33.6 dB), so the valves see the level the file's measurements were derived at. The makeup-clamp test asserted that deep LIMIT settings **exceed** the +24 dB Gain knob — a regime that existed only because the LAEA law reached 54 dB of drive. At 41.6 dB the deepest setting asks 19.5 dB and the knob covers it, so the clamp assertion is gone and the undershoot rule is now **conditional on the clamp actually binding**: an unclamped solve is supposed to LAND on the source peak, and asserting undershoot failed a correct result by 0.001 dB.
  - **⚠ KNOWN BUG, NOT YET FIXED: the ramp fitter's gap exclusion does not reach `rampCurve`.** CLA-2A's T1 came back at **-62.57 dBFS at every knob**, which is exactly the ramp level at t=20 s — the first Waves demo mute. The mute reads as infinite reduction and the 1 dB crossing latches onto it. The curves themselves are unaffected and the ratio cross-check above was read from them directly, but no CLA-2A taper number can be trusted until this is fixed.
  - **⚗⚗ PROGRAM-DEPENDENT ATTACK CONFIRMED BY MEASUREMENT — Waves CLA-2A, `retrigger.wav`.** The same test step, varying only how recently the cell was lit: t63 of **4.6 ms at a 0.05 s gap, 5.0 ms at 0.5 s, 8.2 ms at 5 s**. Shorter gap, faster attack — the direction the physics predicts, a **3.6 ms** spread that clears the ~2 ms control floor our own fixed-attack kernel returns on the same test. The attack also keeps creeping AFTER the initial grab (13.41 → 13.82 dB on a 50 ms burst, 14.13 → 15.54 on a 3 s burst), which is the memory acting on the attack side. **Our model has a fixed `ATTACK_S` and cannot express any of this.**
  - **⚠ AND THE REFERENCE PROVENANCE WAS WRONG ALL ALONG — Analog Obsession ships TWO opto compressors and only LALA is the LA-2A.** The earlier "LAEA" captures are a different unit. That invalidates them for ballistics, and it reaches further: **`SC_DRIVE_MAX_DB` / `SC_DRIVE_SPAN_DB` / `SC_TAPER` were fitted to eight LAEA captures**, so the Peak Reduction taper — the knob-to-drive law the whole plugin is calibrated through — is fitted to a device that is not an LA-2A emulation. Re-fitting it against LALA or CLA-2A is now its own job.
  - **CROSS-CHECK, LALA vs CLA-2A vs OURS.** static ratio **2.00:1** (LALA, ~5 dB GR) / **3.94:1** (CLA-2A, ~15 dB GR) / 2.88–3.30:1 (ours) — the spread is consistent with a drive-dependent ratio, which all three have. Attack t63 **<2 ms (unresolvable)** / **3.8–8.2 ms** / 10 ms. Release `fast%` **3–4 %** / **47 %** / **65 %**. Release memory, GR remaining at +2 s across a 200x burst sweep: **none** / **0.49 → 0.83 dB** / 0.32 → 1.65 dB. **Both references attack faster than we do and carry far less release memory than we model; they disagree with each other on `fast%`, which is most likely the drive difference.**
  - **⚠ THE TOOLING NEEDED TWO FIXES BEFORE ANY OF THIS WAS READABLE.** Demo plugins mute on a timer — Waves inserts a second every twenty — and a muted second inside a measurement window does not look like an error, it looks like a compressor clamping to nothing. Affected events are now **skipped and named**, not read. Worse, those mutes **railed the alignment**: seven seconds of silence the stimulus does not have dominated the log-envelope distance and the search pinned itself at **−4394 against a ±4410 limit**, producing 22 dB of reduction half a millisecond after a step and negative reduction during a release. The cost function now excludes dead regions, the window is wider, and the fit refines to the sample.
  - **⚗ A USABLE LA-2A-LIKE BALLISTICS CAPTURE AT LAST — AND IT REVERSES THE FIX I WAS ABOUT TO RECOMMEND.** Three capture attempts were needed. The first two were not opto compressors at all: ratio **5.35–5.99:1**, attack faster than the probe could resolve, release **81 % gone in 100 ms and complete in 200 ms**, and — decisively — the release trace after a 50 ms burst was *bit-identical* to the one after a 10 s burst. A T4 photocell cannot do that; it is the one behaviour the part is famous for. Signature fits an **1176/FET at ~8:1**, i.e. the wrong plugin. The third capture is a different animal: ratio **2.00:1** dead linear, progressive knee, and a genuinely slow release.
  - **THE MEASURED REFERENCE BALLISTICS, against ours:** attack **faster than any probe could resolve (<2 ms at every frequency)** against our `ATTACK_S` of 10 ms; release **3–4 % gone within 100 ms** against our `FAST_FRACTION` of **65 %**, decaying over ~1.5 s and complete by 5 s — a single slow stage with essentially **no fast stage at all**; and a side-chain that is **HF-tilted**, giving **+2.5 dB more reduction at 3 kHz than at 100 Hz** (4.03 / 4.48 / 4.55 / 4.81 / 6.53 dB at 100 / 200 / 400 / 1000 / 3000 Hz) where **ours tilts the other way** (6.77 / 7.50 / 7.33 / 6.84 / 6.51 — peaking at 200 Hz and falling toward 3 kHz).
  - **⚠⚠ MY EARLIER RECOMMENDATION — `FAST_FRACTION` TOWARD 1.0 — WAS BACKWARDS, AND ONLY A MEASUREMENT COULD HAVE CAUGHT IT.** It came from sweeping the constant and watching crest improve, which it does; but the reference sits at the *opposite end* of that axis (4 % fast, not 100 %). Adopting the reference's release **alone** makes us markedly WORSE — crest change at 8 dB of gain reduction goes **+7.32 → +10.30 dB**. The sweep had found a real correlation and the wrong cause: raising `FAST_FRACTION` makes the envelope more responsive overall, which papers over a slow attack rather than fixing it.
  - **THE ATTACK IS THE CAUSE.** Crest change vs dry on the Vox dry at matched median GR (2 / 4 / 6 / 8 dB): shipping **−0.93 / +2.69 / +5.24 / +7.32**; `FAST_FRACTION` 1.0 alone **−0.20 / +1.34 / +2.46 / +3.23**; attack 2 ms alone **−1.26 / +1.03 / +2.43 / +3.26**; and the reference's shape on both axes — slow single-stage release plus a **1 ms** attack — **−1.07 / +0.75 / +1.54 / +1.70**. That last row is the only one whose error stops growing with depth, which is the qualitative fix and not just a smaller number. For scale, a reference capture at **9.83 dB** of gain reduction measured **+1.57**, so the configuration lands roughly where a real one sits.
  - **⚠ THE REFERENCE'S IDENTITY IS STILL NOT CONFIRMED.** Fits an LA-2A: slow single-stage release, progressive knee, HF-tilted side-chain. Does not fit: an attack under 2 ms against the documented ~10 ms, **no program dependence anywhere** (release identical across a 200x burst-length sweep, no measurable attack memory), and a suspiciously exact 2.00:1 with 2.50 dB per 5 dB step three times running. The coherent reading is that the real cell's attack IS fast and the "10 ms average" is an average over the memory behaviour — which we do not model at all — but that is a hypothesis, not a measurement.
  - **⚗ FIRST REAL DRY/WET PAIRS ARRIVE — `npm run la2a:pairs`, and the ledger's top-ranked unblock is now partly done.** Two matched pairs: a **UAD Anniversary Edition** capture (a plugin, i.e. a reference, NOT hardware) and an **analog LA-2A of unknown provenance, no other processing**. Both sample-aligned, so the applied gain envelope is directly recoverable by least squares in 1.45 ms blocks — `g[k] = <wet,dry>/<dry,dry>` — rather than inferred. **⚠ LABEL PROVENANCE OR THE DATASET LIES:** the two arrived together and read as one set; they disagree exactly where it matters, and a plugin capture is not evidence about hardware.
  - **⚠⚠ OUR COMPRESSOR EXPANDS CREST FACTOR WHERE BOTH REFERENCES COMPRESS IT.** Crest is scale-invariant, so a hand-tuned makeup cannot distort it — the most robust number in the set. At matched median gain reduction: analog unit **15.93 → 15.42 dB** (−0.51) against ours **+0.21**; UAD **15.38 → 12.91** (−2.47) against ours **+2.70**. This is the user-reported "transients are way more prominent in ours", quantified, and it is the same root cause as the peak-referenced auto-makeup problem earlier in this session — the lookahead control treated the symptom.
  - **THE CAUSE IS THE BALLISTICS, NOT THE GAIN COMPUTER.** Our **static** curve on a 3 s-per-step staircase is **0.720 dB/dB (3.58:1)** — steeper than either reference. Our **dynamic** slope on the same speech is **0.449** (UAD) and **0.401** (analog), against the references' **0.569** and **0.651**. We deliver ~62 % of the level-tracking our own curve specifies. Ruled out by sweep: **knee** (20 → 2 dB moves the slope 0.449 → 0.462, nothing), **attack** (10 → 1 ms, 0.449 → 0.462, helps trajectory RMSE 1.30 → 0.91 dB and no more), and **lookahead** — which improves onset RMSE but by adding **pre-onset ducking neither reference has** (at −8.7 to −2.9 ms both references match our *baseline* exactly), and still cannot reach their onset depth. **The hardware says the lookahead is the wrong mechanism for this.**
  - **IT IS THE SLOW STAGE BECOMING A STATIC PEDESTAL.** On continuous speech the LDR memory charges, the slow tail stretches toward seconds, and `grSlow` settles into a near-constant reduction applied uniformly — to quiet parts as much as loud — which does nothing for peaks and pulls the body down. Two independent levers confirm it: slow tail **0.5–5 s → 0.05–0.3 s** gives slope **0.571**; `FAST_FRACTION` **0.65 → 0.92** gives **0.562** (references: 0.569 / 0.651). **⚠ BOTH CONTRADICT THE DOCUMENTED T4** (50 % recovery in 50–60 ms then a 0.5–5 s phosphorescent tail), which `FAST_FRACTION`/`FAST_RELEASE_S` exist to hit — so the SPLIT is likely wrong rather than the numbers, and that is a structural change, not a constant tweak. **Not applied; it is a character decision.**
  - **⚠ AND THE BALLISTICS DO NOT CLOSE IT ENTIRELY.** With the slow stage removed and the fast release swept, crest bottoms out at **13.73 dB** against the UAD's 12.91 — **0.83 dB residual**, floor reached by 10 ms and rising again below it, while the slope **overshoots** (0.668 vs 0.569). Something beyond the gain envelope is still missing.
  - **⚠ A PEAK-ROUNDING CLAIM I MADE AND THEN HAD TO WITHDRAW — THE LEVELS WERE NOT MATCHED.** The residual transfer curve (reconstruct `dry*g`, ask where the real output sits below it) is the right tool: a linear time-varying gain **cannot** round a peak, so it isolates the static nonlinearity from the compression exactly. First run showed the analog unit rounding **−0.31/−0.48/−0.86 dB** at −8/−6/−4 dBFS and ours doing nothing — but ours was running at **unity gain while the reference carried its makeup**, so our output never reached those bins. Makeup sits BEFORE the output stage, so it IS the drive. Re-run with the reference's makeup applied, **ours rounds MORE** (−0.42/−0.66/−0.71 at −10/−8/−6). The script now always applies it. Crest barely moves either way (18.13 → 18.08), so the output stage is not where the missing dB is.
  - **A VALIDATION LEDGER NOW SITS ABOVE THE TWO TUBE CONSTANTS**, because both of the errors above got through a file where *every constant was individually well documented*. What was missing was anything saying what the STAGE rests on. The ledger is that: four things validated against something outside the model (the paper's qualitative "the valves are not dominant"; H2 at **one** operating point; the **one-sided** <0.5 % no-compression bound, 0.128 % at true nominal; and the negative result that the reference emulation has no output stage), against ten that are not — H2 vs level (the model asserts 1 dB/dB from the tanh and **one** level has ever met hardware), H2 vs frequency (flat by construction; only the median across all 30 is transcribed, so per-frequency hardware H2 is unknown), the **+12.4 dBFS knee** (no data at all, and it moved 4 dB as a free rider on the H2 re-fit), behaviour under heavy drive, the curve shape, the topology, H3/H4 from this stage, and that **no comparison to a real unit has ever happened**. Headline: **one external anchor and one one-sided bound.** It also records that most of the tube tests assert DIRECTIONS rather than magnitudes — self-consistency, not validation — and that **adding a test cannot move a row from the second list to the first; only a measurement can.** Ranked next steps: a bench capture (unblocks four rows at once), then transcribing the paper's **H4** column (H4 is even, so it is this stage's, and it pins the (drive, bias) pair outright with no new measurement), then the per-unit per-frequency H2.
  - **⚠ AND THE SPEC TEST'S PROBE WAS 3 dB LIGHT TOO**, same cause as the H2 tests: `lin(-18)` as a bare amplitude against a spec quoted at a nominal operating level. Corrected to nominal RMS — **0.090 % → 0.128 %**, still comfortably inside the 0.5 % bound, and now the number the ledger cites is the number a test produces.
  - **⚠⚠ SUPERSEDED AGAIN — `TUBE_DRIVE_LIN` IS 0.2388. THE 0.381 FIT WAS RUN AT THE WRONG OPERATING POINT AND CAME OUT 4.02 dB HOT.** Prompted by a question with no bug behind it: *"how did we derive the current H2 level generated by tanh?"* Tracing it found the target sound and the measurement not. **(1) THE OPERATING POINT.** The fit recorded *"our Peak Reduction 54 for 6 dB GR"*. PR 54 produces **8.4 dB at 1 kHz and 9.2 dB at 250 Hz**; 6 dB lands near **PR 48**. The knob is side-chain DRIVE into a fixed threshold, and the 80 Hz side-chain high-pass makes one position mean different reduction at different frequencies — so an operating point has to be SOLVED FOR, never assumed. Fitting with ~2.5–3 dB too much reduction means the valves saw that much less level, so the drive that hit −63.80 dBc there is hot where the paper actually measured: **0.381 gives mean H2 −59.78 dBc against the −63.80 target.** Re-solving per frequency at 6.0 dB gives **0.2388**, mean H2 **−63.80**. **(2) THE FREQUENCY EXCLUSION WAS AN H3-FOR-H2 MISREAD.** The old note fitted at 250 Hz and 1 kHz only, because the detector's own ripple supposedly swamped H2 at the low tones at "−47 to −50 dBc" with the tanh bypassed. Bypassed, **H2 there measures −83 to −88 dBc — 25 to 55 dB BELOW the tanh's contribution, not above it.** What sits at −51 to −66 dBc bypassed is **H3**, which is the detector doing exactly what the `cellMod` note describes (a 2f ripple on an f carrier lands at f and 3f). All the tones are usable and the new fit spans them. **(3) CORROBORATION NOBODY AIMED AT.** H3−H2 was not a fit target and moved TOWARD the paper: median **+21.4 → +25.4 dB** against the six units' **+25.7**. THD stays in band at every frequency (1.34–2.13 % against 0.94–4.22 %). **(4) THE DERIVATION IS NOW A SCRIPT** — `npm run la2a:h2:refit`, `-- --fit` to re-solve — *because* the previous one lived only in prose and could not be re-run, which is how both errors survived a release. A test pins the operating point as well as the number.
  - **⚠ `TUBE_BIAS` = 0.06 WAS NEVER DERIVED, AND H2 IS SET BY THE PAIR.** For a biased tanh at these drives H2 goes as `drive² · tanh(bias)`, so −63.80 dBc defines a **curve** in (drive, bias), not a point — one target, two constants. Traced: before the Tube Drive knob was removed the code read `tubeBias = 0.2 * amount` with `amount` the knob (default **0.3**), so 0.2 × 0.3 = 0.06 was **the knob's default position, frozen when the knob went**; neither the 0.2 nor the 0.3 has a derivation anywhere in the history. Measured, pairs that all hit the target: bias 0.02 → drive 0.725, H3 −69.2 dBc; **0.06 → 0.239, −88.3**; 0.40 → 0.038, −125.3 — and under +24 dB of makeup their H2 spans **−42.9 to −33.8 dBc**. So the held constant decides everything about the stage except the quantity that was fitted. It is kept, and now says so: the fit landing inside the paper's other two columns with it held is evidence it is not badly wrong, and is not a derivation. **Settling it needs a second even-order measurement — H4 — which is not transcribed in this repo.**
  - **⚠ THE TUBE TESTS' "NOMINAL" PROBE WAS 3 dB LIGHT.** `tone(1, lin(-18))` uses −18 dBFS as a **peak** amplitude; `NOMINAL_DBFS` stands in for +4 dBu via the EBU alignment level, and both of those are **RMS** figures for a sine. Harmless in the direction-and-ratio tests, which is most of the file, and not harmless in the two that compare against the paper's absolute THD and H2 — those now use `lin(-18) * √2`. At the corrected probe and a solved 6 dB: **THD 1.392 %, H2 −64.1 dBc, H3−H2 +25.9 dB.**
  - **⚠ SUPERSEDED — `TUBE_DRIVE_LIN` IS 0.381, RE-DERIVED AGAINST THE PAPER'S H2 COLUMN.** It was pinned at **0.7**, the old knob's default, because the LA-2A's published **under 0.5% THD** spec is a total-THD figure and this stage was the plugin's only distortion — so the one position on the knob's travel consistent with the unit was also the one that kept the stock patch bit-identical. Once the cell carries the odd content that target is the wrong quantity: the valves are only responsible for the small **even** component now, and 0.7 overshoots the paper's H2 by **5.5 dB**. Fitted to the median of all 30 of the paper's H2 measurements (**−63.80 dBc**), 0.381 gives −63.98 at 250 Hz and −63.60 at 1 kHz, mean **−63.79**. The knee moves +3.1 → **+8.4 dBFS** (21.1 → **26.4 dB** above nominal), so the valves saturate later — they still saturate, which is what stops the makeup running away the way LAEA's does. **The stock patch is no longer bit-identical, deliberately.**
  - **⚠ FITTED AT 250 Hz AND 1 kHz ONLY**, because the compressor's OWN gain ripple swamps H2 at 80 / 120 / 125 / 160 Hz — it sits at **−47 to −50 dBc** there with the tanh bypassed *and* the cell modulation off, so it is pre-existing detector behaviour this constant cannot move. That was briefly mistaken for the cell modulation's own even content; the control that settled it was re-running at `cellMod: 0` and differencing, which came back at **0.0–0.2 dB**.
  - **⚠⚠ A HARDWARE STUDY OVERTURNS THE PREMISE: THIS STAGE MODELS THE WRONG PART OF THE UNIT.** A. Moore, *"Objective Analysis and Perceptual Evaluation of LA-2A Compressors and Vocal Recordings,"* J. Audio Eng. Soc. **74**(1/2):61–72 (2026), doi:10.17743/jaes.2022.0240 — **six hardware units** (three vintage Teletronix, three UA reissues), THD at five tones 63 Hz–1 kHz, +4 dBu in, **6 dB of gain reduction**. Against ours at the same operating point (1 kHz, −18 dBFS in, our PR 54 for 6 dB GR): **six real units 0.94–4.22 % THD with H3 sitting +16 to +44 dB ABOVE H2** (median 2.19 %, +25.7); **this model 0.132 % with H3 16.3 dB BELOW H2.**
  - **THREE ERRORS, AND ONLY THE FIRST IS A CONSTANT. (1) MAGNITUDE** — ~17× too clean at the normal operating point. **(2) ORDER BALANCE** — hardware is ODD-dominant, we are EVEN-dominant, a **42 dB error in H3/H2**, and no value of `TUBE_DRIVE_LIN`/`TUBE_BIAS` fixes it because a biased tanh cannot be strongly odd-dominant *and* biased. **(3) DIRECTION AGAINST COMPRESSION** — measured on our kernel, THD **falls** 0.271 / 0.132 / 0.063 / 0.030 % across 0 / 6 / 13 / 24 dB of GR; the hardware **rises**, from the <0.5 % no-GR spec to 0.94–4.22 % at 6 dB GR.
  - **THE PAPER NAMES THE MECHANISM AND IT IS NOT THE VALVES:** *"the primary contributor to THD during GR is likely the T4 electro-optical attenuator… the Class A valve stages (typically 12AX7 and 12BH7) are generally operated near their most linear region in this topology and are therefore unlikely to be the dominant source of distortion."* Our falling-THD-with-compression behaviour — recorded above as hardware-faithful — is a correct consequence of putting the nonlinearity in the OUTPUT STAGE, which is the wrong place. **The fix was structural — a redesign, not a retune — AND IT SHIPPED; see the T4 cell modulation below.**
  - **⚗ A SPIKE PUT THE NONLINEARITY AT THE CELL AND IT LANDS ON THE PAPER ON BOTH AXES AT ONCE — `cellDrive`, default 0, off and bit-identical.** A symmetric (unbiased) `tanh` applied to the signal AFTER the attenuation and BEFORE the makeup amp, drive proportional to gain reduction. Odd by construction, so the even content stays the tube stage's `TUBE_BIAS` — the cell supplies the dominant odd, the valves the small even. At 1 kHz / −18 dBFS / 6 dB GR: **THD 0.133 → 2.148 %** against the paper's median **2.19 %**, and **H3−H2 −16.3 → +25.3 dB** against its median **+25.7**. All five of the paper's frequencies land inside their own measured ranges. Neither number was tuned to the H3/H2 axis; hitting it is the evidence the structure is right.
  - **⚠⚠ AND THE EXTRAPOLATION IS NOT SHIPPABLE, WHICH IS THE SPIKE'S REAL FINDING.** The paper measures ONE depth — 6 dB of GR — and everything past it is the drive law's invention. It runs away: **THD 0.27 / 2.15 / 7.98 / 13.41 / 17.84 % at 0 / 6 / 13 / 19 / 24 dB of GR**, and against the current model on 35 s of real narration (level-matched) the difference goes **−17.5 dBc at 2.7 dB of GR to −6.8 dBc at 19.5 dB** — a fifth of the signal by amplitude. **OptoSmooth is routinely used at 10–20 dB of reduction, so the paper's operating point is the shallow end of where this plugin actually lives.**
  - **⚗ LISTENING FIXED IT, AND WHAT IT FIXED WAS THE SLOPE, NOT THE MAGNITUDE.** The linear-in-GR law was rejected by ear at Peak Reduction 60 as far too much; scaling the whole law down to taste (0.42x) sounded closer and **broke the measurement** — 0.43 % THD at the paper's 6 dB, BELOW the quietest of the six units, H3−H2 +10 against a measured window of +16 to +44. **The two disagreed because they were at different depths**: the paper measures 6 dB of GR, the listening test ran at 10.2 dB average and 19.7 dB peak, so the ear was judging an extrapolation rather than the calibration.
  - **A SATURATING DEPTH LAW SATISFIES BOTH.** `u = CELL_U_MAX · (1 − exp(−gr/CELL_GR_TAU_DB))`. Measured at 1 kHz / −18 dBFS: **0.271 % at 0 GR** (under the <0.5 % spec), **2.114 % / +25.2 dB at 6 dB GR** (paper median 2.19 % / +25.7), then **2.98 / 3.12 / 3.15 %** at 13 / 19 / 24 dB — every depth past the measurement now sits INSIDE the 0.94–4.22 % band the six units span, instead of climbing out of it to 17.8 %. On narration it is **−14.5 dBc** from the current model against −16.4 for the by-ear favourite and −9.9 for the rejected one.
  - **⚠⚠ THEN LISTENING REJECTED THE SATURATING LAW TOO, AND THAT SETTLES IT: THE MECHANISM IS WRONG IN KIND, NOT IN AMOUNT.** Measured on the same narration at PR 60 (10.2 dB avg GR): a **steady tone at the same gain reduction shows 5.27 % THD (−25.6 dBc)** while **the same settings on speech add 18.9 % (−14.5 dBc)**. **Speech is 11.1 dB worse than the tone measurement predicts** — that gap is intermodulation, because a memoryless waveshaper distorts every pair of partials against every other and speech has hundreds where a sine has one. **A waveshaper calibrated to a sine-THD target is ~11 dB hotter on program material than the number it was calibrated against, and no depth law fixes that.** Two listening sessions rejected it under two different depth laws, which is what that looks like from outside.
  - **THE PAPER'S OWN MECHANISM IS NOT A WAVESHAPER, AND THAT IS THE THING TO BUILD NEXT.** It describes *"time-varying distortion components that are particularly prominent during attack and release transitions"* from *"the nonlinear relationship between lamp brightness and photocell resistance"* — the **GAIN PATH being modulated**, not the waveform being bent. ⚠ **The two are indistinguishable in the paper's measurement and completely different on program material**: for a steady tone at f, a detector rippling at 2f modulates the gain and puts sidebands at f and 3f, which reads as odd-order THD; on speech the same mechanism puts sidebands at the ENVELOPE rate, close to each partial — movement and grit rather than broadband harshness. **This also explains the LAEA capture**: 0.06 % odd-order-only content appearing only while the cell works IS gain modulation, which is why it sounds unobjectionable at a THD figure this spike cannot reach without sounding broken.
  - **⚗ SPIKE 2 — GAIN MODULATION — HITS THE PAPER AND COSTS A THIRD AS MUCH ON SPEECH.** `cellMod`, default 0, off, bit-identical. The detector's own ripple modulates the gain: `rect/env − 1` as a fraction of the smoothed envelope, depth saturating with gain reduction. Odd by construction (a detector rippling at 2f on a carrier at f gives f and 3f), and on speech the ripple follows the real envelope so the sidebands sit close to each partial instead of spraying broadband IMD. At 1 kHz / −18 dBFS: **0.271 % at 0 GR**, **2.163 % / +24.9 dB at 6 dB GR** (paper median 2.19 / +25.7), then 2.93 / 3.12 / 3.19 % at 13 / 19 / 24 dB — all inside the six units' 0.94–4.22 % band. All five paper frequencies in range.
  - **THE DECISIVE COLUMN IS THE SPEECH PENALTY** — how much worse a mechanism is on program than its own tone-THD predicts, measured on 35 s of narration at PR 60 against a tone at matched GR: **waveshaper tone 5.27 % → speech 18.9 % (−11.1 dB); gain modulation tone 4.02 % → speech 8.7 % (−6.7 dB)**. On the rendered A/B the total difference from the shipping model is **−25.0 dBc**, against −16.4 for the waveshaper setting auditioned as "closer to usable" and −14.5 for the one rejected outright. **So it is SUBTLER on program than the version chosen by ear while being CORRECT where the hardware was measured** — the combination neither waveshaper setting could reach.
  - **⚗ `TUBE_DRIVE_LIN` RE-DERIVED AGAINST THE H2 COLUMN: THE ANSWER IS 0.381, AND IT IS DELIBERATELY NOT APPLIED.** With the cell carrying the odd content the valves are only asked for the small even component, which is what the paper says they do and what nothing else in the model can make — measured, **the cell modulation adds 0.0 to 0.2 dB of even content at every frequency, i.e. none.** Fitted to the median of all 30 of the paper's H2 measurements (**−63.80 dBc**): at 0.381 the model gives −63.98 at 250 Hz and −63.60 at 1 kHz, **mean −63.79**, with THD and H3−H2 still in range (2.15 %, +30.1 dB).
  - **⚠ FITTED AT 250 Hz AND 1 kHz ONLY — the compressor's OWN gain ripple swamps H2 at 80 / 120 / 125 / 160 Hz**, sitting at −47 to −50 dBc there with the tanh bypassed AND the modulation off. That is pre-existing detector behaviour `TUBE_DRIVE_LIN` cannot move. ⚠ **It was briefly mistaken for the cell modulation's own even content**; the control that settled it was rerunning at `cellMod 0` and differencing.
  - **⚠⚠ NOT APPLIED BECAUSE IT IS COUPLED TO THE ARCHITECTURE, AND TWO TESTS SAY SO.** With `cellMod 0` the tanh is the plugin's only distortion, so its TOTAL THD matters rather than its H2 alone, and 0.381 takes nominal THD **0.271 % → 0.150 %** — still inside the <0.5 % spec 0.7 was fitted to, and a move AWAY from the hardware's 0.94–4.22 % once the cell works. `la2aDcBlock.test.js` ("the shaper generates some" DC) and `la2aTube.test.js` ("saturation follows input level") both **correctly fail** at 0.381: they exist to pin *the tanh is this plugin's distortion source*, which is exactly what the cell architecture overturns. **0.381 the moment the cell modulation ships, with those two tests re-derived; 0.7 until then.**
  - **⚠ STILL UNMEASURED PAST 6 dB.** The saturation constants are shaped to one measured depth, exactly as before. And H3−H2 drifts to +46.6 dB at deep compression, outside the +16 to +44 window, because the cell's odd content grows while the tube sees less level and makes less even.
  - **KEEP THE PLACEMENT, DROP THE SHAPE.** At the cell, scaling with gain reduction — both survive. What must change is that the distortion should come from **modulating the gain** (letting the detector's ripple through rather than smoothing it away) rather than from bending the waveform. **Not built.** The waveshaper stays in the file, off, as the record of why.
  - **⚠ THE SATURATION POINT AND TIME CONSTANT ARE SHAPED TO ONE MEASURED DEPTH PLUS ONE LISTENING SESSION**, which is better than one measured depth alone and is not the same as evidence. THD at 12 / 18 / 24 dB of GR settles it. ⚠ H3−H2 also drifts out of the measured window at depth (+47 against +16 to +44) — the cell's odd content keeps growing while the tube sees less level and makes less even.
  - **⚠ THE `1/p` TERM IS THE SUSPECT AND THE EVIDENCE CANNOT ADJUDICATE.** Without it, THD PEAKS at ~6 dB of GR and falls away again, contradicting the one direction the paper states outright. With it, THD rises monotonically and overshoots badly by 20 dB. **Both laws fit the single measured point equally well and disagree everywhere else.** What settles it is THD at 12 / 18 / 24 dB of GR — one more bench measurement or a second source. Until then the depth law past 6 dB is a guess with a plausible shape, and that is why this stays off.
  - **⚠ THIS PARTLY REHABILITATES LAEA AND RETRACTS THE FRAMING ABOVE.** LAEA's structure — linear valves, odd-order-only content that appears only while the cell works — is *qualitatively what the paper describes the hardware doing*. Its magnitude is ~30× too low (0.06 % against ~2 %), so it still cannot calibrate anything, but "LAEA has no output stage" is a fact about a stage the real unit barely uses. **Ours is the model that is structurally out of line, not LAEA's.**
  - **THE T4 CELL'S GAIN MODULATION SHIPS, AND IT IS THE PLUGIN'S DOMINANT DISTORTION TERM NOW.** The gain the cell applies is not perfectly smooth: it ripples with the signal's instantaneous level around the envelope the detector has smoothed. On a steady tone at f the detector ripples at **2f**, and a carrier at f times a 2f ripple puts sidebands at f and **3f** — odd content, which is what the hardware shows and what a biased tanh structurally cannot make. `cellMod` is a **measurement bypass, not a control**: nothing in the app sets it, 0 recovers the pre-cell build for differencing, and it is absent by construction at zero gain reduction.
  - **MEASURED AT THE PAPER'S OPERATING POINT, THE MODEL IS NOW INSIDE THE HARDWARE'S BAND ON BOTH AXES.** 200 Hz, −18 dBFS, Gain 0, PR 54 (7.0 dB GR): **THD 1.51 %, H3 sitting +26.0 dB over H2**, against six real units at **0.94–4.22 %** and **+16 to +44** (median 2.19 %, +25.7). And the direction is right — at Gain +12 into a −12 dBFS tone, THD across PR 0 / 40 / 70 / 90 runs **1.58 / 1.48 / 2.04 / 2.09 %** where the valves alone run 1.58 / 0.80 / 0.17 / 0.11. **The dip at PR 40 is real and is the two mechanisms crossing** — the valves are still losing more than the cell has yet gained — so the shipping test asserts the endpoints rather than monotonicity, which the sum does not have.
  - **THE DEPTH SATURATES IN GAIN REDUCTION, AND THAT IS DERIVED RATHER THAN CHOSEN.** A depth linear in grDb hits the paper's point and then runs away — **9.3 % THD by 24 dB of reduction**, far outside anything measured. `CELL_MOD_MAX = 0.1225` / `CELL_MOD_TAU_DB = 5.505` level off inside the six units' band and stay there: across PR 0 / 30 / 54 / 70 / 85 / 100 (0.00 / 0.05 / 7.04 / 14.07 / 19.91 / 25.18 dB of GR) THD reads **0.145 / 0.146 / 1.511 / 1.943 / 2.055 / 2.092 %**.
  - **⚠ IT IS CALIBRATED AT ONE DEPTH, AND THE TOP OF THE TRAVEL IS EXTRAPOLATION.** The paper measures **6 dB of gain reduction and nothing else**, so the saturation law is a shape chosen to be well-behaved past the data, not a fit to it. By 20 dB of reduction the order balance runs past the six units' spread (**+43.2 and +50.0 against a +44 maximum**) — outside the measured range in a regime nobody measured, which is a statement about the evidence rather than a defect that can be tuned away without more of it.
  - **⚗⚗ OPTOSMOOTH AND SCHEPS NOW SHIP TUBE SATURATION'S CURVE AT BOTH SATURATION STAGES, AND THE MOORE MODEL IS NO LONGER THE DEFAULT.** Auditioned patch: `cellCurve: 'vocalsat'`, `tubeCurve: 'vocalsat'`, cell drive **1.5**, valve drive **0.5**, `emphasis: 100`, lean positive. **⚠ EVERY RENDER MADE BEFORE THIS SOUNDS DIFFERENT.** The fitted `tanh` valve and the T4 gain modulation are both still implemented, still validated, and still selectable — `LA2A_LEGACY_PATCH` reproduces the previous kernel exactly and a test pins it. **⚠ THE MOORE CALIBRATION VALIDATES `gainmod` ONLY and must not be cited for the shipping patch**, which rests on a listening decision and says so.
  - **HOW FAR THE NEW DEFAULTS SIT FROM THE MOORE DATA, MEASURED — asked after the switch, and the answer is "a long way, on two axes".** At the paper's operating point (6.0 dB GR **solved per frequency**, +4 dBu in, its five tones), median **THD 0.29 %** and **H3−H2 −9.4 dB** against the legacy model's 1.96 % / +26.8 and six hardware units at **0.94–4.22 % (median 2.19)** / **+16 to +44 (median +25.7)**. **⚠ TWO DEPARTURES, AND THE SECOND IS CATEGORICAL:** it is ~6.8× cleaner and sits **below the quietest of the six units at every frequency**, and it is **EVEN-dominant where the hardware is strongly ODD-dominant** — not merely outside the band but on the other side of zero. **⚠ SPEECH AGREES, WHICH IT NEED NOT HAVE:** the ledger's own warning is that tone THD understates a waveshaper by ~11 dB and a gain modulation by −6.7, so this could have reversed. At matched average GR the distortion energy runs **−33.3 / −32.0 / −30.8 / −29.8 dBc** at 3 / 6 / 10 / 14 dB against the legacy **−23.3 / −19.7 / −17.9 / −17.0** — a 10–13 dB gap, narrowed from the tone's 16.6 exactly as the IMD prediction says, direction intact. **⚠ AND IT LANDS NEAR THE PRE-MOORE PROFILE**: the tanh-only build was "17× too clean" with H3 16.3 dB below H2; this is 1.5× hotter and 6.6 dB less even-dominant. Chosen by ear, independently, it returned to the same SIDE of the hardware the measurement once moved the model away from. A fact about the patch, not an argument against it — the ear was asked a different question from the one the paper answers.
  - **⚠ THE CELL WAVESHAPER REJECTED IN 2026 WAS `tanh`, AND THE OLD LEDGER ENTRY OVERSTATED ITSELF.** It read as though waveshapers in general had been ruled out at the cell; what was actually rejected by ear, twice, was *a symmetric unbiased `tanh`* under two depth laws. Its stated reason — a memoryless curve intermodulates, so speech ran **11.1 dB hotter** than its tone-THD figure predicted — is a real finding about **tone-THD CALIBRATION being blind**, not a proof that every curve sounds bad there. Measured at matched tone THD, `tanh` and the SPLIT curve show the **same** speech penalty to within 0.3 dB, so that argument does not discriminate between them; and it is moot for a curve tuned by ear on programme material, which is how this one was arrived at.
  - **THE CELL IS ~95% OF THE PLUGIN'S DISTORTION AND THE VALVE IS ~5%**, which is why the cell selector is the one that changes the sound. Ablated against a clean compressor on speech, INPUT align on, energy re. output: cell-only **−23.8 / −19.4 / −18.0 dBc** at PR 50 / 70 / 85 against valve-only **−34.1 / −32.3 / −31.1**, flat across the knob. **Replacing the valve with a perfectly transparent stage moves total distortion 0.2 dB.**
  - **⚠ A LEVEL-MATCH SOLVE AND AN "EFFECTIVE DRIVE" TABLE WERE BOTH WRONG, AND THE CAUSE IS ONE MEASUREMENT CONDITION.** Both were run at **makeup 0 dB**, and both multiplied the cell knob by the attenuation compensation as though it ADDED drive. It does the opposite — the compensation exists to CANCEL `preG`, so `knob · comp · preG` is just `knob` — and the valve sits AFTER the makeup amp, so measuring at makeup 0 starves it. Instrumenting both curves for the RMS they actually receive, same knob on both, with auto makeup engaged: **−13.4 / −4.4 / −1.5 / −2.8 dB** at PR 40 / 55 / 70 / 85. **The two knobs were already in the same units to within a few dB; the reported 3.6× mismatch does not exist**, and the rescale it motivated would have INTRODUCED one. The residue at PR 40 is the cell correctly vanishing when there is nothing to compress. **Anything comparing these two stages must run at the makeup the patch will actually use.**
  - **THE EMPHASIS PAIR PORTS, AND IT IS NOT CURVE-AGNOSTIC — THE WIRING ASSUMED IT WAS.** ±12 dB shelf at 1800 Hz into the nonlinear section and its inverse out. Crest change 0→50, hard-onset bursts at PR 70: **Tube Sat cell −1.13 dB (monotone)**, gain modulation **−0.15 (NOT monotone)**, `tanh` **+0.02, inert — at every drive**, including drive 8 where it takes 3.6 dB of crest unaided. So this is not the usual "the valve is too quiet to matter". **⚠ THE KNEE-ORDER HYPOTHESIS IS ALSO WRONG:** on bare curves at matched drive the pair RAISES crest for all of them (tanh +0.40, n=2 +0.24, n=8 +0.60, hard clip +0.59) — opposite sign, no ordering by hardness. Two experiments disagree in sign; **the mechanism is NOT established** and the comment refuses to claim it. The gain-modulation null is the one that matches theory: a shelf and its inverse around a MULTIPLY cancel except for what moves fast enough to be seen through it.
  - **⚗⚗ EMPHASIS SHIPS AT 50, NOT 100 — THE BURST PROBE ABOVE OVERSTATED THE ABSORPTION BY TWO ORDERS OF MAGNITUDE ON SPEECH.** Raised by a narrator's A/B of the shipping default against a zero-saturation render: the default was cleaner on transients everywhere except one bright sustained "SO high", where the distortion punched through. **⚠ THE A/B ITSELF WAS CONFOUNDED AND THAT IS THE FIRST FINDING.** The two renders differed by a **6.3 dB level-dependent gain difference** (instantaneous transfer, 1 ms peak bins: −6.31 dB at −40 dBFS rising to +0.57 at −10), which the saturation switches cannot produce — ablated in-kernel, full shipping saturation vs. none moves auto-makeup **0.33 dB**, crest **0.16 dB** and onset overshoot **0.00 dB** at PR 70. The user re-rendered and the transient difference disappeared. **The shipping saturation does essentially no transient absorption; it was never doing the job it was being credited with.**
  - **AND THE EMPHASIS KNOB'S OWN CREST BENEFIT DOES NOT SURVIVE PROGRAMME MATERIAL EITHER.** Swept on 43 s of real narration (auto makeup as the app runs it), whole-file crest / median onset overshoot / nonlinear residual p98 over 50 ms frames above −22 dBFS / worst frame in the flagged passage:

    ```
    PR 55 (2.69 dB avg GR)              PR 70 (5.92 dB avg GR)
    emph  crest  onset   p98  worst     crest  onset   p98  worst
       0  12.70   6.00 -29.0 -32.9      12.70   9.09 -27.3 -30.4
      50  12.70   5.99 -28.8 -31.6      12.69   9.12 -27.2 -26.7
      75  12.69   5.98 -27.9 -25.2      12.68   9.14 -25.8 -20.8
     100  12.67   5.97 -26.1 -19.7      12.63   9.17 -21.8 -15.8
    ```

    The whole 0→100 sweep moves crest by **0.03–0.07 dB** and onset overshoot by **0.03–0.08 dB — in the WRONG direction at PR 70**, where overshoot RISES with the knob. Over the same sweep the worst frame in the flagged passage goes **−32.9 → −19.7 dBc**. So 100 → 50 costs 0.00–0.02 dB of absorption and buys **10.9–11.9 dB of worst-case distortion**. ⚠ **THE −1.13 dB ABOVE IS A HARD-ONSET BURST PROBE** — the eighteenth time synthetic material has failed to answer the question asked of it, and the second time it did so by *exaggerating* (cf. the DC blocker, overstated by ~24 dB). A burst stopping dead into digital silence hands the pair a transient with no preceding programme, which is exactly the condition it flatters. **The table stays: its RANKING across curves is what it is cited for and that is unaffected.**
  - **THE DAMAGE IS SPECTRAL, NOT LEVEL, AND THAT IS WHY NO DRIVE KNOB SUBSTITUTES FOR THIS ONE.** The flagged passage sits at only the **59th–66th percentile of level** in its file — it is not the loudest thing there, it is the brightest, and a +12 dB shelf at 1800 Hz drives that HF into the shaper where de-emphasis recovers the static tilt but not the intermodulation. Reaching for `cellCurveDriveMax` instead moves the same passage only **3–4 dB** (1.5 → 0.5 gives −15.8 → −19.2 dBc) and pays for it broadband. **`emphasis` moves it 11 dB and is free everywhere else.** ⚠ `cellCurveDriveMax` and `CELL_CURVE_COMP_MAX_DB` stay where they are — a cell-drive re-tune was measured (cell 2.5 at emphasis 0: worst −25.8, loud-median −31.1, crest 12.50) and **deliberately not taken, because it has no listening pass behind it**; 50 does.
  - **⚗ THE STRUCTURAL NOTE, FOR WHOEVER RE-OPENS THIS.** `comp = min(1/preG, cellCompMax)` cancels the cell attenuation, so the shaper always sees the **uncompressed** level and the compressor cannot back its own distortion off. That is deliberate (see `CELL_CURVE_DRIVE_MAX`) and it is also why distortion tracks input CHARACTER rather than output level. Partial compensation (`comp = (1/preG)**α`) or a lower `CELL_CURVE_COMP_MAX_DB` would make loud passages self-limit. **Not attempted** — emphasis alone covered the complaint, and `cellModTauDb` is the weak version of the same idea (5.5 → 20 bought only 3.3 dB at the flagged passage).
  - **⚗⚗ THE OUTPUT CEILING'S KNEE IS SIZED BY THE SOLVE NOW, AND THE FIXED 3 dB WAS COSTING PEAK HEADROOM FOR NOTHING.** Found while auditing Scheps' gain and auto makeup. `softCeiling` is a `tanh` knee, so it approaches the ceiling **asymptotically and never reaches it**: `tanh(1) = 0.7616` puts an input sitting exactly AT the ceiling **0.627 dB below** it, and the bend starts a full 3 dB down (loss at 1 / 2 / 3 dB under the ceiling: 0.52 / 0.30 / 0.015 dB). Measured on narration, peak with the ceiling armed against the same render with it off:

    ```
    OptoSmooth                     Scheps
     PR   w/     w/o    cost        mix   w/     w/o    cost
     10  -3.57  -3.09  -0.48          0  -3.43  -2.80  -0.63
     25  -3.62  -3.18  -0.44        0.2  -3.58  -3.11  -0.47
     40  -3.81  -3.50  -0.30       0.35  -3.55  -3.05  -0.50
     55  -2.83  +0.60  -3.43        0.5  -3.48  -2.92  -0.57
     70  -2.80  +2.58  -5.38       0.75  -3.35  -2.62  -0.73
     85  -2.80  +2.84  -5.64          1  -3.20  -2.22  -0.98
    ```

    **Two regimes, and the fixed knee is only right in one.** At PR 55+ the ceiling is LOAD-BEARING — un-ceilinged those renders deliver **+0.60 / +2.58 / +2.84 dBFS**, i.e. they clip — and it absorbs 3.4–5.6 dB of percentile-makeup overshoot, exactly its job. At PR 10–40 the render is already under the ceiling (−3.09 / −3.18 / −3.50) and the knee still takes **0.30–0.48 dB for nothing**.
  - **⚠ THE LEDGER'S OWN NUMBERS WERE NOT WRONG, THEY WERE THE WRONG STATISTIC.** `CEILING_KNEE_DB`'s note says the ceiling "attenuates the loudest 0.1 % of samples by 0.00 / 0.07 / 0.19 / 0.24 dB" — a MEAN over a band dominated by samples well below the ceiling. The peak sample is the one the guarantee is about and it pays far more. **CLAUDE.md's "the peaks land where they started" is the claim that did not survive**: they landed 0.3–1.0 dB low.
  - **SCHEPS IS STRUCTURALLY EXPOSED WHERE OPTOSMOOTH IS NOT, which is what made this worth fixing rather than noting.** Its ceiling is the source peak and at low Mix its output IS approximately the source, so the peak sample sits where the knee is deepest **by construction**. At Mix 0 — verified **bit-exact** against the delayed input with the ceiling off (max |out−in| = 0.0 at lag 50) — the ceiling alone cost 0.63 dB. The one setting that should be a reference for an A/B was not one. At Mix 1 the real overshoot is 0.58 dB and the fixed knee charged 0.98: **it cost more than it caught.**
  - **THE FIX IS ONE MECHANISM FOR BOTH HALVES, AND "ARM IT ONLY WHEN NEEDED" FALLS OUT OF IT.** `ceilingKneeDbFor(overshootDb) = clamp(overshoot + 0.5, 0, CEILING_KNEE_DB)`, measured by each solver on the un-ceilinged render it already does (free — both deliberately solve BELOW the ceiling). Overshoot ≤ −0.5 → knee 0, a hard ceiling nothing reaches; overshoot ≥ 2.5 → the old 3 dB, bit-identical. Result: OptoSmooth at PR 10/25/40 now lands **exactly on the un-ceilinged peak** (−3.09 / −3.18 / −3.50, recovering 0.48 / 0.44 / 0.30 dB) and at PR 55/70/85 is **sample-identical to before** (−2.83 / −2.80 / −2.80). Scheps recovers **0.32–0.38 dB at every Mix**. ⚠ A KNEE CANNOT BE BOTH SOFT AND FREE and this does not pretend otherwise: any C1 curve bounded by the ceiling must leave the unity line below it, so only a hard corner costs nothing. The lever is the WIDTH.
  - **⚠ SCHEPS' KNEE IS MEASURED AT Mix 1 BECAUSE Mix MOVES AFTER THE SOLVE.** `renderWetPath` already runs at `mix: 1`, `correlation: 0`, `outputDb: 0`, and at Mix 1 the blend compensation is 1, so its output IS the Mix 1 output — free again. Un-ceilinged peak across the knob: **−2.80 / −3.11 / −3.05 / −2.92 / −2.62 / −2.22 dBFS** at Mix 0 / .2 / .35 / .5 / .75 / 1, so Mix 1 is the worst case and Mix 0 is pinned at the input peak by the bit-exact dry path. **⚠ IT ALSO HAD TO BE PINNED UN-CEILINGED**: `renderWetPath` spreads `...params`, which can carry the PREVIOUS solve's ceiling, and a knee sized from an already-ceilinged render converges downward on every re-solve. **⚠ A ~0.25 dB RESIDUAL AT Mix 0 IS KNOWN AND LEFT** — the knee is sized for the worst Mix, so the dry peak still sits inside it; closing it needs a knee that follows Mix, which needs the dry and wet peaks as separate params.
  - **⚠ THE "THE SPAN MISMATCH IS SAFE" ARGUMENT WAS WRONG, AND COPILOT'S REVIEW CAUGHT IT.** The claim was that re-measuring `ceilingDb` over the WHOLE region while the solve sees only a capped window is safe in one direction — a whole-region peak can only be HIGHER, making the true overshoot smaller and the knee merely too wide. **That is an argument about the CEILING and the knee is sized from TWO measurements.** The window's OUTPUT peak is windowed as well, the compressor is stateful, and a transient outside the window can overshoot by more than anything inside it; the subtraction then returns a near-zero width and hard-clamps material nobody measured. It never breaks the guarantee — `softCeiling` still bounds the output — so the cost is **a hard corner where a soft one was intended, which is the exact thing the knee exists to avoid**. Fixed with `analysedWholeRegion`: the measured width is used only when the window covered the whole region, and a long selection keeps the conservative fixed knee it always had. The predicate lives in `analysisWindow.js` rather than `processing.js` so it is a pure function with a test file already around it.
  - **⚠⚠ AND THE SAME REVIEW FOUND A PRE-EXISTING BUG THE NEW KEY ONLY INHERITED: A `null` COULD NOT TURN THE CEILING OFF.** `toKernelParams` maps a measured param ONLY when finite — right for presets, patches and apply, and a test pins that shape — but the live node re-maps the WHOLE panel object and the kernel MERGES the partial, so an omitted key reads as **"unchanged", not "cleared"**. `disableAutoMakeup`'s `pushParam('ceilingDb', null)` therefore left the previous ceiling **ARMED**. Reproduced: solve at −6 dBFS, push null, `ceilingLin` stays **0.501187** and `ceilingKneeLin` **0.436516**. Both composables' own comments say this must not happen — "a manual setting silently held down by the last measurement's ceiling, with nothing on the panel saying so". **It was preview-only, which makes it worse rather than better**: apply builds a fresh kernel and was always right, so it is a preview/apply divergence on the one control whose whole job is that the two agree. Fixed in `effects/measuredKeys.js` — `withMeasuredClears` adds an explicit null for every measured key the mapping left out, applied ONLY at the live-node post sites, so the mapping, the shape test, presets and apply are untouched. A test derives the conditional-spread key list FROM the mapping and asserts it equals `MEASURED_KEYS`, so a key added to one and not the other fails rather than silently reopening this.
  - **⚠ SCHEPS' OUTPUT TRIM HAD TO WIDEN THE KNEE, ALSO FROM THAT REVIEW.** `outputLin` multiplies the summed blend immediately BEFORE the ceiling, and Output is a manual knob AUTO does not own — so a user can add up to 12 dB to a peak the knee was sized for and turn a soft knee into a hard clamp. The solve renders at `outputDb: 0` (`renderWetPath` pins it), so the trim above zero is exactly the unmeasured extra and adding it back is exactly the right widening. A NEGATIVE trim is ignored: it only moves the signal further under the ceiling, where a narrow knee is already correct and free. Measured after the fix, peak against a −5.71 dBFS ceiling at Output −6 / 0 / 3 / 6 / 12: **−9.674 / −5.786 / −5.716 / −5.713 / −5.713** — held at every position.
  - **⚠ SYNTHETIC MATERIAL DOES NOT REPRODUCE EITHER END OF THIS, WHICH SHAPED THE TESTS.** The percentile solve on the test stimulus overshoots by **0.04–0.24 dB across the entire knob** where the real narration UNDERSHOOTS by 0.3–0.7 at low drive, so no synthetic setting exercises the inert branch and none reaches the 3 dB cap without a manual gain (+18 dB gets there). Scheps' `voiceLike` overshoots **2.04 dB at Mix 1** and asks for a 2.54 dB knee where the narration asks for 1.08. The tests therefore assert INVARIANTS — inert means bit-identical, capped means bit-identical to the old render, wider knee means more peak lost, the ceiling holds at every width including zero — and the dB figures stay in the ledger where the recording they came from can be named. Two premises written as settings-specific assertions failed for exactly this reason before being rewritten.
  - **⚠ −Infinity IS AN ANSWER AND NaN IS A MISSING ONE.** They shared a `Number.isFinite` branch at first, which handed a silent render the WIDEST knee. A silent render catches nothing, so it gets 0; only an absent or corrupt measurement falls back to the cap, because a fallback is a guess and the wide one is the guess that cannot clip. A test pins both.
  - **ALSO CHECKED AND HEALTHY, since the audit started there:** Scheps' auto trim is level-invariant — over 27 dB of input gain `trimDb` moves 2.128 → 2.191, `correlation` holds 0.9473, `densityDb` 1.597 → 1.610, delivered rms 0.706 → 0.715 dB (the residual drift is the output tube, level-dependent by design). `squash: 40` still lands **exactly** on its calibrated peak GR 7.64 / avg 1.23. The Emphasis 100 → 50 change, which Scheps DOES inherit (it pins no `emphasis`), moved the trim 0.011 dB. **One doc drift found:** `densityDb`'s comment says "0.6 to 0.8 dB on real speech" and it measures **1.60**, stable across 27 dB — a pre-change number left behind when the reference statistic became the shared sample percentile, as the ⚠ note directly above it predicted would happen.
  - **⚠ THE LIVE MAKEUP TRACKER BROKE TWICE ON THIS AND `liveMakeup.test.js` CAUGHT BOTH.** (1) It recorded extrema BEFORE the cell, which was right while the cell was a gain modulation — modulation folds into `preGain` — and wrong the moment a waveshaper sat between the extrema and the makeup amp. Fixed by shaping first: **−0.02 dB** against the offline solve. (2) The emphasis pair put an LTI FILTER downstream of the makeup, which no pair of extrema can describe. Running a tracker-side copy of the de-emphasis, commuted across the makeup (a scalar commutes with an LTI filter), takes it from **−11.37 dB to −0.83**. **⚠ IT MUST SEE BOTH HALVES OF THE PAIR** — applied to the raw input the signal is net shelved and the makeup overshoots by +1.5 dB, the opposite of the bug being fixed. **⚠ THE REMAINING ~1 dB IS A LIMIT OF THE METHOD, NOT A BUG**: a shelf's effect on a peak depends on waveform SHAPE and the tube changes the shape in between. No fudge factor. **The rendered file is unaffected** — apply uses the offline solve, verified correct to 0.01 dB by rendering at its answer and finding the output peak on the input peak; what it costs is a small preview-only disagreement on the AUTO Gain knob. **⚠ AND "READS ~1 dB LOW" WAS AN OVER-GENERALISATION FROM ONE PROBE.** `liveMakeup.test.js`'s `material()` peaks at **−0.55 dBFS**, which puts the solve's target against the tube's saturation where the inverse is most sensitive. Swept across material and level, live minus offline: dark voice **+0.31..+0.45**, neutral **+0.33..+0.38**, bright **+0.11..+0.17**, sibilant **−0.09..+0.06**, hard-onset bursts **−0.01..+0.16**; the test probe **−1.03 at −0.55 dBFS, −0.12 at −4.85, +0.09 at −9.67**. **The sign FLIPS with material and most real sources sit within ±0.4 dB, so it is a bounded SPREAD around zero, not a bias.** ⚠ WHICH IS WHY NO PREVIEW CORRECTION GAIN WAS ADDED: an offset sized to the worst case would push the common case — already reading slightly HIGH — a further half dB the wrong way, converting a bounded spread into a guaranteed error on ordinary material. The earlier claim that the residue is "one-sided" is withdrawn.
  - **⚠ A RESOURCE MUST BE GROWN ABOVE ITS EARLIEST USE, NOT ITS MOST OBVIOUS ONE.** The emphasis filters were grown with the other per-channel resources, below the makeup tracker — which is their FIRST consumer. First call threw on `undefined.process`.
  - **⚠ SIX TEST FILES VALIDATE THE OLD MODEL AND ALL SIX NEEDED TO ASK FOR IT BY NAME.** `LA2A_LEGACY_PATCH` exists so there is one definition of it rather than three keys restated per file. The subtle one was `inputAlign.test.js`: `tube: false, cellMod: 0` used to mean "linear audio path", and stopped meaning it once a waveshaper became the default cell — the exact input-gain equivalence it asserts is not scale-invariant through a curve. Also re-derived: the pre-roll's quiet-lead-in drift, **4.6e-4 → 7.4e-3 dB**, because the pair puts biquads on the audio path and a filter has state for the pre-roll to warm.
  - **⚠ A WAVESHAPER AT THE CELL WAS TRIED FIRST AND IS GONE — AND TONE THD COULD NOT TELL THE TWO APART.** Same placement, same saturating depth law, but bending the waveform instead of modulating the gain. It hit the paper's numbers at 6 dB GR **exactly** (2.15 % THD, H3−H2 +25.3 dB) and was rejected **by ear twice, at two different depth laws**. The reason is measurable and is why it is not coming back: a memoryless waveshaper distorts every pair of partials against every other, so on speech it ran **11.1 dB HOTTER** than its own tone-THD figure predicted (tone 5.27 %, speech 18.9 %), where the gain modulation measures **−6.7 dB** on the same test. **A sine has one partial and speech has hundreds; a tone-THD calibration is blind to the difference between a mechanism that intermodulates and one that does not.**
  - **WHAT IT COSTS AND WHAT MOVED.** One `exp` per base-rate sample, **4.8 %** of the kernel (373 → 391 ms on 20 s). Auto-makeup is unaffected in kind — it inverts the tanh, which did not change shape — and converges as before: across the five factory presets on two real narrators the solved makeup moves **0.07–0.80 dB**, output peak still lands on the source peak to 0.01 dB, and RMS moves ≤ 0.5 dB. **So the presets did not need re-tuning; only their character changed.** The cell's contribution on those files runs **−29.9 dBc at Safety Limit to −21.7 at Podcast Density** — a ladder that now matches the descriptions, where before depth and distortion ran against each other.
  - **⚠ SCHEPS PARALLEL CHANGED TOO, BY INHERITING THE KERNEL DEFAULT, AND `cellMod` HAD TO BE GIVEN A PASS-THROUGH BEFORE THAT COULD BE MEASURED.** It builds an explicit param object for the LA2A kernel, so the modulation reached it (default 1) but **could not be switched off from outside the file** — which is precisely the job of a measurement bypass, and `oversample` already had that pass-through for the same reason. With it: the cell adds **−34.4 to −35.3 dBc** at the default Mix 0.35, auto trim moves 0.12 dB, output peak 0.08 dB, RMS 0.03 dB.
  - **The frequency dependence is mild in the hardware data** (unit 1: 2.71 / 2.52 / 2.45 / 2.44 / 2.46 % across 63 / 125 / 250 / 500 / 1000 Hz), which retroactively supports rejecting the low-frequency hypothesis and vindicates 1 kHz as the probe.
  - **⚠ A PUBLISHED SPEC IS NOT A CAPTURE.** What is established is that one setting is consistent with the hardware's THD figure at one operating point and the rest of the knob's travel was not — **not** that this curve is a 12AX7. There is no LAEA harmonic capture in the repo, so this is the same standard the R37 corner and depth are held to, and not yet met.
  - **⚠ DEEP PEAK REDUCTION PLUS AUTO-MAKEUP IS NOW THE ONLY OVERDRIVE PATH**, and auto-makeup can ask for up to +24 dB. That is hardware-faithful, and it means the stage is driven hardest exactly where nobody asked for distortion — already on record as the reason this plugin oversamples.
  - **`tube` replaced `tubeDrive` as a kernel param, and it is a measurement bypass rather than a control** — the role `oversample` plays. Nothing in the app sets it; it exists so a difference against the stage is available, which is what the DC-blocker tests use.
  - **⚠ THE REFERENCE EMULATION CANNOT SUPPLY THE CALIBRATION — captured, and it is not a near miss. Analog Obsession's LAEA HAS NO OUTPUT-STAGE SATURATION AT ALL.** Captured per `docs/la2a_tube_capture_protocol.md` at 96 kHz / 32-bit float. At **Peak Reduction 0, Gain 0**, inputs of −40 / −30 / −1 dBFS come back **perfectly linear at every level** — unity gain to −0.00003 dB and a fixed **0.1481° phase shift** (a ~2.6 Hz DC blocker), *identical across all 39 dB*, with the entire difference from the source tone sitting at the fundamental and every harmonic at the DFT's own numerical floor. At **Gain 80 (+24.29 dB)** the output reaches **+6.29 dBFS — above digital full scale — at 0.0000 % THD**; it is `tone × 16.3783` plus that same phase shift, to −51.7 dBc, where our curve at the same operating point asks for **11.81 %**. Its Gain knob is a clean linear multiply with no valve behind it.
  - **Its Peak Reduction is real, and the odd-order content that comes with it is the CELL, not a saturator.** PR engaged on a −1 dBFS tone gives **24.9 dB** of gain reduction with ~**0.06 %** THD that is **odd-order only** (H2/H4/H6/H8 at the numerical floor). That is detector ripple modulating the gain: a steady tone through a compressor whose detector ripples at 2f puts sidebands at f and 3f. ⚠ It is also why the level sweep specifies PR 0 — with the cell engaged the harmonic measurement is the cell's, and the cell pulls the level DOWN, so the valves see less rather than more.
  - **CONFIRMED ON REAL NARRATION, AGAINST THE OBVIOUS OBJECTION — that a 1 kHz sine could miss distortion happening only at low frequencies.** 35 s of narration through LAEA at Gain 70: the transfer is a **flat 21.06 dB linear gain** (20 Hz–16 kHz within 0.12 dB, constant to two decimals in every 4 s window), and the residual after removing the best-fit linear filter is **−89 to −94 dBc across the whole speech band**. ⚠ The residual is **BIGGER IN THE QUIETEST FIFTH OF FRAMES (−25.7 dBc) THAN THE LOUDEST (−39.2)** — a nonlinearity grows with level, this shrinks, so it is a noise floor. The band that looks worst (20–80 Hz, −41.6 dBc) holds **0.05% of the file's energy**.
  - **⚠ THE AUDIBLE DISTORTION IN THAT BOUNCE WAS THE FILE SITTING AT +20.06 dBFS, WITH 33% OF ITS SAMPLES OVER FULL SCALE.** LAEA's Gain has no ceiling at all — it hands over +21 dB and lets the result fly 20 dB past 0 dBFS, so anything played through a converter or converted to fixed point clips hard. Real, audible, and the plugin *not* limiting rather than the plugin distorting. **Our stage cannot produce it**, because its Gain drives a tanh that saturates — which is the one place this comparison flatters our model rather than the reference.
  - **⚠ SECOND TIME THIS REFERENCE HAS BEEN ASKED FOR A CONTROL IT DOES NOT HAVE**, after the R37 emphasis trimmer that turned out to be a mix knob. The protocol's opening **null test** exists because of that precedent and earned its place immediately: it cost **four bounces instead of twenty-two**. The tooling (`npm run la2a:tube:tones` / `la2a:tube:fit`) is correct and verified end to end against synthetic captures — it is waiting on a reference that models the output stage, or a bench measurement of a real unit. ⚠ One gap: Gain 80 was the only knob position captured, not 100; at +6.29 dBFS with zero THD the conclusion is not in doubt, but it is one bounce short of airtight.
  - **⚠ MEASURE THE STAGE BY HARMONIC MAGNITUDE, NOT BY DIFFERENCING AGAINST THE BYPASS.** A difference signal is dominated by the DC blocker's LF phase rotation — measured, a **floor at −32.9 dBc that does not fall with level**, which reads as a stage that never stops distorting. Third time on this plugin that a phase rotation has been mistaken for damage. `test/dsp/la2aTube.test.js` uses a DFT at harmonics of the probe tone; six mutations caught, including restoring a param that scales the curve and moving makeup after the shaper.
  - **A stale `tubeDrive` in a stored preset is inert, and that is pinned.** The five factory presets carried 0.2–0.45; they no longer carry the key, and `normalize` drops it on the way out of `localStorage`. Half-honouring it would be the worse failure.
- **OptoSmooth's R37 emphasis was modelled backwards, and the reason it survived is that it had no test.** It was built as a high SHELF BOOST from unity — +8 dB above 2 kHz, lows left at full level. On the hardware R37 is a trimmer in a PASSIVE network, and a passive network cannot boost: "emphasis" is achieved by discarding lows and letting the side-chain amp make the level back. Now a shelving **attenuation of up to 10 dB below 1 kHz**, unity above it.
  - **The consequence was not cosmetic, and the direction was wrong too.** Peak Reduction is side-chain gain into a FIXED internal threshold, so a model that adds gain at the top adds compression where the hardware removes it. Measured on a 120 Hz plosive at Peak Reduction 65: the old model moved gain reduction **13.61 → 13.67 dB** across the entire sweep — 0.06 dB, upward. The new one moves it **13.61 → 6.35 dB**, downward and monotonic. The control now has authority over the one thing it exists to reject.
  - **THE KNOB ALSO RAN THE WRONG WAY, and that is a separate fix.** The parameter is now `r37`, 0–100 read as knob rotation, matching the manual: *"factory set for a 'flat' side-chain response (clockwise). Increasing the resistance … by turning it counter clockwise will result in compression which is increasingly more sensitive to the higher frequencies."* So **100 is fully clockwise, flat, factory, and the default**; winding down to 0 filters. The old `emphasis` ran 0 = flat, which inverted both the hardware and every reference plugin — the same number meant opposite things in our panel and in anything it was compared against, which is exactly how an A/B gets run at two different settings without anyone noticing. Scheps pins `r37: 0`.
  - **The stock position is bit-identical to before the mechanism fix**, so nothing using the default moved. Only off-flat settings changed, and every one of them now compresses less at a given Peak Reduction.
  - **`test/dsp/la2aSidechain.test.js` is the guard that was missing.** Five behavioural assertions — flat at the factory position, monotonic LF rejection, HF drive left alone, side-chain attenuated rather than boosted, 80 Hz HPF always in circuit. **Three of the five fail against the old model**, which is the property that makes them worth having; a control with no test is how a backwards one shipped unnoticed — twice, once in mechanism and once in direction.
  - **Still unmeasured: the 1 kHz corner and the 10 dB depth.** Both come from secondary sources describing the hardware, not from a swept measurement of a real unit — the same standard the Pultec curves were held to, and not yet met here.
  - **THE REFERENCE EMULATION CANNOT SUPPLY THEM — measured, and it is not a near miss.** Analog Obsession's LAEA has no emphasis control at all; the unlabelled knob taken for one is a mix control, and its `HPF` toggle is a **2-pole Butterworth at 84.5 Hz** (fitted to 0.05 dB rms over 63–400 Hz; order is well determined, a 1-pole fit costs 0.89 dB). That is a utility rumble filter, not R37: it measures **−6.3 dB at 63 Hz, −1.7 at 100, −0.3 at 160, and exactly 0.00 at 250 Hz and above**, where R37 wound fully counter-clockwise must still be taking **6.7 dB out at 400 Hz**. The 0.00 dB readings settle it without any modelling assumption in the way. Fitting our shelf to this toggle would have calibrated one control against a different control and recorded the result as measured.
  - **The same capture retroactively validated the taper fit's premise, which is the useful half.** With HPF off, LAEA's gain reduction is **10.39 dB at every tone from 63 Hz to 3.15 kHz, ±0.01** — its side-chain has no frequency shaping whatsoever in that range. The eight taper captures were therefore taken through a genuinely flat side-chain, which is the condition that fit assumed and could not previously check.
  - **The probe floor was 63 Hz, so our own always-on 80 Hz side-chain high-pass is still untested.** It only does real work below that (−0.7 dB at 63, −3.4 at 40), and no tone in the set reaches it. A probe designed to answer one question did not answer the adjacent one — add 31.5 and 40 Hz next time.
- **A SCRIPTED EDIT DECLARED A SINGLETON IN ONE COMPOSABLE AND NOT ITS SIBLING, AND OPTOSMOOTH THREW ON EVERY OPEN.** `makeupThrottle` was hoisted to module scope in `useFET1176.js` and `useSoftClipper.js` but not `useLA2A.js` — the patch matched on a comment string that differed between the files, so it silently applied to two of three. `ReferenceError: makeupThrottle is not defined` on the panel's first render, for every user, every time.
  - **⚠ 894 PASSING TESTS AND A CLEAN `vite build` SAW NOTHING, and neither could.** `<script setup>` and a plain composable both compile happily while naming something they never declare; Vue only complains at render, and nothing in `test/ui/` renders — the import chain reaches `?worker&url` specifiers only Vite resolves. `componentBindings.test.js` catches the **template→script** shape of exactly this by reading source; the **script→module-scope** shape had no guard at all.
  - **`npm run smoke` IS THAT GUARD** (`scripts/panel-smoke.mjs`): it boots a dev server, opens all ten plugin panels in a real browser, and fails on any console error or pageerror. Verified by mutation — deleting the declaration again reproduces `FAIL Opto Comp … PAGEERROR makeupThrottle is not defined`. Outside `npm test` because it needs a browser, the same arrangement `scorecard:real` and `reso:real` use.
  - **⚠ IT ASSERTS "OPENED", NOT MERELY "NO ERROR", and the first run proved why.** OptoSmooth's registry label is **"Opto Comp"**, so searching the palette for "OptoSmooth" opened nothing and the run reported it clean — the one panel that was actually broken. A panel that fails to open is a failure, not a pass.
  - **⚠ THE PROCESS FAILURE IS THE REUSABLE PART: I changed three composables and opened one panel.** This file already says "screenshot the panel; do not review a faceplate from its template" four times over, and every one of those entries was written after the same mistake. **A scripted edit across sibling files must be verified per file, and every panel it touches must be opened.**
- **THE COMPRESSORS HAVE A REAL-TIME AUTO MAKEUP NOW: a running measurement in the worklet, O(1) per sample, reported with the meter.** It needs no worker, no region render and no selection, and lands within a meter interval (~21 ms) instead of a measurement (~170 ms). `liveAutoMakeupDb()` on both kernels; the panel writes it onto the knob while AUTO owns it.
  - **⚠ THE LOOP IS CLOSED — the panel writes the reported value back onto the knob — SO EVERYTHING TRACKED IS INDEPENDENT OF THE MAKEUP BY CONSTRUCTION.** A first build measured POST-makeup and divided by the makeup in effect, which is valid only while it is constant: open loop it converged to 0.03 dB, closed loop it applied that division to extrema accumulated at other gains and **ran away to −4635 dB**. Every test in `test/dsp/liveMakeup.test.js` runs the loop closed for that reason, and one asserts on the whole TRAJECTORY rather than the final value — a diverging loop still ends at a number.
  - **OPTOSMOOTH INVERTS THE TUBE SHAPER, and keeps the makeup where the hardware puts it.** Two running extrema of the pre-makeup signal plus `atanh` at the target peak. Closed-loop on real narration against the offline solve: PR 40 **5.17 vs 5.30**, PR 60 **10.28 vs 10.41**, PR 75 **14.01 vs 14.00**, PR 85 **15.29 vs 15.26** by 30 s, approaching **from below**.
  - **⚠ THE PRE-MAKEUP GAIN IS TRACKED UNDELAYED WHERE `gain[]` IS DELAYED.** `gainDelay` holds the envelope back to meet audio the upsampler has delayed; the tracker pairs it with the BASE-RATE input, which nothing has delayed. Applying the same hold paired each transient with the gain from before its own attack and asked **7.03 dB against a true 4.22**.
  - **⚠ AND IT MUST BE TRACKED OUTSIDE THE PER-CHANNEL BRANCHES.** The first build tracked only in the base-rate branch, which the panel never takes — the shipping path is oversampled — so the tracker never fired and reported null forever.
  - **FET PUNCH IS FULLY-WET ONLY, and that is a measured limit rather than a scoping decision.** At Mix 1 the bound `P / max|b|` is exact (within 0.01 dB on real narration). Below it the provable bound is `(P − max|a|)/max|b|`, and the two maxima need not fall on the same sample: measured **3.35 dB under the truth at Mix 0.3**. A preview several dB quieter than the render it previews is worse than none, so parallel settings keep the offline solve — one render, exact. **Two tighter shapes were tried and both broke the peak guarantee**: a running MINIMUM of the per-sample bound LATCHES (froze at −0.83 dB against a true 10.25, because the bound is taken against an input peak that grows), and tracking the single sample maximising `|a| + |b|·ĝ` is not a bound at all (**11.66 dB against a true 7.60, output 2.75 dB hotter than its source**).
  - **⚠ A COMPRESSION-KNOB CHANGE RESETS THE TRACKER, exactly as a new region does.** The tracked signal is post-gain-reduction, so those knobs invalidate the extrema. Without the reset the two writers FIGHT over the knob, visibly: measured on a drag, the offline pass wrote 14.4 and the stale tracker pulled it back to 11.5, then 15.1 and back to 11.5, on every step.
  - **⚠ AND A FRESHLY-RESET TRACKER MUST NOT REPORT UNTIL IT HAS HEARD SOMETHING (`MAKEUP_TRACKER_WARMUP_S` = 0.25 s).** With no warm-up it answered from the first few blocks — 4.6 / 4.1 / 12.1 / 8.5 / 8.1 dB — and fought the offline value all the way down a drag. Warmed up, a real drag reads **11.2 / 12.1 / 12.5 / 12.9 / 13.2 / 13.9 / 14.4 / 15.1 / 16.0 / 17.0 / 18.3 / 20.0 / 24.0**: monotone, no argument.
  - **APPLY RE-MEASURES OFFLINE, WHICH IS WHAT THE SPLIT IS FOR.** The live value is history-dependent — a function of what has played — so committing it would mean the same selection and settings render differently depending on where and how long you pressed play, and a makeup measured before the loudest moment arrived would put the output above the source's peak. Measured on the reference file, a tracker that has heard only the first N seconds is **+0.35 dB at 1 s and +0.91 at 3 s**, converging by 25 s.
- **OPTOSMOOTH DOES NOT NEED ITS MAKEUP MOVED AFTER THE TUBE STAGE, and the reordering that looked necessary for a real-time makeup was measured to be unnecessary.** The makeup sits BEFORE the tube as on the hardware, so the output is not affine in it — but it does not have to be. The shaper is `(tanh(drive·w + bias) − tanhBias)/norm`: **memoryless and strictly monotone**, so the output peak is a monotone function of the makeup fixed entirely by two extrema of the PRE-makeup signal, and inverting the shaper at the target peak solves for the makeup in closed form.
  - **Verified against the four-pass offline iteration on 30 s of real narration: agreement within 0.025 dB.** PR 40 / 55 / 60 / 75 / 85 → iterated **5.299 / 9.080 / 10.406 / 14.003 / 15.264**, closed form **5.278 / 9.055 / 10.381 / 14.008 / 15.270**, applied output peak landing **−1.005 to −1.029 dBFS** against a −1.000 dBFS source. So the hardware-faithful ordering — which the Scheps work already argued for and measured at ~1 dB of harmonic content — can stay.
  - **⚠ A LIVE WORKLET TRACKER WAS BUILT ON THIS AND REVERTED: IT IS UNSTABLE CLOSED-LOOP.** Open loop it is excellent — running extrema, O(1) per sample, converging to within **0.03 dB** of the offline solve by 30 s and approaching **from below** (PR 60: 8.50 at 1 s → 9.18 at 5 s → 10.01 at 15 s → 10.27 at 30 s against 10.41). But the panel writes the reported makeup back onto the knob, and both trackers measured quantities POST-makeup and divided by the makeup currently in effect — valid only while it is constant. With the loop closed the division is applied to extrema accumulated at other gains and it diverges: **−4635 dB** on OptoSmooth. **The fix is known and not yet done: track the PRE-makeup signal**, which needs the pre-makeup gain carried through the same delay line `gain[]` uses.
  - **⚠ FET PUNCH NEEDS A DIFFERENT TRACKER FROM OPTOSMOOTH'S, and two shapes were tried and rejected.** A running MINIMUM of the per-sample affine bound **latches**, because the bound is taken against an input peak that grows: measured, it froze at **−0.83 dB against a true 10.25** and never moved. Tracking the largest **|b|** instead is exact at Mix 1 (0.01 dB) and **+2.4 dB too generous at Mix 0.3**, in the too-loud direction, because with a large dry share the wet peak is not the sample that binds. Tracking the largest **|output|** fixes that (within 0.14 dB at every mix, open loop) and is what the closed-loop instability then broke.
  - **WHAT THE SPLIT PREVIEW/APPLY PATH BUYS, measured rather than asserted.** A tracker knows only what has PLAYED. Makeup from the first N seconds of the reference file against the whole-region answer: **+0.35 dB at 1 s, +0.91 at 3 s, +0.21 at 10 s, −0.20 at 15 s, 0.00 by 25 s.** So the split buys three things: no overshoot on export from a makeup measured before the loudest moment arrived (≈1 dB here, unbounded in principle on a file with a late peak); **determinism** — the same selection and settings render the same file regardless of where or how long you played; and reproducibility for presets, which store settings and would otherwise not reproduce. What it costs is that the preview is not bit-identical to the applied file until the tracker has heard the loud part.
- **FOUR AUTO-MAKEUP DEFECTS REPORTED TOGETHER — multi-second lag, zippering on rapid knob moves, the makeup "stuck", and the makeup silently negated with no selection. Four separate causes, none of them the DSP.**
  - **THE DEBOUNCE MEANT NO MEASUREMENT EVER COMPLETED DURING A DRAG.** The shape was: measure on the first move of a burst, then `clearTimeout`/`setTimeout(45 ms)` on every move after it. A pointer drag fires 60–120 moves a second, so the timer was reset before it could fire — the leading pass ran with the value the knob had at the START of the drag, nothing ran while the hand moved, and the trailing pass began 45 ms after release and then took its own 130–900 ms. That is the "lag" and the "stuck" in one mechanism. `createMeasureThrottle` replaces it: **the measurement's own duration is the throttle**, one pass in flight, moves arriving during it set a dirty flag, and the last move is guaranteed a pass. Measured in the app on a 1 s drag — before: **one update, at the start**; after: **updates at 84 / 208 / 428 / 610 / 777 / 960 ms** and converging on. `test/ui/measureThrottle.test.js`.
  - **⚠ A THROWING PASS WEDGED IT, which is the "stuck" report's other half.** An async rejection escaping the pump skips the re-arm, so one failed measurement freezes the makeup for the rest of the session. The pump swallows and logs. Pinned by a test that failed before the catch existed.
  - **THE MAKEUP GAIN WAS APPLIED AS A BARE STEP ON BOTH COMPRESSORS.** `outputLin` (FET) and `makeupLin` (OptoSmooth) were recomputed in `setParams` and multiplied straight in, so every param message stepped the gain discontinuously — inaudible under a hand-turned knob, a **click** under anything writing the knob rapidly, which is exactly what AUTO does. Both now smooth over **8 ms**, the soft clipper's `PARAM_SMOOTH_MS`. ⚠ Advanced **once per block, not per channel** — a per-channel smoother runs N times faster on N channels, the bug `HfLossShelf`'s depth ramp already shipped once.
  - **⚠ AND THE SMOOTHERS MUST BE SEEDED, NOT RAMPED FROM THE DEFAULT — this was a live defect in the soft clipper, introduced with its AUTO makeup.** `outputTrimDbSmoothed` started at the kernel default, so every OFFLINE render ramped its way in from 0 dB. Harmless while the trim was ±6 dB and defaulted to 0; a **swell at the head of every applied region** once AUTO shipped at ~+10 dB. Measured before the fix, gain of a +12 dB render against a 0 dB one: **2.05 dB at 0.5 ms, 5.16 at 4 ms, 8.10 at 8 ms, reaching 12.000 only by 200 ms**. `null` now means "not yet seeded": the first block adopts its target exactly, every later one is smoothed toward. Renders are right from sample 0 and a live knob still cannot click.
  - **NO SELECTION MEANT NO MEASUREMENT, UNDER A LIT AUTO LAMP.** `refreshAutoMakeup` bailed without a selection, leaving the knob at 0 dB while the panel claimed AUTO was applied — so opening a compressor and pressing play gave a compressed signal with the makeup silently negated. It now measures the **whole file**, which is what preview plays with nothing selected. Verified in the app: **+0.0 → +11.9 dB** on the reference file. Apply still requires a selection; this is about what you hear.
  - **THE MEASUREMENT WORKER IS REUSED.** It was spawned and terminated per pass, costing **86 ms of every measurement** doing nothing (measured warm, against 240 ms of DSP) — a worker construction and module-graph load every couple of hundred milliseconds under a drag. One long-lived worker, replies routed by request id, terminated and rebuilt on error so a wedged singleton cannot freeze every measured parameter in the app. Drag cadence **~230 → ~170 ms**.
  - **⚠ IT IS STILL NOT REAL TIME, and the remaining cost is the DSP itself.** ~170 ms per update on a 30 s window, which is a measurement rate rather than a control rate. The path to actually real-time is the affine identity the closed-form solve already rests on: `out[i] = a[i] + b[i]·g` means the worklet can maintain the running bound on `g` in **O(1) per sample** and report it with the meter message, giving a makeup that needs no worker, no region render and no selection. ⚠ It would be **history-dependent** — a function of what has played — which is the objection recorded against tying Soften to a tracked level, so preview and apply would need separating deliberately rather than by accident.
- **FET PUNCH'S MAKEUP IS SOLVED IN CLOSED FORM FROM ONE RENDER NOW; THE ITERATION IT REPLACED DID NOT CONVERGE AT MIX < 1, AND TWO FACTORY PRESETS SHIP THERE (0.4 and 0.5).** Output gain scales the **wet path only** — the sum is `dry·(1−mix) + wet·mix·g` — so `makeup += correction` converges at a rate set by the wet share, which is slowest exactly where that share is small. Measured on 30 s of real narration at Input 55, makeup by iteration count: **mix 1.0** 10.25 / 10.25 / 10.25 (one pass was already exact); **mix 0.7** 6.51 / 9.95 / **10.92** against 11.20; **mix 0.5** 4.11 / 7.23 / **9.35** against 11.98; **mix 0.3** 2.23 / 4.21 / **5.94** against 12.08 — the shipped 3-pass cap was **2.6 dB short at mix 0.5 and 6.1 dB at 0.3**, always in the quiet direction.
  - **THE SOLVE IS ONE O(n) SCAN AND IT IS EXACT RATHER THAN CONVERGENT.** The output is AFFINE in the makeup: `out[i] = a[i] + b[i]·g` with `a[i] = dry[i]·(1−mix)` and `b[i] = wet[i]·mix`, because `outputLin` is the last multiply on the wet path and **the detector reads the INPUT**, so the wet signal does not depend on `g` at all. Requiring `|a[i] + b[i]·g| ≤ P` per sample gives one interval each; the intersection's upper end is the answer. **One render** (the wet path, taken at mix 1, since mix feeds nothing but the final blend) against three to twenty.
  - **Verified: the applied output peak lands on the input peak at every mix** — −0.992 to −1.000 dBFS from a −1.000 dBFS source across mix 1 / 0.8 / 0.7 / 0.5 / 0.4 / 0.3 / 0.1 — and the **mix 1 column is unchanged**, so nothing already listened to moved. Cost falls **~240 → ~130 ms** on a 30 s region.
  - **⚠ `dry` IS THE UNDELAYED INPUT ONLY BECAUSE THE MEASUREMENT RUNS AT BASE RATE.** The oversampled path delays the dry side by `OVERSAMPLE_LATENCY_SAMPLES` to meet the wet side; the base-rate path the measurement forces has no such delay. Moving the measurement to the oversampled path means carrying that delay into `a[i]` or the two sides are compared at different instants.
  - **⚠ OPTOSMOOTH CANNOT USE THIS AND KEEPS ITS LOOP.** Its makeup is the Gain knob, which sits BEFORE the tube stage as on the hardware, so the wet signal is a function of `g` and the output is not affine in it. Measured convergence at PR 75: 13.05 / 13.81 / 13.97 / **14.00**, settled by 4. Passes 3→4 are worth 0.04 dB, so the cap could come down to 3 for ~26% less time if that ever matters.
- **THE ANALYTIC MAKEUP FORMULA (`makeup = −G(x_ref)`, "restore unity at full scale") WAS EVALUATED AND REJECTED — measured, it breaks the peak guarantee by up to 10.6 dB.** Proposed as a zero-latency replacement for the measurement. It is the standard plugin formula and it answers a **different question**: the static curve describes STEADY-STATE gain reduction, and a peak is a transient — precisely where the detector has not reached steady state — so negating the static GR over-compensates. That is what the customary 0.5–0.7 fudge factor is papering over.
  - **On the reported file it overshoots 1.9–4.2 dB and drives the output ABOVE 0 dBFS (to +3.19), i.e. clipping on export.** Using `x_ref` = the file's actual peak instead of full scale recovers only ~0.75 dB and still overshoots.
  - **It is signal-independent by construction, which reintroduces the exact complaint it was meant to solve.** On the same file 12 dB quieter it returns identical numbers where the truth moves 6.9–11.8 dB: at Input 55 it asks **+13.30 dB against a true +2.68**, landing a −13 dBFS source at −2.38 dBFS — **10.6 dB hotter than its own source**.
  - **Where the latency actually goes, measured in the browser on a 30 s selection: DSP 240 ms, worker spawn + module load 86 ms, full path 417 ms.** ⚠ A fresh `Worker` is spawned and terminated on EVERY measurement, so ~21% of the wait buys nothing — reusing it is free and costs no accuracy. The closed-form solve above took the DSP half of FET Punch's cost out at the same time. **Pursue the measurement's cost, not its correctness.**
- **THE AUTO-MAKEUP ANALYSIS WINDOW WAS CENTRED, AND CENTRING COST UP TO 7.9 dB OF MAKEUP ON ANY SELECTION LONGER THAN 30 s.** Reported from use: a file peak-normalised to −1 dBFS came out of FET Punch on the stock Vocal Punch preset at **−3.14 dBFS**, "compressed with no makeup gain applied". Makeup HAD been applied — **8.10 dB** of it, against the **10.25** a whole-file measurement asks for. `analysisWindow` in `src/audio/analysisWindow.js` now anchors at the region's start.
  - **THE MECHANISM IS A COLD DETECTOR, and it bites only because the makeup is PEAK-referenced.** A centred window renders an excerpt starting in the MIDDLE of speech with the compressor's envelope at zero, so the opening milliseconds pass essentially uncompressed. Measured on the reported file: the excerpt's output peak is **−9.57 dBFS one millisecond in**, where the same span taken from a whole-file render peaks at **−11.24**. Discard 50 ms of the excerpt and the two agree exactly. One cold-start sample sets the reference, and `makeup = inputPeak / outputPeak` is short by the whole difference.
  - **⚠ THE PREMISE THE CENTRING RESTED ON WAS STALE, WHICH IS THE REUSABLE LESSON.** The comment justifying it read *"the RMS ratio is stable across a representative stretch"* — true, and written when the makeup was RMS-referenced. **A single cold-start sample cannot move an RMS; it entirely determines a peak.** The measurement's reference changed from RMS to peak and the sampling strategy that served it did not. Nothing failed; the number just went quietly wrong.
  - **Makeup error against a whole-file measurement, reported file:** FET Punch at Input **30 / 55 / 80** gives **−0.02 / −2.15 / −4.67 dB** centred and **0.00 / 0.00 / 0.00** from the start; OptoSmooth at **PR 60 / 75** gives **−5.57 / −7.85** centred and **0.00 / 0.00** from the start. The −2.15 at Input 55 is exactly the shortfall in the user's file.
  - **⚠ THE ERROR GROWS WITH DEPTH, which is the second half of the report — "makeup does not update in response to input level".** It did update, in the wrong proportion: the cold-start transient escapes compression whatever the setting, so the harder the unit is driven the further the measured output peak sits above the real one. Across FET Punch's Input knob the shipped measurement travelled **13.81 → 2.40 dB** where the truth travels **13.83 → 7.07** — worst exactly where the compressor works hardest, which is what makes it read as an unresponsive control rather than an inaccurate one.
  - **⚠ SCHEPS AND THE SOFT CLIPPER WERE NEVER AFFECTED, and why is worth keeping.** Scheps references the **95th percentile of 100 ms blocks**, which one cold block cannot move (measured error **0.03 dB**); the soft clipper's peak control is **memoryless** with a fixed ceiling, so it has no detector to start cold (**0.00**). The exposure is exactly the peak-referenced measurements with a stateful detector behind them — so here a percentile is more robust than a true peak, which is the opposite of the trade recorded for the compressors' makeup reference itself.
  - **ANCHORING AT THE START IS RIGHT RATHER THAN MERELY BETTER:** the apply path renders the whole selection with a cold detector from the selection's start, so a window taken from the start reproduces the cold start the applied audio actually has instead of manufacturing one mid-phrase.
  - **⚠ WHAT IS STILL APPROXIMATE:** a peak later in the region than the 30 s cap is not seen, so on a long selection the makeup can still be slightly generous. Inherent to capping a measurement of an **extremum** — a peak is not a quantity a representative excerpt can report — and now the only approximation left. Raising the cap trades against knob latency: the whole 35.5 s file measures in **~230 ms**.
  - **⚠ TWELFTH TIME SYNTHETIC MATERIAL WAS TOO CLEAN.** The first probe used a smooth syllabic envelope and reproduced nothing — the FET detector's attack catches a gradual onset within a few samples, so there was no overshoot to find. It takes a **plosive-style onset landing on the excerpt's first sample**, which in real narration is just "the cut landed mid-word". `test/dsp/analysisWindow.test.js` builds that; ⚠ its two kernel tests slice the material themselves, so they are the RECORD of the mechanism and **not** a guard against a re-centring — the window tests are, verified by mutation.
- **⚗ SCHEPS NOW SHARES OPTOSMOOTH'S MAKEUP REFERENCE AND CEILING, AND THE AUDIT FOUND IT HAD BEEN CLIPPING SINCE IT SHIPPED.** Standardising rather than keeping two nearly-alike systems: the reference statistic and the ceiling moved to `dsp/makeupReference.js` and both plugins import one implementation. **Scheps' output ran up to 5.37 dB OVER the source peak and reached +2.57 dBFS at Squash 90 / Mix 1** — a parallel blend sums two paths and nothing in the trim bounded their sum. Now at or under the source at every setting, verified end to end through the real worker.
  - **⚠ THE CEILING IS AT SCHEPS' OWN OUTPUT, NOT ON THE EMBEDDED KERNEL, and that is the one thing that does NOT transfer.** In OptoSmooth the kernel is the last stage, so its internal ceiling bounds what leaves. Here the post EQ and the dry sum both come after it, so a ceiling inside the kernel would be clamped and then undone downstream. `LA2A_FIXED` deliberately never sets `ceilingDb`.
  - **THE TRIM REFERENCES THE SHARED SAMPLE PERCENTILE INSTEAD OF `loudPartDb`.** The two are not interchangeable — on narration they read **-6.48 and -13.19 dB**, one a peak-ish measure and the other a loudness one — so this changed the wet/dry match, `densityDb`, and therefore the mix law at every Mix setting. Density went **0.95 to 2.46 dB** at Squash 60: the compression's yield reported honestly rather than under-read. Delivered behaviour stays monotone across the Squash sweep, with none of the collapse the peak reference caused in OptoSmooth.
  - **⚠ THE SPEECH BAND STAYS, and that is not an inconsistency.** The STATISTIC is what the plugins share; WHICH SIGNAL it is taken on is Scheps' own problem, and it has large Pultec low-frequency moves either side of the compressor — matching broadband would let those dominate. In-band error after trim is **0.001 dB at every Squash** on real narration. The ceiling is measured broadband on the raw input, because that is a guarantee about the samples that actually leave.
  - **⚠ THE TESTS WERE REWRITTEN, NOT LOOSENED.** Two asserted the wet path's LOUD PARTS land on the dry one's — correct while the trim solved for loud parts. They now assert the shared reference in the band the trim solves in, at 0.1 dB. The loud parts sitting **~1.4 dB above** the dry's is the intended consequence and is written down as one. ⚠ And reproducing the old invariant on synthetic material was misleading twice over: the first probe read 1.4 dB off because it measured BROADBAND where the trim solves IN BAND, and `voiceLike`'s f0 of 130 with 1/h² harmonics puts almost nothing in a 300–4000 Hz band, where a sample percentile is a far noisier estimator than a block-rms one.

- **⚗ WHAT SCHEPS INHERITS FROM THE LA-2A AUTOMATICALLY, AND THE TWO THINGS IT DOES NOT.** Asked directly and worth recording, because the answer decides whether every LA-2A change needs a conforming Scheps change. **It does not.** Scheps holds `new LA2AKernel(...)` and defines exactly one constant of its own (`SPEECH_BAND_HZ`) — there is no duplicated DSP — so the fitted taper, `ATTACK_DARK_S`/`ATTACK_LIT_S`, the release constants, R37's corrected mechanism, `CELL_MOD_*` and `TUBE_*` all reach it by construction.
  - **The exceptions were the bench tuning and what Scheps deliberately pins.** Module CONSTANTS are inherited; the bench tuning is module STATE read when kernel params are BUILT, and Scheps built its own — so a tuning session moved OptoSmooth and left Scheps at the shipping constants, invisibly. `la2aTuning.js` had exported `onLA2ATuningChange` since it shipped with nothing using it; the Scheps node now subscribes for its lifetime. **⚠ The overrides are nested, not spread flat**: they are the embedded compressor's params and one of them, `cellMod`, already exists as a Scheps kernel param, so flattening would have the two collide on whichever spread came last. They cannot reach `LA2A_FIXED`'s pins (`r37`, `mode`, `mix`, `lookaheadMs`), which a test now guards in case a future tuning key would collide. The rest of the pins — `r37: 0` is the trick, `lookaheadMs: 0` until `SCHEPS_LATENCY_SAMPLES` is per-patch — stay deliberate.
  - **⚠ AND INHERITANCE SILENTLY RE-TUNES SCHEPS' CALIBRATED DEFAULTS, WHICH HAD SHIPPED BROKEN.** `squash` has been recalibrated twice because a shared constant moved underneath it — **80 → 62** when the taper was fitted, **62 → 40** when R37's direction was corrected — and the second move landed on `SCHEPS_KERNEL_DEFAULTS` and NOT on `SCHEPS_DEFAULTS`, which is the object the panel opens with. Users got 62. Measured on narration, wet path at r37 0: **avg GR 4.75 dB against the calibrated 1.11, peak 18.83 against 11.49** — four times the intended compression, with the auto trim quietly making up for it (9.19 dB against 2.26). **Fixed by derivation rather than by editing the number, because editing the number is what failed**: `SCHEPS_DEFAULTS` now takes every shared key from `SCHEPS_KERNEL_DEFAULTS`, and a test asserts `toKernelParams(SCHEPS_DEFAULTS)` deep-equals it.

- **⚗ A THIRD MODULE-SCOPE `ReferenceError` SHIPPED, FROM A RE-EXPORT WITHOUT A LOCAL IMPORT — AND `npm run smoke` ALREADY EXISTED FOR IT.** `export { X } from '...'` forwards a binding to importers WITHOUT introducing it into the re-exporting module's scope, so splitting `schepsParams.js` out and re-exporting three names while importing two left `SCHEPS_LATENCY_SAMPLES` undefined and the app threw at load. `vite build` does not resolve undefined identifiers and no unit test reaches these modules — they pull `?worker&url` — which is the gap `schepsParams.js` was itself split out to close, and which the smoke test's own header already recorded as having shipped twice. It was not run after the split. Scanned the repo for the same pattern; no other instances.
  - **The smoke test caught it and said the wrong thing.** With the app never rendering, the file-open button never appeared and the only output was `waitForEvent: Timeout 30000ms` — pointing at the harness. The error was already collected and nothing looked at it. It now checks for an uncaught exception straight after load and prints it: the same failure reports `PAGEERROR SCHEPS_LATENCY_SAMPLES is not defined` in about two seconds. **⚠ Gated on PAGEERRORs, not on every console error** — the first cut failed a healthy app, because a dev server spawned and killed between runs leaves transient `net::ERR_CONNECTION_RESET` entries. An uncaught exception cannot be ambient.

- **⚗⚗ OPTOSMOOTH'S MAKEUP IS PERCENTILE-REFERENCED NOW, AND THE ENTRY BELOW IS SUPERSEDED FOR THAT PLUGIN — its measurement stands, its conclusion no longer does.** Audited from a user report: at Peak Reduction 60 the peaks sat where PR 50 left them but the file was **quieter and more dynamic**. Reproduced to 0.04 dB. The cause is the peak reference spending the whole file's headroom on one transient — a hard onset out of a 180 ms pause, which the T4's 10 ms attack passes almost intact, sets the reference for the whole render. Measured on the reported vocal, peak-normalised to −1 dBFS: **rms −17.39 dB at PR 50 against −19.73 at 60 and −20.80 at 70**, i.e. **the knob ran backwards above about 50**, while average gain reduction went 1.80 → 3.68 dB and the makeup could only follow 3.01 → 3.72.
  - **⚠ THE PERCENTILE ALONE STILL FAILS EXACTLY AS THE ENTRY BELOW SAYS, AND THAT WAS RE-MEASURED BEFORE ANYTHING CHANGED.** Referencing the 99.9th percentile puts the output peak at **−3.15 / −0.92 / +1.54 / +2.59 / +3.01 dBFS** at PR 40–80 against a source peaking at −2.80 — **5.81 dB over**, against the 5.5 recorded below. What changed is that the guarantee no longer has to come from the solve: `ceilingDb` enforces it downstream, so the pair keeps the same promise while spending the headroom the transient was sitting on. **The promise moved from arithmetic to enforcement**, which is the real cost and is stated on `peakOfChannels`.
  - **Delivered, on the same vocal, cell and valve on, peak-matched to −1 dBFS:** PR 50 **−17.37 → −15.11**, PR 60 **−19.53 → −15.04**, PR 70 **−20.00 → −15.05**. Loudness stops falling with the knob, and **delivered speech dynamic range is unchanged to a decimal at every setting** (8.89/8.88, 6.92/6.91, 6.10/6.09) — headroom recovered, not compression added. A hardware LA-2A capture of the same take sits at −16.38.
  - **⚠ IT HOLDS THE TRANSIENT TIGHTER THAN THE HARDWARE DOES, which is the open question, not a settled win.** Peak-over-body lands at **2.40 dB** against the source's own 2.72 and the hardware capture's 3.35. Accepted on listening; recorded because it is the number to revisit if anyone calls the result over-controlled.
  - **The ceiling is a memoryless waveshaper, not a limiter — no detector, no ballistics, no lookahead.** `softCeiling`: unity below `ceiling − 3 dB`, then a tanh onto the remaining span, C1 at the knee. Latency was the deciding factor — `la2aLatencySamples` feeds region sizing, the solve's own padding and the chain's compensation — and the workload does not justify paying it: it touches **187 / 282 / 398 / 477 samples of 1.9 M** at PR 50/60/70/80 (**under 0.025 % of the file**), worst single-sample cut 2.01–5.81 dB, with the loudest 0.1 % band moving **0.022–0.252 dB** and the 1–10 % band **not at all**.
  - **⚠ THE CEILING WAS NOT A CEILING TWICE, BOTH FOUND BY THE GUARANTEE TEST AND BOTH IN FLOATING POINT.** The asymptote `kneeStart + (ceiling − kneeStart)` reassociates one ULP high in float64; and, ~500,000× larger, **the output buffer is a `Float32Array`**, so storing a float64 ceiling writes float32's nearest neighbour — which rounds UP. At a −8 dBFS ceiling the peak came back **5e-10 over**, where the same code at −6 and −12 passed. Fixed by clamping and by rounding the ceiling DOWN into float32 first (`float32AtOrBelow`) so the store is lossless. Both are ~1e-8 dB and inaudible; the point is that a guarantee holding at two ceilings out of three is not one. The doc claiming "strictly below" was wrong too — `Math.tanh` returns exactly 1 in float64 past ~19, so the honest claim is **never exceeds**, not strictly under.
  - **⚠ AND THE MAKEUP AND THE CEILING ARE MEASURED OVER DIFFERENT SPANS, DELIBERATELY.** The makeup keeps `measureInWorker`'s cap (30 s, start-anchored) because solving it runs the kernel and must sit behind a knob drag. The ceiling cannot: on a longer region the loudest moment is routinely outside that window, and a ceiling from an excerpt would clamp the whole back half of a take to whatever the front half reached. `regionPeakDb` walks the segments tracking a maximum and allocates nothing — an hour of audio costs a read per sample and no buffer. It lives in `analysisWindow.js`, not `processing.js`, **so it can be tested at all**: that file pulls Vite `?worker&url` specifiers and is unreachable from `node --test`.
  - **THE PANEL TOGGLE SHIPPED, WAS AUDITIONED, AND CAME BACK OUT.** There is no material on which the peak reference is the better answer, so there was nothing for a user to choose between. `makeupReference` is gone from `LA2A_DEFAULTS`, the preset keys and all six factory presets — a stored patch must not carry a setting that no longer exists. **⚠ Every patch, preset and previously rendered file now sounds different**, several dB louder and more so up the knob, and it is not reversible from the UI. `computeAutoMakeupPlan` still defaults to peak, which is what leaves every other caller unchanged, and `npm run la2a:makeup` renders both for comparison.
  - **⚠ THE LIVE TRACKER CANNOT ANSWER FOR IT, AND THE WRITE-BACK WENT WITH THE TOGGLE.** `liveAutoMakeupDb` is peak-referenced by construction — two running extrema inverted through the shaper, which is what makes it O(1) per sample — and **two extrema cannot express a quantile**. Left running it did not merely disagree, it OVERWROTE on every meter tick: measured, the tracker says **4.20 dB against the percentile solve's 8.66**, so preview played **4.46 dB quieter than apply**. Reported exactly that way, as makeup gain missing from playback. The knob is the offline solve's alone now, re-measured on every compression change at ~170 ms rather than ~21 ms. **The risk was named when the solve was designed and shipped unhandled anyway** — the kernel-side tracker is left intact and tested, as the foundation for a percentile-aware version, which needs a running quantile (a histogram) and is its own work.
  - **⚠ REPRODUCING THE PREVIEW/APPLY GAP SYNTHETICALLY NEEDED BOTH HALVES OF THE REAL SHAPE, and took two attempts.** The transient must be **rarer than the percentile** — a 50 ms onset is 1.25 % of a four-second file, so the 99.9th percentile counts it as programme and the two solves agree to 0.24 dB — **and** it must arrive at a **dark cell**, because a 1.5 ms tick dropped mid-phrase is compressed like everything else and still reads converged (8.39 against 8.56). A short tick at the end of a long silence, which is what a plosive after a pause is, gives **1.41 against 8.54**.

- **⚗ THE T4 CELL'S DEPTH IS ABOUT 2.1x TOO DEEP AGAINST HARDWARE, AND THE FIRST PASS AT MEASURING IT GOT THE ANSWER BACKWARDS.** `npm run la2a:cellmod` measures the INSTANTANEOUS transfer — dB from a local linear fit, by band of each window's own peak, inside the loudest windows — which divides out makeup, monitoring level, post-normalisation and the whole gain envelope, so what survives is a static nonlinearity or nothing. Against a hardware LA-2A capture at the Peak Reduction matching its delivered dynamic range:

        band of local peak    40-55%   55-68%   68-80%   80-90%   90-100%  steep
        hardware              -0.116   -0.139   -0.164   -0.188   -0.204    1.4x
        ours, as shipped      -0.232   -0.338   -0.436   -0.484   -0.516    1.9x
        ours, cell off        +0.004   +0.007   +0.010   +0.015   +0.015
        Waves CLA-2A          -0.007   +0.004   +0.012   +0.018   +0.024

  - **⚠ THE DISCREPANCY IS DEPTH, NOT SHAPE.** The fit lands on `cellModMax` **0.058** against the shipping 0.1225, while the steepening — 1.9x against 1.4x — is close enough that one capture cannot separate it. An earlier version of the metric fitted its reference gain on a band **overlapping** the bands it measured, which flattened our profile and steepened the hardware's and produced exactly the opposite conclusion. The self-test settles which to believe: the current construction recovers a planted exponent to **1 %**.
  - **⚠ AND THE EXPONENT IS UNCONSTRAINED BY THAT CAPTURE ANYWAY.** Every shape from **0.6 to 5.4** fits within 0.010 dB once the depth re-solves. `CELL_MOD_SHAPE` ships at 1.0 — the law that was already there, behind an `=== 1` fast path so an untouched build is sample-identical — as a handle the bench can turn, not a finding. **Nothing shipping moved**: one unit, one unknown knob position, the capture chain inside the measurement, against a constant that took six units.
  - **⚠ COORDINATE DESCENT CANNOT WALK THIS OBJECTIVE, which cost two rounds to establish.** Depth and shape trade off along a CURVED valley, so every single-axis step from the floor goes uphill and the search stops on a wall — confidently: a planted (0.550, 3.00) came back as (0.379, 1.50) at a residual of **5.7e-2** against the ~1e-4 a real optimum reaches. A simplex reflects along the valley instead of across it. The residual is printed for exactly that reason.

- **⚗ THE REFERENCE PLUGINS CONTRADICT THE TELETRONIX MANUAL ON THE STATIC CURVE ABOVE THE KNEE, AND THE CAPTURES ARE NOT THE REASON.** The manual (LA-2A, 3-66, Figure 1): "compression occurs and gradually increases over the first 10 DB of input level rise. The slope of the curve then becomes horizontal." Ours is **3:1 to full scale** and never flattens. `ramp.wav` runs −70 to 0 dBFS and against the fitted taper the captured knobs sit at **−24.97** (knob 60) and **−32.46 dBFS** (knob 75), so the sweep covered **25.0 and 32.5 dB above threshold** against a corner at 10 — the data was there.
  - **⚠ THE FITTED RATIO IS THE DISCRIMINATOR, NOT THE RESIDUAL.** A fixed-ratio soft-knee model CAN absorb a limiting curve at a respectable residual — fitted to the manual's curve over 25 dB it lands at 0.097 dB rms, the same order as the 0.017–0.078 the references fitted at — but only by reporting **19.7 to 39.6 : 1** depending on range. It never returns 4:1. LALA came back at 1.98 and CLA-2A at 4.08, so **neither goes horizontal anywhere that was captured**. With no hardware ramp, which is right stays open; the one hardware programme capture hints at the manual (settled-block slope **0.63 → 0.28 → 0.17** against CLA-2A's 0.57 → 0.45 → 0.23 and ours at 0.48 → 0.38 → 0.24) over only 9 dB of range, which cannot establish an asymptote.
  - **⚠ RECORDED WITH THE NEGATIVE RESULT ATTACHED, because the tempting fix backfires.** Bending the curve horizontal per the manual makes the crest problem **WORSE**: PR 60 peak-normalised goes rms −19.73 → **−20.63** and crest 18.73 → **19.63**. A static curve is a steady-state relationship, and the transient binding the makeup arrives before the detector moves — through the binding onset the gain applied in the first 5 ms is **identical** with and without it, diverging only after 15–20 ms, so the extra reduction lands on the body alone.
  - **⚠ THE STRUCTURAL FINDING, WHICH OUTLASTS ANY OF THE NUMBERS: the reference plugins are silent or wrong exactly where the hardware does its peak control.** The CLA-2A row above has no instantaneous nonlinearity at all, and neither emulation has a limiting region. Our release is fitted to that plugin and reproduces it closely, so **a hardware disagreement about peak handling is invisible to every fit that targets it**.

- **⚗ TWO SEAMS SHIPPED BROKEN THROUGH A FULL GREEN SUITE ON THE SAME DAY, and both were invisible to it for the same reason.** Recorded together because the lesson is the coverage map, not either bug.
  - **The measurement worker's reply contract.** `getMeasureWorker` resolves on `type === 'done'` and REJECTS everything else; every caller catches and logs. A new handler answered `type: 'complete'`, so **OptoSmooth's auto makeup stopped working entirely** — the knob simply never updated — while the panel went on showing AUTO. The only visible symptom was two settings producing identical output. Every success reply now goes through one `postDone`, and `test/ui/processWorkerContract.test.js` drives the worker against a fake `self` and asserts every handler's reply type, payload key and echoed id. **Nothing covered this seam before**: the worker is unreachable from the app's tests and the main-thread half is in `processing.js`, which cannot be imported under Node.
  - **A composable/panel destructure.** A regex removing a function ate `refreshAutoMakeup`, every `sync*` and `toggleAutoMakeup` along with it — 270 lines instead of 117. **`vite build` and 1012 tests both passed**, because nothing type-checks a Vue destructure and no test reaches that composable; the panel would have been dead on open. Caught by diffing removed function signatures. Cheap standing check: compare the composable's exported keys against the modal's destructure.

- **AUTO MAKEUP IS PEAK-REFERENCED ON BOTH COMPRESSORS, and matching RMS was the bug.** `computeAutoMakeupDb` / `computeFET1176AutoMakeupDb` restored the *average* level, which returns only the average loss and therefore leaves the output exactly as loud as the input — a compressor that by construction cannot make anything louder. Makeup has always meant giving back what was taken off the peaks: the loud moments land where they started and everything underneath rises with them. **The guarantee that buys is the important half — the output can never come out hotter than the source at any setting**, which is what stops a surviving transient reading as an errant peak.
  - **True peak, not a percentile, and that was measured.** A percentile of short-block peaks looks more robust and is worse where it counts: on real speech a fast transient survives compression nearly intact while the p99 comes down several dB, so percentile-referenced makeup over-compensates and pushes that survivor **up to 5.5 dB ABOVE the source**. True peak cannot do that. The cost is the opposite failure — one uncompressed click sets the reference and the makeup comes out small — which is the safe direction.
  - **The same rule reads very differently on the two units, and `test/dsp/compressorMakeup.test.js` pins both.** FET Punch catches peaks, so restoring them lifts everything underneath: **+1.1 to +2.2 dB** of average gain. OptoSmooth on fast material does the reverse — a 10 ms attack lets onsets through while the body is pulled down, so it reduces the average MORE than the peaks and peak-referenced makeup comes out **quieter on average**. That is an opto leveller being itself: reach for FET Punch to make something louder, OptoSmooth to make it steadier. On slower material the Opto does earn density — **+1.6 dB** measured on a real narration clip at Peak Reduction 60.
  - **The Gain/Output knob is draggable while AUTO is lit, and touching it takes over.** Discarding the drag is what shipped, and it reads as a broken knob: an "OptoSmooth at 75 with no makeup gain" comparison turned out to carry **9.45 dB**, because setting the knob to 0 never took and nothing said so.
- **THE OPTO'S PEAK REDUCTION TAPER IS NOW FITTED TO A REFERENCE LA-2A, and it was wrong in two independent directions at once.** Eight captures of one narration clip through Analog Obsession's LAEA at knobs 20/30/40/56/70/80/90/100 (its +1.34 dB insertion gain removed). The old law compressed **far too early** — 11 dB of side-chain drive at knob 20, where the reference does nothing at all until about 25 — *and* **could not reach the top**, topping out at 13.3 dB of gain reduction across its whole travel against the reference's 26.9 on the same clip. `SC_DRIVE_MAX_DB = 36.24`, `SC_DRIVE_SPAN_DB = 105.9`, `SC_TAPER = 0.4247` reproduce all eight positions to an **rms residual of 0.17 dB**, largest single error 0.35.
  - **An earlier note here said the taper was "~2.4x too aggressive" and that matching the reference's 75 needed our knob at 48.7. Both are withdrawn.** That came from one capture whose knob position was misidentified — measured against the full sweep it sits nearer knob 42–46, at a different insertion gain. **One operating point cannot fit a curve, and the direction it implied was backwards at the bottom of the travel.**
  - **FIT IN GAIN REDUCTION, NOT IN INTERNAL DRIVE.** The first attempt fitted the knob→drive law against drive values recovered by interpolating a coarse drive→GR table. Its residual looked good (0.29 dB *of drive*) and its end-to-end error was **0.68 dB with a systematic +1 dB bias above knob 70** — every upper-half position compressing harder than the reference. Small in the fitted quantity, wrong in the audible one. The drive axis is now walked exactly rather than interpolated: drive and level add in dB inside the gain computer (`over = levelDb + scDriveDb`), so scaling the input at a fixed knob moves the operating point through the real kernel, no probe hook and no interpolation.
  - **This, not the ballistics, is what made the compressor look broken.** Crest factor rises with depth, so at ordinary-looking knob positions users landed in a regime where the unit reduced the average more than the peaks, and auto-makeup then lifted the survivors. **At MATCHED gain reduction our transient control is better than the reference's**: crest change −1.95 dB against their −1.22, peak reduction 5.92 against 5.20. The 10 ms attack is fine and stays.
  - **Two things moved downstream, both because the knob now reaches real depth.** Auto-makeup can ask for more than the **+24 dB Gain knob** has, at deep LIMIT settings — it clamps and undershoots, never overshoots, which is the guarantee that matters and is now its own test. And the base-rate measurement shortcut, whose premise is that oversampling barely moves the RMS, degrades where the saturator is finally driven hard: **0.03 dB at compress PR 90, 0.17 at limit PR 95, 0.26 at limit PR 100**. Pinned at measured bounds rather than under one loose tolerance, so it still fails on drift.
  - **Still one clip and one reference emulation.** Inverting through our own gain computer means these constants absorb any difference between its knee and ratio and the reference's — a behavioural match on average gain reduction, not a claim about the reference's literal side-chain gain. A second source is the thing to check before treating the shape as settled.
- **Scheps Parallel** — Andrew Scheps' Pultec/LA-2A vocal trick as one plugin. Pultec push → OptoSmooth → Pultec recovery on a wet path, blended against the dry. **Four visible controls** (Character, Squash, Mix, Output) because the trick's defining settings are not choices: the LA-2A's R37 emphasis is pinned wide open (that *is* the trick — the side-chain filtered so the cell stops ducking on plosives and rides the presence band instead), mode is COMP, and its makeup stays at 0 so the tube stage isn't driven by gain that belongs after the post EQ.
  - **The EQ curves are fitted from measurement, not derived.** `data/pultec_curves/*.csv` — 120 points per stage, two characters — fitted to 4 RBJ biquads per stage by `npm run fit:pultec`, jointly across 44.1/48/96 kHz so one set of constants survives every rate the app can run at. All four stages now land inside **0.28 dB**, the worst being `thick/pre` at 20 kHz where bilinear warping compresses the top octave into almost nothing. Pinned against the CSVs in `test/dsp/pultec.test.js`.

    ⚠ **THIS ENTRY PREVIOUSLY RECORDED 0.57 dB FOR `thick/pre` AND SAID A LONGER CASCADE HAD BEEN "TRIED AND REJECTED" ON THE 15% MARGIN. BOTH WERE WRONG, AND THE SECOND WAS THE REASON THE FIRST PERSISTED.** The longer cascades were never rejected on merit — they were never fitted. From the generic cold seed, Nelder-Mead in 12–15 dimensions returned 0.2830 (4 sections) and 0.2787 (5) against the 3-section 0.2437, which is arithmetically impossible: a longer cascade reproduces a shorter one exactly by leaving its extra sections at unity gain, so it cannot fit worse. The margin never came into play. Seeding each longer topology from the best shorter one it extends, with the extra sections at unity gain, takes `thick/pre` to **0.1019** at four sections — recovering 0.46 dB of the preset's own presence bump at 8 kHz (net +1.11 → +1.67 dB against a measured +1.60) and 0.28 dB of top octave (−5.15 → −4.87 against −4.65). ⚠ AND THE MARGIN ITSELF WAS COMPARING THE WRONG THING: it weighed each candidate against the running incumbent in list order rather than against the best available, which bought `presence/pre` a fifth section for 0.0471 → 0.0442, an improvement with no meaning at 1/24-octave smoothing. Judged against the best, the shortest cascade inside the margin wins and that stage stays at four sections. The measured GR at `squash: 40` moved 4.62 → 4.71 dB peak, so the operating point the default is calibrated to survives the refit.
  - **Pre and post are fitted independently, and that is the point.** A passive EQP-1A's boost and cut at the same nominal frequency are different shapes, so the recovery does not cancel the push. What survives is the character: Thick nets **+4 dB at 30 Hz and −4.6 dB at 20 kHz**, Presence nets a 4–10 kHz lift (its post cut is anchored at 20 kHz, per Scheps' own preference — which is why the preset that was called "Airy" got renamed).

    ⚠ **PRESENCE'S POST CUT IS NOW SCALED TO 61.3% OF THE SOURCE CURVE — `(3.88 − 1.5) / 3.88`, i.e. 1.5 dB less at 20 kHz — AND THAT IS AN EDITORIAL CHANGE, NOT A MEASUREMENT.** The top-octave scoop was audible and the curves it came from are assembled from anecdotal reports, not a metrological capture, so there was nothing to be faithful to. Net: peak +1.58 → **+2.21 dB**, zero crossing 13.3 → **16.9 kHz**, 20 kHz −2.53 → **−1.03 dB**; delivered at the default Mix 0.35, 20 kHz goes −0.91 → −0.43 and 14 kHz −0.32 → +0.16. ⚠ **IT RAISES THE PRESENCE BUMP TOO, WHICH WAS ACCEPTED RATHER THAN MISSED**: scaling the whole cut relaxes 4–10 kHz as well, so the bump's centre moves 5.9 → 6.6 kHz. A hinged variant that held the bump and relaxed only above 10 kHz was generated and rejected — one physical knob move beats a synthetic correction, and a slope discontinuity at 10 kHz is a worse thing to hand a biquad cascade. The scaling touches only the 39 CSV points where the post curve is a cut; the boost region and the entire pre column are untouched, so the side-chain the trick depends on is unchanged and GR at `squash: 40` holds at 4.37 dB peak. The adjusted curve fits slightly better than the original (0.0372 → 0.0356). Provenance is spelled out in `docs/scheps_vocal_chain_presence_spec.md` under "Deviation from the source curves" — **the post column must not be cited as evidence of what an EQP-1A does.**

    ⚠ **THE COMMIT THAT LANDED THIS SAYS 74.2% IN ITS MESSAGE AND IN THE FIRST VERSION OF THESE NOTES. THAT FIGURE IS WRONG** — it is the factor for the 1.0 dB variant, carried over from the wrong row of the comparison table. The CSV, the fitted constants and every curve number quoted were and are correct: 61.3% is what was applied, and −3.883 → −2.383 dB at 20 kHz is the arithmetic that proves it.
  - **The wet path's makeup is the compressor's own Gain, not a multiply after the post EQ.** It was staged after eq2, which is the wrong place: on the hardware the Gain knob feeds the output amplifier and the second Pultec sits after it, so makeup drives the tube rather than bypassing it. Measured cost of the old staging was small — about **1 dB less harmonic content** (−45.6 vs −44.5 dBc on a 200 Hz tone), with levels moving by hundredths of a dB, because gain commutes exactly through a linear biquad cascade. **The reason it was worth fixing is structural rather than sonic**: the makeup now flows through the compressor's own machinery, so changes to how OptoSmooth computes makeup reach this plugin instead of having to be mirrored into it. It also means the trim measurement iterates, as `computeAutoMakeupDb` does — makeup ahead of a nonlinearity moves the operating point it was measured at.
  - **That the post EQ has no gain stage of its own is a modelling gap, not a reason the ordering does not matter.** A real EQP-1A is a passive network followed by a tube makeup amplifier; ours is pure biquads. Once that stage exists, feeding it 6 dB light would matter a great deal — which is why the ordering was fixed before rather than after.
  - **The blend lives inside the kernel, not in the audio graph.** The wet path lags by the compressor's oversampling latency; a two-node parallel split would put an undelayed dry signal against it and comb-filter the low end, where the two are nearly the same waveform. The dry side runs a delay line of exactly that latency, and the plugin reports it once for the offline apply path to trim. Verified: at Mix 0 the output is the input, sample for sample.
  - **Equal-power crossfade, corrected for correlation — and the correction is not optional.** Equal power assumes uncorrelated sources; these two are the same voice, measured at **rho ≈ 0.95** on real material, so a textbook cos/sin blend runs up to **+2.9 dB hot** in the middle of the Mix sweep. The kernel divides by `sqrt(1 + rho·sin 2θ)`, which is flat end to end for a measured rho and degenerates to plain equal power at rho = 0. A linear blend was not the alternative — that dips 6 dB per path at the halfway point.
  - **Auto Output Trim is measured per region, in the worker**, alongside the correlation, by the same debounce/supersede machinery the compressors' auto-makeup uses. It sets the wet path's gain *before* the sum, so pushing Mix changes character rather than loudness — without it the Mix knob is a volume control and every A/B is decided by level.
  - **THE TRIM IS MEASURED IN THE SPEECH BAND (300 Hz–4 kHz), AND BROADBAND RMS WAS THE BUG.** Reported from real use: the output sounds quieter with no makeup. It was. On a real narrator recording **81% of the total energy sits between 125 and 500 Hz** and 2–8 kHz carries **1.6%**, so a broadband RMS match is to within a rounding error a match of the *fundamental region alone* — which is the one part of the spectrum Thick's net curve raises. The trim therefore read "already loud enough" while the whole intelligibility range came out **3 dB down**, with broadband RMS reading −0.15 dB and gated LUFS −0.24 dB. Every broadband loudness measure said the file was level; the band analysis said 500 Hz–8 kHz was down 2.7–4.0 dB and 8–16 kHz down 4.9.
  - **K-weighting is not a fix for that, measured.** Its shelf is +4 dB above 1.7 kHz, and against a band carrying 1.6% of the energy it moved the answer by **0.34 dB** on a 3 dB deficit. The instrument has to be band-limited, not merely tilted.
  - **THE MAKEUP IS REFERENCED TO THE LOUD PARTS, NOT THE AVERAGE — matching the average is a compressor that cannot make anything louder.** That is what makeup gain has always meant: the compressor pulls the loud moments down, you hand back what it took, the loud parts land where they started and everything underneath comes up. Restoring the *average* instead returns only the average loss, so the output is by construction exactly as loud as the input. The target is now the **95th percentile of 100 ms speech-band blocks** (blocks more than 40 dB below the loudest are dropped so pauses cannot drag it down). On the reported file at Squash 80 that moves the makeup **3.54 → 4.16 dB**.
  - **What it buys is `densityDb`, and it is small here for a structural reason.** Once the loud parts are level the wet copy's average sits **0.6–0.8 dB** above the dry's on real speech — that is the compression's actual yield, and the mix law passes it through instead of flattening it, so the output rises 0.00 → 0.18 → 0.63 dB across the Mix sweep. It is not the several dB the textbook picture suggests because **a 10 ms attack lets syllable onsets through nearly intact while the cell pulls the sustained body down**, so the chain reduces the average almost as much as it reduces the peaks: at Squash 80 average GR is 4.28 dB while restoring the average costs 3.54, only ~0.6 dB of daylight. (An earlier note here blamed the multi-second release. Wrong half of the ballistics — the release governs how it recovers, the attack governs what it catches.) A fast peak compressor would hand back far more. **Measured, and it overturns the textbook picture in one place**: restoring the single-sample PEAK needs only 2.88 dB — *less* than restoring the average — because the opto's onset overshoots mean peaks barely come down at all.
  - **The mix law now targets independent-sum power rather than unity**, `sqrt(cos² + r²sin²) / sqrt(cos² + r²sin² + 2ρr·cosθ·sinθ)`, so it removes the correlated-sum bump without removing the density. It degenerates to the previous formula at `r = 1`. Mix 0 is still exactly dry.
  - **What the plugin now promises is: Mix 0 is the dry signal, and pushing Mix adds the compression's density and nothing else** — monotonically, bounded, landing on the measured `densityDb` at full wet. Speech-band loudness is the domain throughout; broadband energy rises faster, because the character adds weight underneath the voice and making that weight pay for itself out of the midrange is what went wrong before. Pinned in `test/dsp/scheps.test.js`.
  - **A single broadband gain cannot fully correct a tilt, and the residue is the character.** After the fix, at the default Mix the speech band lands within 0.9 dB; at Mix 100 it is still 1.5–2.7 dB down against +3.1 dB at the bottom. That is the Pultec net curve doing what it is for, and the answer to wanting it milder is Mix, not more gain.
  - **Two synthetic corpora missed this and one real 46-second file found it in one measurement.** Every probe used during development put its energy where the effect is flat, so the broadband match happened to be right on them. **Seventh time synthetic material has been too clean to answer the question asked of it.**
  - **Squash defaults to 62, above a mid position, because the side-chain arrives twice-filtered.** The pre EQ takes ~4.7 dB out of the lows and R37 takes 10 dB more below 1 kHz, so the cell sees far less than the raw signal: 62 here lands around **7.25 dB** of gain reduction on speech at nominal level, where the same number on the Opto Comp panel with a flat side-chain gives **11.6**.
  - **IT WAS 80, AND WHAT THE MOVE PRESERVES IS THE OPERATING POINT, NOT THE NUMBER.** 80 delivered that same ~7 dB under the old Peak Reduction taper, which topped out at 13 dB of reduction across its entire travel. The fitted taper reaches 27, so 80 on the same clip became **14.2 dB** — double the compression on the default patch, silently, from a change made two layers away in the compressor. **Every Squash figure recorded in this file before the taper fit refers to the old law** and is not comparable to a Squash reading taken now.
  - **The chain levels phrases, not syllables, and that is the T4 cell rather than a setting.** 10 ms of attack into a release measured in seconds cannot follow a syllable. Measured across envelope rates at fixed settings: a 0.1 Hz swell flattens by **1.3 dB**, a 3 Hz one by **0.16**. The levelling tests use a slow envelope for that reason — a fast probe makes a working compressor look idle.
  - **Crest factor is the wrong probe for this and the tests say so.** At Squash 80 the chain takes 12 dB of gain reduction while leaving crest factor slightly *higher* than the input — a 10 ms attack into a multi-second release lets every onset overshoot by design, and after makeup those overshoots are the peaks. The tests measure **spread of short-term RMS** instead, which is what a leveller actually reduces.
- **Soft Clipper's KNEE positions are depth-matched, and they were not.** EARLY / MID / LATE select the exponent on the reduction law `r = 6 dB · tanh^n(excess / knee)`. At one shared knee, `tanh^n < tanh^2` everywhere for n > 2 — each extra factor can only take away — so raising the shape lowered the reduction at **every** excess and only converged back at the 6 dB bound. **The switch was a second, hidden depth control**, which is why "LATE sounds cleaner at the same threshold" was reported and was true: it was doing less. The tangle was already on record — the default Headroom had to move 8 → 6.5 when the default shape moved tanh² → tanh³, purely to put the depth back.
  - **Each shape now carries its own knee** (`SHAPE_KNEE_DB`, **8.490 / 7 / 6.221 dB**), derived from `SHAPE_ANCHOR_DB = 8` so that a peak 8 dB over the threshold loses the same 3.25 dB in all three positions. Below the anchor EARLY does more, above it LATE does, and they cross exactly at it — a pivot, which is what a knee control is. **Anchored on the default shape, so its knee is returned rather than recomputed and the stock patch is bit-identical**; only the two non-default positions moved, each toward the other's depth.
  - **The anchor was first set to 6** from crossings measured at the default (p50 1.2 dB, p90 3.0, max 6.1) — the idea being to pin it at the top of that distribution, so the reading the lamp shows and the ear hears as depth holds still while the p50/p90 bulk stays free to differ. ⚠ **Those figures are a raw-signal proxy and the anchor is now 8 — see the next two bullets. Do not use 6 or the 9.075 / 7 / 6.008 knees for anything.**
  - **THE ANCHOR IS 8, AND 6 CAME FROM A BROKEN PROXY.** The crossing figures it was derived from are measured on the **raw signal at base rate**; the curve sees the **pre-emphasised, 4× oversampled** one, whose peaks are higher. Recovering the excess the curve actually saw — by inverting the shipped curve through the reduction it applied, which needs no new instrumentation — gives max excess **7.52 / 9.95 / 9.24 dB** on three real narrators against a proxy reading of 7.19 / 5.58 / 6.28. The proxy under-reads by up to 4.4 dB, and it under-reads **most on the files where the stage works hardest**.
  - **8 is a min-max fit over three narrators × Headroom 4–8**, the range where the stage does real work. Peak-GR spread across the shapes is a pure function of the true excess and the anchor, so it sweeps exactly: mean 0.53 / 0.34 / **0.22** / 0.19 / 0.17 and worst 0.68 / 0.48 / **0.36** / 0.42 / 0.48 at anchors 6 / 7 / 8 / 8.5 / 9. 8 minimises the worst case and is within 0.05 dB of the best mean. The optimum is broad — anything from 7 to 9 beats 6 — so the exact value is not load-bearing.
  - **Measured on three narrators at three Headrooms: spread 0.51–1.50 dB shared → 0.04–0.36 anchored.** At the shipped default it is 1.35 → **0.08** on one file, 0.89 → 0.25 and 1.01 → 0.18 on the others. **Moving the anchor cannot move the default patch** — the default shape's knee is returned as `KNEE_DB` rather than recomputed — which is what made re-deriving it safe.
  - **What it buys, and what survives: on crossings distributed like real speech, peak GR spread goes 1.72 / 0.92 / 0.49 dB → 1.12 / 0.92 / 0.79, and residual distortion 13.9 dB of spread → 5.8.** So the old switch moved depth 3.5x and distortion 13.9 dB *together*; now the depth is held and 5.8 dB of distortion difference remains — the same depth spent on fewer, deeper crossings. **That remainder is the control.** Matching is exact only at the anchor: on an outlier 6.65 dB over the spread is 1.49 → 0.15 dB, on one 10.35 dB over 0.92 → 0.67, the shapes diverging again above the anchor by design.
  - **The corpus's `speechLike()` cannot see any of this and says the opposite.** Its syllables all land within a few dB of each other, so at the shipped Headroom they never reach the threshold at all — the entire output is one injected outlier sitting at p50 9.6 dB / max 11.5 excess, *above* the anchor, where the ordering reverses. `test/dsp/softClipper.test.js` grows a `variedSpeech()` whose crossings reproduce the real distribution (p50 1.25 / p90 2.93 / max 4.16). **Ninth time synthetic material has been too clean to answer the question asked of it.**
- **HF Emphasis is an AIMING control, and it was a hidden depth control too.** The pre/de-emphasis pair shelves +N dB above 3.5 kHz before the clip curve and exactly inverts after it, so its documented job is pulling clipping's own odd harmonics back down. That is the secondary effect. The primary one is that the detector reads the **unfiltered** downmix while the curve sees the **pre-emphasised** signal, so HF-rich peaks are lifted toward a threshold that never moved — the knob decides *which* transients get worked on. Measured on two bursts of **identical peak amplitude** differing only in spectrum, at Headroom 6.5: the 110 Hz burst holds at **1.88 dB of reduction across the entire knob** — exactly, because a peak with no energy above the corner comes back through the inverse unchanged — while a fricative-shaped one goes **3.00 → 5.84 dB**.
  - **Uncompensated, that made "turn it up to add harshness" a fair reading of the panel.** On sibilant passages peak reduction drifted **1.28 → 5.68 dB** across the knob at fixed Headroom, and the caption read "harshness, not tone" — a control defending itself against a charge that was true. Same amount/character tangle as the KNEE switch, different mechanism: there the depth moved with the exponent, here it moves with the *spectrum of the material*, which is why no static compensation constant can work and the knee's fix does not transfer.
  - **The compensation measures the lift and gives it back to the threshold** (`liftDb`, `LIFT_TAU_S`): a second peak follower on a pre-emphasised copy of the downmix, its dB ratio against the existing one, gated and smoothed exactly like the speech tracker. Nothing is fitted. Bounded in `[0, emphasisDb]` **by construction** — the shelf is a pure boost, magnitude within [0, N] dB to four decimals with no corner overshoot — so `emphasisDb = 0` compensates by exactly zero and the shipped default patch is untouched. Result: depth drift **4.39 → −0.06 dB** on a sibilant bed, **4.00 → −0.28** on a mixed one, **0.02 → 0.00** on an LF one, with the aiming fully intact.
  - **THE TIME CONSTANT IS THE DESIGN, NOT A TUNING.** A fast tracker destroys the feature by construction: the fricative arrives, raises the tracker, the threshold rises with it, and the fricative gets no extra reduction — the compensation cancelling precisely the selectivity it exists to preserve. At 3 s it is a per-passage reading, so an isolated 30 ms burst moves it 0.15 dB and still gets its full 2.8 dB of extra reduction. Pinned from **both** sides (0.02 s and 0.2 s fail it, 30 s fails it too).
  - **Two bugs found only by measuring, both silent.** `T_MAX = 0.95` clamps the threshold against digital full scale, but the curve now sees a signal lifted above it — so on exactly the material the feature is for, the clamp handed back the depth the compensation had just removed. It is now scaled by the lift. And the lift **had to be seeded during the speech tracker's 500 ms warm-up rather than ramped into**: the tracker adopts a real level the instant its window closes and the stage starts working, so a lift still climbing from zero on a 3 s constant left the opening of every file uncompensated. Same disease the warm-up was invented for, same cure, and it accounted for most of the drift the compensation appeared to be failing to remove.
  - **A test that passes under mutation is not a guard.** The single-fricative test first read `liftDb` at end-of-file, four seconds after the burst had decayed — it passed at a 20 ms time constant, i.e. it did not test the thing its comment claimed. Measuring at the end of the burst, plus a direct step-response test, fails both fast mutations. ⚠ **Sustained noise cannot probe this stage at all**: the noise floor is a valley follower, so on continuous material it settles at the signal's own level, the gate never opens and the tracker never updates — the first HF probe measured a stage that was not running. Third time that trap has been recorded here.
  - **THE LIFT IS MEASURED AT THE LOUD MOMENTS ONLY (`LIFT_GATE_DB`), and averaging over all voiced material over-read it 2x.** Found on the first real narration file: the quantity being corrected is how much *the peaks that reach the curve* were lifted, but fricatives raise the emphasised envelope during instants that never come near the threshold. Measured against the lift that would hold depth flat (recovered from the stage's own 0.62 dB-per-dB Headroom sensitivity): all voiced samples read **0.68 / 1.74 dB** at HFE 6 / 12, within 3 dB of the speech level **0.34 / 0.85**, target **0.31 / 0.85**. The gate is `fastPeakDb >= speechLevelDb` — no calibration, since the tracker is already peak-referenced and this is just "the moments Headroom is measured from".
  - **Real narration, Headroom 6.5, peak GR across HFE 0 → 12: pre-compensation 3.02 → 3.55 (+0.53), compensated-but-ungated 3.02 → 2.61 (−0.41), gated 3.02 → 2.92 (−0.10).** Ungated it flipped the sign of the error rather than removing it. Total added distortion over the same sweep: −54.6 → −52.1 dBFS uncompensated against −54.6 → −55.9 gated, with the touched-sample count still rising 1.8× — aiming intact, depth held.
  - **⚠ IT DOES NOT HOLD PEAK REDUCTION FLAT ON EVERY FILE, and claiming it did was a one-narrator result.** Three real files, peak GR across HFE 0 → 12: **3.02 → 2.92** (holds), **2.21 → 5.47**, **2.77 → 5.17** (do not). The mechanism is structural, not a tuning error: the loud-moment average lift reads 0.65 and 1.63 dB on those two while the single deepest event is lifted about 9 dB, and peak GR is set by that one event. A statistic slow enough to leave an isolated fricative its extra reduction — the whole feature — cannot also cancel it on a peak that *is* an isolated fricative. **The two goals are contradictory and the stage resolves them in favour of the aiming.**
  - **What it does deliver on all three: the BROAD inflation is gone.** Growth in total added distortion across the knob falls from **+2.5 / +4.6 / +10.8 dB to −1.3 / +1.0 / +7.7**, and growth in samples touched roughly halves. So "raising HFE quietly makes the whole stage work harder" is fixed; "raising HFE never deepens anything" was never achievable and is not claimed.
  - **⚠ HARD-LIMITED MATERIAL IS THE WORST CASE by a wide margin** — the heavily mastered clip shows **6× the crossings and +7.7 dB of distortion** at HFE 12 even compensated. Limiting flattens the peak envelope, so a small threshold change moves an enormous number of samples across it. On that input HF Emphasis is a far stronger control than the panel implies.
  - **⚠ THE SYNTHETIC CORPUS EXAGGERATED THE PROBLEM AND FLATTERED THE FIX, and this is the first time it erred by EXAGGERATING.** The sibilant synthetic bed showed 4.4 dB of uncompensated drift; real narration shows 0.53. Real speech barely lifts its own **peak envelope** even where it is full of fricatives, because a fricative does not dominate a 1 ms / 150 ms follower the way first-differenced noise does. Same for the residual spectrum: on synthetics the centroid moved 10.6 → 6.2 kHz across the knob, on the real file **1443 → 1302 Hz**, because real clipping distortion is already overwhelmingly low — 60% in 500 Hz–2 kHz and **0.5% above 8 kHz**, against 53% above 8 kHz on the synthetic. The harshness claim survives but is modest: 4–8 kHz residual falls **3.6 dB** across the knob. **Tenth time synthetic material has failed to answer the question asked of it.**
  - **The default Headroom was re-derived on the real file and deliberately left at 6.5.** That narrator lands on **exactly 3.21 dB** at Headroom 6.5 on the pre-compensation build — the same number recorded for a different voice, which is the strongest evidence this constant has. The compensation costs the stock patch 0.24 dB (3.21 → 2.97) and 6.35 would return it; not taken, because 0.24 dB is inside the spread between two narrators and moving a shipped default to chase it on a sample of one is how a constant stops meaning anything.
- **PEAK-MATCHED, THE KNEE SHAPES PIVOT AND HF EMPHASIS ONLY COSTS.** The question a peak-control stage is actually asked — for a given output peak, which settings distort least — measured on 35.5 s of real narration by binary-searching Headroom to a fixed output peak at every setting. **Not** matched on peak gain reduction, which is the instrument reading that invalidated the hysteresis work.
  - **HF Emphasis is monotonic and 0 is best, by 2.2–3.4 dB.** At 2 dB of peak reduction the residual runs **−35.64 / −34.99 / −34.20 / −33.28 / −32.20 dBc** across HFE 0 / 3 / 6 / 9 / 12, with samples touched going **0.77% → 2.39%**; at 3.5 dB of reduction, **−27.17 → −24.95** and 2.90% → 7.86%. The **>2 kHz** part of the residual moves the same way (−41.18 → −38.73), so it is not trading low-frequency distortion for high — it is worse on both bands. **The shipped default is HFE 6**, which on this measure costs about 1.4 dB. That is not automatically wrong: the knob's job is AIMING — deciding which transients get worked — and this measurement cannot see whether catching the sibilant instead of the plosive is worth 1.4 dB. But the case for a non-zero default now has to be made on aiming, not on cleanliness.
  - **⚠ THE "RESIDUAL MINIMUM AT HFE 3–5" RECORDED ABOVE IS A CASUALTY OF THE SAME ERROR.** That U-curve was measured at FIXED Headroom, where raising HFE also deepens the stage. Matched on output peak the residual is monotonic in HFE with its minimum at 0 — there is no interior optimum, and therefore nothing for an automatic HFE-setter to find.
  - **The KNEE shapes cross, which is what the anchored knees were built to do.** At 2 dB of peak reduction EARLY wins (**−35.64 / −35.34 / −35.11** for EARLY / MID / LATE); at 3.5 dB LATE wins (**−27.17 / −27.60 / −27.87**), also touching slightly fewer samples (2.75% against 2.90%). So the switch is a genuine pivot on the axis that matters, not a depth control in disguise — but it is worth at most **0.7 dB**, against HF Emphasis's 3.4, so it is the smaller lever by a factor of five.
  - **⚠ A HARNESS BUG FOUND BY A COLUMN THAT MADE NO SENSE.** The first run compared every row against a single bypass render taken at HFE 6, so rows at other HFE values measured the emphasis pair's own round-trip difference as if it were clipping. It surfaced as samples-touched reading **25% at HFE 0 against 1.26% at HFE 6** — a pattern with no mechanism behind it. With a per-HFE reference the same column reads 0.77% / 1.26% / 2.39%, monotonic. The residual numbers from that run were wrong in the same direction; only the HFE 6 rows had been valid.
- **THE ALIASING SHARE OF THE SOFT CLIPPER'S RESIDUAL IS NEGLIGIBLE — 70–76 dB BELOW IT — so 8× oversampling buys nothing.** Answered by building the real 8× path (`COMPRESSOR_OVERSAMPLE_8X`) and differencing the two outputs, after two improvised instruments failed. The alias magnitude is the **difference signal** between the 4× and 8× renders, not the difference of their two levels: measured at 13 dB of drive into a fixed threshold, the residual is **−16.13 dBc** on the reference narrator while the 4×-vs-8× difference is **−89.09 dBc** against a bypassed floor of −92.4 — an alias contribution of about **−91.8 dBc**. Across three narrators and 7/13/19 dB of drive it never rises above 71 dB under the residual. The residual is genuine in-band harmonic distortion, so the levers that matter are the ones that generate fewer harmonics, not more oversampling.
  - **The physical reason it is this small**: at 4× the curve runs at 192 kHz and only content above 96 kHz folds. A tanh³ on speech has essentially nothing left by the 32nd harmonic, so there is almost no energy up there to fold back.
  - **⚠ COMPARING THE TWO LEVELS IS TOO INSENSITIVE TO SEE IT, and the first version of this measurement did exactly that** — it reported 0.00 dB differences on every file and band, which reads as "no effect" but actually means the effect is far below the last printed digit. Two signals can read the same dBc and still differ; the difference has to be measured as a signal.
  - **⚠ THE TWO PROFILES DO NOT SHARE A LATENCY — 50 samples at 4×, 52 at 8×** — so anything differencing them must align on each instance's own `latencySamples`. `SoftClipperKernel` takes `{ oversample: 8 }` and reports accordingly; an unrecognised value falls back to the shipping path rather than producing a third behaviour. Pinned in `test/dsp/oversample.test.js`.
  - **⚠ TWO EARLIER HARNESSES FAILED, and both are easy to repeat.** A 48 kHz vs 96 kHz comparison failed its own control — a hand-rolled halfband read **+2.8 dBc of round-trip error at every alignment offset**, uncorrelated rather than misaligned. And **a single-tone test cannot answer this at all**: every product of one sinusoid through a memoryless curve sits at k·f0, and folding maps k·f0 to another multiple of f0, so aliased energy lands exactly on top of legitimate harmonic bins. That attempt also mis-sited the tone off the analysis grid and reported a constant −5.6 dBc that did not move with drive — an alias figure that does not scale with drive is not an alias figure. **The lesson that held: run the control first, and prefer tested code over an improvised instrument.**
- **The Soft Clipper reports a RESIDUAL, and it is the readout the other two cannot stand in for.** The lamp says how deep, ENGAGED says how often, and a setting can hold both steady while doubling the damage — measured across HF Emphasis on real narration, peak reduction moves 0.1 dB while the residual moves 2.5. It is the number behind the DELTA button: what that mode auditions, this reports. **In dBc**, residual energy against dry energy, so it is invariant to how loud the file is and to Output Trim (a gain match for A/B has no business moving a diagnostic), and it is the unit this stage's measurements were already recorded in.
  - **Measured where the delay-aligned dry signal already exists** — the same line DELTA uses, and the only point in the kernel where a dry and a finished wet sample sit together. Anywhere else compares the oversampler's group delay against itself. It costs one multiply-add per sample.
  - **TWO SMOOTHED ENERGIES, ONE DIVISION — smoothing the RATIO is a different measurement and it shipped first.** A per-block ratio is large wherever dry is small, so its running mean is dominated by the quietest voiced blocks, which carry almost none of the distortion. Against a whole-file energy ratio across HFE 0 → 12 it reported a **minimum at 5–6 on a file whose residual actually falls monotonically to 12**, and compressed a real 2.4 dB span to 0.4. Two energies reproduce the whole-file figure to a constant per-file offset (−0.8 / −1.0 / +0.8 dB on three narrators, the gating difference), so comparisons within a file are exact and the shape is right on all three.
  - **⚠ ITS FLOOR IS THE OVERSAMPLER, NOT ZERO.** The residual runs from the RAW input to the finished output, so it contains everything the stage does — including the oversampler's reconstruction error, present whether or not the curve fires. Measured fully bypassed: **−70.7 dBc on speech, identical at every input level and every emphasis setting**, which is what a linear error looks like. That is 25–40 dB below the range this stage produces in use (−30 to −45 dBc on three real narrators), so it cannot affect a comparison between settings — but a reading near −70 means "the oversampler and nothing else", not "clean".
  - **Gated and windowed exactly like ENGAGED** (voiced blocks, 2 s) so the two figures beside each other describe the same stretch of audio. Energy is averaged and then converted, never the reverse — a mean of dB is a geometric mean of powers, which on a quantity that is zero for most blocks reads far below the true ratio.
  - **What it is for, and the open question.** Real narration puts the residual minimum partway up the HF Emphasis knob on some material (**HFE 5** on a raw file, **3** on a hard-mastered one) and monotonically at the top on others — a U-curve from two competing terms, low-frequency distortion falling as the compensation raises the threshold while high-frequency distortion rises as more fricatives are caught. Listening independently preferred HFE 3–5. **Whether the measured minimum is the setting that sounds best is not established**, and it is the question that decides whether an automatic version is worth building: this stage already has one recorded case — the KNEE shapes — where 9.2 dB LESS residual energy sounded MORE conspicuous, because sparse distortion is more noticeable per unit energy than continuous distortion.
- **The Soft Clipper can generate EVEN harmonics now, and before this it generated exactly none.** The curve is odd symmetric — one of the five guarantees at `MAX_REDUCTION_DB` — and an odd curve produces odd harmonics and nothing else. Measured: on a 220 Hz tone 6 dB over threshold **H2 sits at −144.3 dB**, and on three real narrators the even-order energy is **exactly zero**, using the decomposition `F_even(x) = (F(x) + F(−x))/2`, which returns a buffer of zeros to the last bit. Odd harmonics are the buzz and fizz this file already documents; the warmth people describe as tube or tape is second and fourth order, and **no setting of this stage could reach any of it.**
  - **`asymmetry` (0–100) is a DC offset before the shaper, scaled to the threshold.** On the same tone at 6 dB over: H2 goes **−144.3 → −38.8 → −26.8 → −22.2 dB** across asym 0 / 0.05 / 0.20 / 0.35, overtaking H3 at the top — the classic tube signature. On real narration the even content lands at **−50 dBc at asymmetry 15 rising to −34 at 100**, within 2 dB across three very different files, with output level moving 0.04–0.16 dB.
  - **IT IS ADDITIVE, NOT A REBALANCING**, which is what makes it a character control rather than the second hidden depth control this panel has already shipped twice. **H3 moves by at most 1 dB across the entire sweep.** Scaled to `T` rather than absolute, so level-invariance survives; pinned by a test that fails on a fixed offset.
  - **Everything is ABSENT at 0, not flat.** The offset and the DC blocker are both bypassed, so the shipped patch is bit-identical to the build before this existed — the same rule the emphasis pair follows, and the thing that buys the right to put a colouring control inside a stage whose identity is transparency.
  - **⚠ THE DC BLOCKER WAS NEARLY DROPPED ON A ONE-OPERATING-POINT MEASUREMENT.** At the default the DC is 70–90 dB below peak and looks like nothing. Under drive it is a different quantity: with the threshold 30 dB down and no blocker, a 120 Hz tone leaves **−45.2 dBFS** of DC and an input that *already carries DC* comes out **5.1 dB below its own peak** — which shifts the waveform bodily and corrupts the peak measurement ACX is built on. `DC_BLOCK_HZ = 2`: rejection is total at any corner, so the corner only trades settling against disturbance, and 2 Hz leaves −123.5 dBFS in 0.04 s while costing **−35.1 dBc against −29.9 at 5 Hz and −17.2 at 20**.
  - **The bound moved, by a stated amount.** The curve still reduces ≤ `MAX_REDUCTION_DB` relative to what it *sees* (`x + off`), but the stage's attenuation is measured against `x`, and subtracting the offset separates the two: worst reduction **6.008 / 6.036 / 6.109 / 6.249 dB** at asymmetry 15 / 30 / 60 / 100 (`ASYM_MAX_BOUND_EXCESS_DB`). **The failure that would have mattered does not occur** — zero sign flips across a full sweep at maximum asymmetry, and that is its own test.
  - **THE SIGN IS CHOSEN BY MEASURING THE WAVEFORM'S OWN LEAN.** Even content is *identical* for ±offset (−37.4 dBc either way on all three files), so the sign buys none of the warmth — what it changes is how much *other* distortion is paid for it, and that tracks the material's skew. Speech is asymmetric by nature and the polarity depends on the speaker, the mic and any flip in the chain, so it cannot be assumed. The offset now leans **against** the skew, tracked in real time from a third moment of the pre-emphasised downmix (`SKEW_TAU_S`) — a property of the *input*, like the speech level, so unlike the HFE auto-setter it needs no counterfactual outputs. Measured at asymmetry 60: the file with skew **+0.65 goes −31.75 → −35.01 dBc** of total distortion, and the two negative-skew files are unchanged because positive was already right for them.
  - **⚠ SCALING THE MAGNITUDE BY THE SKEW SILENTLY TURNS THE KNOB OFF.** The first version used `direction = -tanh(skew / scale)`, which reads as an elegant continuous sign and commits properly on real material — and gives *zero* offset on symmetric material, so the control does nothing at any setting. Caught by even-order energy going to exactly zero on synthetic probes, which are sums of sines and symmetric to the last bit. **Only the sign comes from the skew; the magnitude is the feature and must not depend on the material.**
  - **⚠ THE ESTIMATE IS LARGE AND WRONG EARLY ON, AND THE DECISION IS STICKY, so one early excursion latches for the whole file.** On a probe whose settled skew is 0.002 the running estimate reads **1.15 at 0.5 s, 0.27 at 1.0, 0.12 at 1.5, 0.011 at 4.0** — off by three orders of magnitude at half a second. That is estimator variance, not bias: a ratio of two one-pole averages of x² and x³ over half a second of syllables says almost nothing. The first build decided at the speech tracker's 500 ms warm-up and latched the **wrong sign on symmetric material**. The decision now waits a full time constant of gated evidence and holds the shipped default until it has it, so the opening of a file is never worse than before.
  - **A polarity-flipped recording is now processed identically**, since flipping the input flips its skew and therefore the chosen offset. Good in itself — mic polarity is arbitrary. ⚠ It also means the `F_even = (F(x) + F(−x))/2` decomposition **cannot** measure even content on skewed material any more: the negated run is not the same processing. The even-harmonic tests use symmetric probes, where the deadband holds the sign still, for exactly that reason.
- **The Soft Clipper's HF LOSS is not gap loss, and getting that wrong would have cost the stage a guarantee.** Gap loss is the reproduce head averaging flux across a finite gap — `sinc(π·g/λ)`, a function of gap width, tape speed and frequency and **not of level**. Modelled faithfully it is an always-on shelf, which colours every sample of every file and costs "unity below T" outright. What actually makes tape lose top end when pushed is **short-wavelength self-erasure**, which is strongly level-dependent — and that is the version worth having, because a colour that vanishes with level leaves quiet material bit-exact.
  - **Measured: exactly 0.00 dB at every frequency at and below the threshold, at full knob.** Above it the shelf arrives — at −2 dBFS into a −14 dBFS threshold, isolated by subtracting the same measurement with the knob at zero, it runs **0.00 / −0.17 / −1.62 / −2.87 / −3.64 dB** at 100 Hz / 1k / 4k / 8k / 16k. Driven by level *relative to the threshold*, so it is level-invariant like everything else here.
  - **THE STRUCTURE IS A BLEND, NOT A RECOMPUTED FILTER**: `out = g·x + (1−g)·lowpass(x)`, one fixed one-pole and a per-sample `g`. That is exactly a first-order high shelf — unity at DC, plateauing at `g` above the corner — with two properties a moving biquad would not have. It is **exactly** transparent at `g = 1`, so the bypass is free rather than approximate. And it **provably cannot boost**: `|g + (1−g)·LP| ≤ g + (1−g)·|LP| ≤ 1` for any `0 ≤ g ≤ 1`, since a one-pole lowpass has magnitude at most 1 everywhere. "Never boosts" survives by construction, which matters for a filter whose depth moves per sample.
  - Mutations caught: making the shelf static (i.e. modelling gap loss properly) and blending the wrong way round.
- **The Soft Clipper's HYSTERESIS IS PINNED AT 100 — the second pin, on different evidence from the first, and after listening.** At matched output peak it costs about 1 dB of total residual, but the total hides the point: it moves **2.6 dB of distortion off sustained speech and 1.3 dB onto onsets** (onsets −28.54 → −27.24 dBc, sustained −50.50 → −53.08, onset advantage 21.97 → 25.84 dB), and sustained speech is where distortion is most exposed. The A/B at matched output peak confirmed the effect is modest and does no harm. Cost of leaving it on: **54× realtime against 60×** bypassed.
  - **⚠ THE DEFAULT HEADROOM MOVES 6.5 → 7.0, and this time the offset is measured on output peak.** The exact match is 7.155; 7.0 is the step-grid value, landing the stock patch at −3.095 dBFS against −2.986. **⚠ The first pin moved it to 7.5 on the peak-GR match — an overstatement of a full dB, the same error that invalidated that pin.**
- **⚠ THE FIRST HYSTERESIS PIN WAS MADE ON A BROKEN MEASUREMENT and was reverted; the retraction stands and is why the second pin was argued differently.** The evidence was a "depth-matched" sweep holding **peak gain reduction** constant — the deepest reduction the curve applied at any one instant. That is an instrument reading, not what the stage delivers: its job is peak **control**, measured by the **output peak**. The two come apart precisely because the memory dips the threshold on transients, so a higher Headroom plus a deeper dip reaches the same reduction figure from a higher starting point and the peak lands higher while the meter reads the same. Found by ear first — "Y sounds cleaner, but the peaks in X are lower, so it's not 1:1" — and the ear was right.
  - **RE-MATCHED ON OUTPUT PEAK THE RESULT INVERTS.** All rows land at −2.765 dBFS out on the same 35 s of real narration: **hysteresis 0 → −35.73 dBc on 1.21%** of samples (Headroom 6.98), **hysteresis 100 → −34.66 on 1.01%** (7.50), **slope 2.0 → −28.59 on 1.00%** (7.72), **slope 4.0 → −24.38 on 1.01%** (7.81). Raising the slope is **6–10 dB worse** for the same peak control on the same share of samples, and the memory itself **costs about 1 dB** rather than saving 2.
  - **Confirmed across the whole reachable range, not one point.** Matched on output peak at targets from −2 to −6 dBFS (1 to 5 dB of peak reduction), hysteresis 100 is worse on residual at **every** target — by 0.34 / 0.82 / 1.56 / 0.24 dB. So the memory buys nothing in the peak-reduction-versus-distortion trade that lowering Headroom does not already buy. ⚠ **It does consistently touch FEWER samples** (7.34% against 11.85% at −6 dBFS, for 0.24 dB more energy), so what it actually trades is "less often, harder" — and that is precisely the axis where the KNEE precedent recorded measured energy disagreeing with the ear. The energy verdict is clear; the perceptual one at the deep end is not.
  - **⚠ THE STAGE'S PEAK REDUCTION IS CAPPED AT `MAX_REDUCTION_DB` = 6 BY CONSTRUCTION**, so on the reference clip (input peak −1.00 dBFS) no Headroom setting reaches an output peak below about −7 dBFS. Targets past that saturate rather than failing loudly, which is worth knowing before reading a sweep that includes them.
  - **The two settings do the same job — that is what settles it.** At matched output peak, hysteresis 0 and 100 are identical on output RMS and on **every percentile of the output level distribution** (p99 −10.75, p99.9 −6.32/−6.33, p99.99 −3.85/−3.80). Same peak control by every measure, one of them with less distortion.
  - **⚠ THE LESSON IS THE MATCHING VARIABLE, and it invalidated a chain of conclusions reported here as measured.** "Depth-matched" only means something once the depth is the one the stage exists to deliver. Matching on peak GR flattered every setting that reached the same reading by doing more shaping from a higher threshold. **Every depth-matched figure recorded for this stage before this correction is suspect for the same reason** — the slope sweep, the 1.8 dB headroom equivalence, and the "half as many samples" claim all came from it.
  - **What survives is the loop and the onset bias**, both real and measured — the loop 0.61 → 1.31 → 1.88 dB across the knob on a 100 ms ramp. They are not free, which is why the second pin is argued on the DISTRIBUTION of distortion rather than on its total.
  - **`HYST_SLOPE_DB_PER_DB` survives the retraction on its own merits.** `HYST_MAX_DB` and `HYST_KNEE_DB` were two names for one degree of freedom — the pairs (3,3), (6,6) and (12,12) measure identically because the clamp never binds at the shipped slope — and 0.5 is exactly the old 3/6, verified bit-identical sample for sample. That reparameterisation is independent of the matching-variable error. ⚠ **The cap is only inert at the shipped slope**: it binds above ~6 dB of drive at slope 0.5, but at 1.5 dB at slope 2, so editing the slope alone does not reproduce any row of the (now void) sweep.
- **THE HYBRID PEAK PATH IS WIRED: a `Limiter` knob that shares the peak control between the lookahead limiter and the curve.** The limiter aims at a ceiling `LIMITER_MAX_ABOVE_DB` above T and the knob closes that gap, so it decides **how the work is split**, not how much there is — Headroom still sets that. Measured on real narration at Headroom 7, the curve's own peak reduction falls **3.57 → 2.45 → 0.85 → 0.02 dB** across the knob: at the top the curve is idle and essentially all the peak control is gain rather than shaping. **Drive 0 / limiter 0 is bit-identical to the build before either existed**, latency included.
  - **⚠ IT CHANGES THE STAGE'S LATENCY — about 1 ms to about 5 ms** (50 samples to 242 at 48 kHz; 50 to 226 at 44.1, since the lookahead is a fixed 2 ms and only the COUNT moves with the rate) — and only while engaged. The offline apply path reads `latencySamples` per render and is correct either way; toggling it under a running preview shifts the timeline by that much, which is why it is a research control rather than something to automate. Pinned by a test that finds where an impulse actually lands rather than trusting the number.
  - **⚠ THE RESIDUAL DELIBERATELY DOES NOT COUNT THE LIMITER.** The dry side of the residual measurement is fed POST-limiter, so `RESIDUAL` keeps meaning "what the curve added" instead of silently absorbing intended gain change. Conflating those two is exactly what made a direct residual comparison between limiter and curve meaningless.
  - **⚠ AND THAT DELAY IS NOT THE STAGE'S.** Feeding the dry side post-limiter means it already carries the limiter's 2L, so the dry delay needs the OVERSAMPLER's latency only. Adding the full stage latency over-delays it and the "residual" becomes the difference between two unrelated moments — measured when it was wrong, **+4.9 dBc, larger than the signal itself**.
  - **⚠ IT IS NOT MONOTONIC AT SHALLOW SETTINGS.** With the ceiling several dB above T the limiter reshapes the region around a peak without removing the crossing, and the curve can end up doing slightly MORE: at Headroom 4, **1.40 dB at limiter 0 against 1.74 at limiter 50**. The "takes work off the curve" claim holds where the limiter is actually taking the peaks, not across the whole knob at every Headroom.
  - **Mutations caught: over-delaying the dry side, cutting the limiter out of the signal path, and — only after the test was strengthened — dropping the ceiling factor**, which turns the balance into an on/off switch while leaving both the endpoints and the monotonicity intact. Only asserting that the MIDDLE of the knob is genuinely intermediate catches that. ⚠ That assertion also needed a probe with real peaks: on plain `speechLike` the curve reaches 0.08 dB at any sane Headroom and the gradation is invisible. **Thirteenth time synthetic material has been too clean.**
- **LOOKAHEAD LIMITER — the gain-reduction module behind it** (`src/audio/dsp/lookaheadLimiter.js`). The soft clipper takes peaks down by reshaping samples, which generates genuine in-band harmonics (−16 dBc at 13 dB of drive, and 8× oversampling changes it by nothing). A lookahead limiter takes the same peaks down with a smooth **gain envelope**, so its error is intermodulation and slight pumping rather than a harmonic series on top of the voice. The intent is that the limiter does the bulk of the peak control and the curve catches what slips past.
  - **THE NO-OVERSHOOT GUARANTEE IS STRUCTURAL, and the construction exists for it.** `gReq = min(1, T/|x|)`; `gMin` = centred running min over `[n−L, n+L]`; `g` = triangular smoother of `gMin` with **the same support**. Then `g[n] ≤ gReq[n]` always, in one line: `g[n]` is a convex combination of `gMin[k]` for `k` within L of n, and every such `gMin[k]` is a min over a window that *contains* n. ⚠ **Widen the smoother past the min window and the guarantee is gone** — that is the mutation, and it is caught. Latency is 2L; O(1) per sample via a monotonic deque and two running-sum boxcars.
  - **⚠ A CIRCULAR DELAY READ-BEFORE-WRITE DELAYS BY ITS LENGTH, and sizing it `2L+1` instead of `2L` put the envelope one sample off the peak it was computed for.** On a bare impulse that is the entire error: measured, it overshot the threshold by 0.2% — small enough to read as float noise, large enough to void the guarantee. Found by an adversarial test rather than by inspection.
  - **⚠ IT IS NOT UNITY BELOW T, AND AN EARLIER TEST NAME CLAIMED IT WAS.** The curve is unity below the threshold sample by sample; the limiter's envelope is smoothed over ±L, so anything within L of a crossing is ducked whether or not it is itself over T. Measured on three narrators at a −14 dBFS threshold with 2 ms of lookahead: **24–36% of the sub-threshold samples are gain-reduced, by 2.2–5.4 dB on average and up to 13 dB**. Reported by ear as a tonal change below the threshold, and that reading was right. It is not a defect — it is what a smooth gain envelope does, and it is the limiter's central difference from the curve. The test is renamed to what it actually pins (a signal that NEVER crosses is a pure delay) and the ducking now has its own assertion.
  - **⚠ LENGTHENING THE LOOKAHEAD MAKES IT WORSE, so the two knobs pull against each other.** 2 ms → 5 ms takes the ducked share from 31.2% to 36.1% on the reference narrator. But a window shorter than a cycle is its own problem: on a tone 3 dB over the threshold, 80 Hz measures **−39.2 dBc at 2 ms and −151 at 5 ms** — at 2 ms the gain follows the waveform rather than its envelope, which is harmonic distortion of the bass rather than gain riding. Clean from 200 Hz up at either. Both are pinned.
  - **PEAK-MATCHED, MOVING WORK ONTO THE LIMITER LOWERS THE CURVE'S RESIDUAL ON ALL THREE NARRATORS — 2 to 9 dB — and the win grows with how hard the material is.** Headroom re-searched per row so every row of a file lands on one output peak. greenberg (target −5.0 dBFS, 4.0 dB of peak reduction): Headroom **4.58 / 4.87 / 4.87**, curve peak GR **4.96 / 4.14 / 2.73 dB**, curve residual **−38.51 / −40.51 / −42.52 dBc** across Limiter 0 / 25 / 50. messy (−6.0 dBFS): Headroom 2.01 / 2.14 / 2.14, curve GR 5.25 / 5.11 / 4.33, residual **−22.59 / −25.11 / −29.71**. art (−1.8 dBFS): Headroom 0.72 / 0.77 / 0.77, curve GR 5.51 / 4.11 / 2.57, residual **−12.54 / −15.49 / −21.89**. So the hybrid does what it was built for: the same peak control with a progressively smaller share of it taken by shaping.
  - **⚠ THE COMPARISON IS NOT LOUDNESS-NEUTRAL and an A/B has to account for it.** Output RMS falls 0.07 / 0.25 / **0.52 dB** from Limiter 0 to 50 on the three files — the limiter's gain reduction reaches below the peaks in a way the curve does not, which is the same sub-threshold ducking measured above wearing a different hat. On `art` half a dB is enough to decide an A/B on its own.
  - **⚠ AND THE RESIDUAL FIGURE STILL CANNOT ADJUDICATE BY ITSELF.** It deliberately excludes the limiter (dry side fed post-limiter), so it measures how much SHAPING distortion is left, not the total error against the source. It is the right number for "did moving work onto the limiter reduce harmonic distortion" and the wrong one for "which sounds better" — the limiter's own error is intermodulation and gain movement, which this does not count. The ear decides.
  - **⚠ HEADROOM BARELY MOVES, WHICH IS THE TELL THAT THE KNOB IS A SPLIT AND NOT A DEPTH CONTROL.** 0.05–0.29 dB across the whole knob on all three files, and Limiter 25 and 50 need the **identical** Headroom to three decimals on every file — the total peak control is the same, only its division changes. On `art` reaching even 0.43 dB of peak reduction takes Headroom 0.7: hard-mastered material has almost no crest left for the threshold to sit under, which is why its curve-only residual is −12.5 dBc and why it gains the most (9.4 dB) from handing the work over.
  - **⚠ A PEAK-MATCH TARGET MUST BE MEASURED PAST THE SPEECH TRACKER'S WARM-UP.** The first run measured from 1 s and on two of three files the output argmax landed at **1.0 and 1.8 s** — inside the warm-up, where the threshold is still high and the stage does nothing — so the target was a peak no setting could move and the search converged on meaningless Headrooms (0.000 on one file). Measuring from 4 s fixes it. Found by an argmax column, not by the peaks looking wrong.
  - **THE CEILING IS THE CONTROL FOR THIS, and it works: a low Limiter setting has the limiter take only the tops of the tallest peaks.** Ducked share of sub-threshold samples against the knob, three narrators: at 100 (ceiling = T) **31.2 / 26.0 / 23.8%**; at 75 (T+3) **12.8 / 13.6 / 18.1%**; at 50 (T+6) **3.5 / 3.0 / 11.0%**; at 25 (T+9) **0.6 / 0.2 / 4.8%**. So the tonal cost falls off very fast as the ceiling rises, and around 25–50 the limiter is catching only outliers while the curve handles everything from T up to the ceiling. ⚠ `art` is the outlier at every setting — it is the hottest of the three files, so more of it clears any given ceiling.
  - **BAND-SPLIT LIMITER — built, measured, NOT wired to a parameter** (`src/audio/dsp/bandSplitLimiter.js`). The broadband envelope's one measured cost is that it ducks 24–36% of sub-threshold samples, because a voice's peaks are overwhelmingly low-frequency and a single envelope hands a plosive's gain reduction to the sibilants as well. Splitting first and giving each band its own envelope confines the ducking to the band that caused it. LR4 crossovers with the lower bands carried through the upper stages' allpass, so the bands sum back **magnitude-flat to 0.06 dB**. Reached through kernel `options` (`limiterCrossovers`, `limiterCeilingFactor`, `limiterSafety`) rather than params — a limiter topology that changes the stage's latency has no business one message away from the timeline. **Every shipping path is bit-identical**, verified on three narrators × three patches.
  - **⚠ THE NAIVE VERSION LOSES BADLY, AND IT LOSES FOR A STRUCTURAL REASON.** Each band held to T, matched on output peak, Limiter 50: the curve's residual goes **−42.5 → −38.5 dBc** (greenberg), **−29.7 → −24.2** (messy), **−21.9 → −13.6** (art) — 4 to 8 dB WORSE, because the split does not control the peak and the curve has to. On real speech the peaks are broadband, so every band is independently over T at the same instant and the sum lands near N·T: measured overshoot **6.0 dB at two bands, 7.4 at three**. Adding the broadband `safety` pass fixes the overshoot and gives back the tonal benefit at the same time — the safety then does the work and the result tracks broadband to within 0.3 dB on every band. Strictly dominated.
  - **IT WINS ONLY WITH THE CEILING TIGHTENED SO THE LIMITER ACTUALLY CONTROLS THE PEAK, and the win is level and tone, not distortion.** Matched on output peak AND on curve-idle (so the residual, at −70 to −88 dBc, is below the oversampler's own −70.7 dBc floor and no longer discriminates), 3-band 300/3k at ceiling factor 0.25 against broadband at the factor it needs: **art** rms **−20.03 vs −20.90** (0.87 dB louder for the same peak) with 0–300 Hz **−0.41 vs −1.75**, 0.3–3k **−1.38 vs −2.11**, 3–16k **−0.15 vs −0.85** — better on every band. **messy** rms −22.98 vs −23.52, LF −0.07 vs −0.62, mid −0.51 vs −1.07, HF −0.74 vs −0.57. **greenberg** is the exception and roughly a wash: rms −22.03 vs −21.85, mid **−1.06 vs −0.59** — worse in the band carrying most of the voice.
  - **⚠ TWO BANDS IS WORSE THAN BROADBAND; THREE IS THE ONE THAT WORKS.** A single 700 Hz split at curve-idle costs messy **−2.15 / −2.11 / −1.75 dB** across the three bands against broadband's −0.62 / −1.07 / −0.57, and 1.3 dB of level. Splitting the voice in half puts most of its energy in one band, which then limits nearly as hard as the broadband envelope did while the other band pays for the crossover as well.
  - **⚠ THE OBVIOUS CONTROL IS THE WRONG ONE, and it briefly said the opposite.** Comparing the split at ceiling factor c against a broadband limiter at the SAME c is not a matched comparison — the split's guaranteed sum bound is N times its per-band ceiling, so the same c is a far tighter ceiling for the broadband path. Read that way the broadband path "won" by 11–43 dB of residual, which is only the observation that a lower ceiling leaves the curve idle. The two topologies have to be matched on what they DELIVER (output peak, and the division of labour with the curve), never on an internal constant they interpret differently.
  - **AT CEILING = T THE SPLIT IS NOT A FREE TONAL WIN — it buys 0.5–0.9 dB of band preservation for 40–60 dB of shaping residual.** Limiter 100, ceiling factor 1, matched output peak, 6.0 / 3.9 / 1.1 dB of peak reduction on the three files. Broadband leaves the curve idle (curve peak GR **0.02 / 0.98 / 0.01 dB**, residual **−82.5 / −70.7 / −86.8 dBc**); the split overshoots and the curve has to catch it (**3.44 / 2.78 / 3.12 dB**, residual **−38.9 / −32.0 / −23.1**). In exchange the split holds 0–300 Hz and 3–16 kHz better on all three (greenberg −0.07/−0.30 against −0.18/−0.46) and is 0.5–0.8 dB louder on two. So the gentle operating point flattered it: there the residual sat under the oversampler's floor either way and the comparison was tone-only.
  - **⚠ LISTENING CLOSED THE BAND SPLIT: no improvement on any file, and MORE distortion on the largest peaks of the hard-mastered one.** Auditioned at the fixed-threshold operating point (Limiter 100, ceiling = T, matched output peak), which is the comparison the listener called the honest one. The ear matched the measurement exactly — on `art` the split leaves the curve **1.73 dB** of work at **−36.4 dBc** where broadband leaves it idle at **−90.1**, so the distortion heard on the biggest peaks is precisely what the residual says is there. **The module stays built, tested and unwired.** Its tonal advantage is real and measurable (0.05–0.9 dB of band preservation) and is not worth audible shaping distortion, a weakened peak guarantee, three envelopes, six biquads and a per-topology constant.
  - **⚠ THE ADAPTIVE THRESHOLD REMOVES 4–10x MORE PROGRAM ENERGY THAN A FIXED ONE FOR THE SAME PEAK CONTROL, and that — not the limiter — is most of what a band comparison at Limiter 100 was measuring.** Reported from listening as the adaptive threshold misbehaving, and the measurement agrees. Identical limiter, topology, output peak and peak reduction; only `thresholdMode` differs. Broadband, 0–300 / 0.3–3k / 3–16 kHz: **art −2.02 / −2.43 / −0.96 adaptive against −0.21 / −0.33 / −0.13 fixed**; messy −1.61 / −2.44 / −1.08 against −0.27 / −0.52 / −0.26; greenberg −0.18 / −1.17 / −0.46 against −0.10 / −0.80 / −0.23. On `art` that is 2.4 dB of midrange spent to buy the same 1.13 dB of peak reduction a fixed threshold buys for 0.33.
  - **THE TRAJECTORY EXPLAINS IT, AND IT IS STRUCTURAL RATHER THAN A TUNING BUG: THE THRESHOLD RISES EXACTLY WHERE THE PEAKS ARE.** Read from the kernel's own per-block `scopeThreshold` and `speechLevelDb` at the matched-peak settings. Threshold p05 / p50 / p95 and tracker range: greenberg **−10.15 / −8.76 / −7.12, 3.04 dB**; messy **−14.57 / −12.37 / −8.40, 6.17**; art **−12.23 / −8.94 / −3.08, 9.15**. On `art` the threshold sits at −3.08 during loud passages — ABOVE the −4.72 a fixed threshold needed — so it lets the loud material through, and catching the file's tallest peak then forces Headroom down until the threshold reaches −12.23 in the quiet stretches. **That is where the extra program energy goes**: the tracker lifts the threshold at the one moment peak control is wanted, and the whole file pays the compensation. `art` is worst because its speech level moves 7.18 dB, giving the tracker the most to chase — which resolves the "wrong way round" puzzle above. Correct behaviour for a level-following compressor; backwards for a peak-control stage.
  - **⚠ EVERY BAND-ENERGY FIGURE IN THIS SPIKE BEFORE THE FIXED-THRESHOLD RUN HAS THE TRACKER INSIDE IT.** Both sides of each comparison shared a threshold, so the rankings should survive, but the magnitudes were measured on top of a ~2 dB effect belonging to something else and should not be quoted as the limiter's.
  - **AT THE SHIPPED DEFAULT (Limiter 0, Headroom 7) THE TONAL EFFECT IS ABSENT — 0.09 dB at worst.** Band changes adaptive against fixed at matched output peak: greenberg −0.01 / −0.09 / −0.04 vs 0.00 / −0.07 / −0.02, messy −0.02 / −0.04 / −0.04 vs 0.00 / 0.00 / −0.02, art −0.01 / −0.02 / −0.03 vs 0.00 / 0.00 / 0.00. **So this is a hybrid-path problem, not a defect in the shipped patch** — the tracker only costs real program energy once a limiter is reading the same moving T.
  - **⚠ WHAT DOES SURVIVE AT THE DEFAULT IS SHAPING DISTORTION, AND ON ONE FILE IT IS ENORMOUS.** Same output peak, adaptive vs fixed: residual **−47.5 vs −50.9**, **−40.0 vs −48.8**, and on art **−31.9 vs −71.6 dBc** — where the curve does 2.62 dB of work against a fixed threshold's 0.10 for the identical result.
  - **THE OBVIOUS DEFENCE IS MEASURED AND FAILS: adaptive is NOT buying local peak control in quiet passages.** Mean local peak reduction per 100 ms block, binned by how far the block sits below the file peak — both modes are inert (~0.001 dB) below 6 dB down, on all three files. Every bit of adaptive's extra work lands in the **0–6 dB** bin: 0.668 vs 0.410 (greenberg), 0.183 vs 0.042 (messy), 0.186 vs 0.004 (art). So it does reduce the loud POPULATION more, not just the single max — but the trade is file-dependent and on art it is 0.18 dB of extra loud-block reduction for 39.6 dB of residual.
  - **⚠ RETRACTED: "art is the hard-mastered file with the least level variation, which is the wrong way round for that explanation."** It has the HIGHEST short-term level spread of the three (50 ms RMS sd **9.31** against 8.08 and 8.28), so the tracker's 7–8 dB of movement on it is a correct reading of a genuinely varying file. The structural finding stands on its own; the anomaly argument built on top of it does not.
  - **THE STATIC-THRESHOLD PERCENTILE IS DERIVED: p93 of the tracker's own readings, and the whole p85–p95 band is within 0.3 dB.** Criterion: the motionless threshold should DELIVER what adaptive delivers minus the movement — matched on achieved peak reduction at the same Headroom, which also preserves Headroom's existing calibration. Mean / worst absolute error across four real files x Headroom 4/6/8: p85 **0.290 / 1.344**, p90 **0.261 / 1.175**, **p93 0.175 / 0.459**, p95 0.223 / 0.570, p99 0.384 / 0.794, p100 **0.566 / 1.565**. A genuine interior optimum — the tracker's maximum is 3x worse than p93 — and p93 is the per-file best on 3 of 4 files and survives 3 of 4 leave-one-out folds (dropping `messy` moves it to p90). **The exact value is not load-bearing; what is derived is "high, not median".**
  - **⚠ THREE INFORMATIVE FILES, NOT FOUR.** `art` reads 0.000 dB error at EVERY percentile — it is hard-mastered with no crest and gets no peak reduction at Headroom 4/6/8 at all, so it cannot discriminate. Confirm on more narrators before treating the exact percentile as settled.
  - **THE PAYOFF IS MEASURED: same peak control, far less shaping distortion.** At matched Headroom on `art`, static p90 reaches the identical output peak (−1.372 dBFS) with a residual of **−90.3 dBc against adaptive's −31.9** — 58 dB less, because a motionless threshold never dips into quiet passages and asks the curve to work there.
  - **⚠ THE LEVEL-DRIFT WORRY IS WEAKER THAN SCOPED.** The concern was that a motionless threshold mis-serves a long file whose speaker drifts. Measured tracker range over the whole file: **196 s → 3.99 dB**, 46 s → 5.28, 36 s → 2.81, 24 s → 7.18. Length does not predict drift in this sample, and the longest file is not the worst case. One long file is not proof, but it is evidence against the concern rather than for it.
  - **THE SOFT CLIPPER HAS AUTO MAKEUP NOW, ON BY DEFAULT, AND IT IS THE FIRST CONTROL HERE THAT DELIBERATELY MOVES THE SHIPPED PATCH.** Every other addition to this stage was bit-identical to the build before it; this one cannot be, because the whole point is that the stage is louder than it was. The ceiling holds the peaks down, the makeup hands the removed peak back as broadband gain, and the output peak lands back on the source's with everything underneath raised — which is the entire loudness argument for clipping, and before this the user had to find it by hand on a **±6 dB** trim knob that **could not reach it**. Travel is now **−12…+24**.
    - **WHAT MAKES IT NEARLY FREE, MEASURED: the stage removes 9.1–10.4 dB of PEAK and 0.23 dB of RMS.** Narration-like material at the four ceiling presets — it is clipping rare transients, which carry almost no energy, so handing the peak back is very nearly pure loudness. Verified end to end in the real panel on a real file: MEDIUM lands **+9.9 dB**, SQUASH **+11.0**, and CLIP (limiter 0) **+4.0**, because the curve alone is far gentler near the threshold than the lookahead limiter is.
    - **PEAK-REFERENCED, LIKE THE COMPRESSORS' — but ONE PASS, NOT ITERATED, and that difference is structural.** `computeAutoMakeupDb` and `computeFET1176AutoMakeupDb` iterate because their makeup sits BEFORE a nonlinearity, so raising it moves the operating point it was measured at. `outputTrimDb` is the kernel's FINAL multiply, after the curve, the limiter and the residual tap, so scaling the output by a constant scales its peak by exactly that constant: a single measurement is the answer rather than an approximation that converges. Pinned by a round-trip test that fails if a nonlinearity ever lands after the trim.
    - **⚠ THE CEILING STOPS DESCRIBING THE OUTPUT PEAK while AUTO is lit, and the panel says so.** It becomes a threshold — where peaks stop *inside* the stage — rather than an output spec. With AUTO off the old reading is exact again, since the makeup is the only thing that moved. Referencing the AVERAGE instead was never an option: the stage barely moves the average at all, so an RMS match would be close to a no-op.
    - **⚠ THE MEASUREMENT SKIPS THE STAGE'S OWN LATENCY, PER PATCH** — 50 samples at CLIP against 226 at LIMIT — the same trap the apply path fell into once. In ADAPTIVE mode it also skips the speech tracker's 500 ms warm-up, where the threshold sits high and the stage does nothing: a file whose loudest moment landed there would measure a peak the stage never touched. The panel is fixed-only, where no warm-up exists, but the kernel still defaults to adaptive.
    - **⚠ NO AUTO BADGE ON THE KNOB, unlike OptoSmooth and FET Punch — and both reasons were visible only by rendering it.** This knob is 92 px with a 15 px numeral where theirs are 78 px, so a pill pinned to its top-right is **clipped by the column and sits on the arc**; and it would be the second AUTO in a 92 px column, 40 px above the button. **Fourth time a faceplate fault has been invisible in the template.**
    - **⚠ THE CEILING PRESETS WERE DERIVED AND LISTENED TO AGAINST THE UNMADE-UP OUTPUT.** Their percentiles are statements about the input's peak distribution and so are unaffected, but how each one SOUNDS now includes the makeup, and they have not been re-listened to at this default.
    - **⚠ NOT ADDED TO THE INFLATOR, and the reason is measured rather than a scoping decision.** Its makeup would be NEGATIVE at every setting — the curve raises peak by design (`f(1) = 1` pins full scale, but material below it rises), so peak-matching turns the plugin down and eats 22–28% of the density it just created: RMS gain **+3.33 → +2.62 dB** at Effect 1. There is no peak reduction to hand back. What would be useful there is a loudness-matched A/B trim, which is a different control with a different purpose and is not built.
  - **THE PANEL IS ONE FIXED CEILING IN dBFS NOW, WITH PRESETS THAT PLACE IT** (`src/audio/ceilingPresets.js`). The THRESHOLD mode switch is gone: measured, a threshold that follows the speech level rises exactly where the peaks are, so the panel stopped offering it. What replaces it is a ceiling the user can read and turn, plus four buttons — **SOFT p97 / MEDIUM p93 / HARD p85 / SQUASH p78** — that measure the region and write the number. The label is a statement about the result ("clip the top 3% of peaks"), and after a click the ceiling is an ordinary value the knob can nudge; touching it clears the preset lamp, because a ceiling that has been moved is no longer MEDIUM.
  - **⚠ THE PERCENTILE IS OF THE SIGNAL'S OWN BLOCK PEAKS, NOT OF THE TRACKER'S READINGS, and that choice decides whether the presets do anything at all.** Engaged share across four real files — tracker percentile: **0.0–2.8 / 0.0–3.6 / 0.0–6.4 / 0.0–9.2%**; block-peak percentile: **0.2–4.0 / 0.5–9.2 / 1.3–18.3 / 2.3–26.2%**. The tracker's readings span only 3–9 dB over a whole file, so percentiles of them sit almost on top of each other, and **on the hard-mastered file all four landed ABOVE the file's own peak (+3.4 to −0.5 dBFS) and every preset did exactly nothing.** Block peaks are the distribution the threshold actually cuts into. Verified end to end with the shipped measurement: greenberg ceiling **−6.3 / −8.2 / −10.1 / −11.2** for peak reduction **1.68 / 3.08 / 4.59 / 5.15 dB**, art **−2.0 / −3.1 / −4.9 / −6.4** for **0.00 / 0.00 / 0.05 / 0.46** — the ladder moves on every file now, including the one a tracker-referenced ladder could not touch.
  - **THE FACEPLATE IS ONE CEILING BAND UNDER THE DISPLAY NOW, and the fault it fixes was grouping by WIDGET TYPE rather than by function.** The ceiling had three controls — the presets, the draggable scope line and a knob — separated by the largest element on the panel, with nothing to say they were the same number; and Output Trim sat next to Ceiling only because both were knobs. That knob row was the one place the panel broke its own rule (DELTA sits with ON/BYPASS because both change monitoring; the lamp sits with the scope because it reports on it). The band now reads in order — **CEILING · [SOFT][MED][HARD][SQUASH] · the dBFS knob · the lamp** — directly beneath the display whose line it moves, with the presets sized as the primary control they are. The strip above the scope is gone, so the display starts at the top of the faceplate.
  - **The knob IS the readout.** A separate dBFS number beside a knob that already shows its value is one number printed twice; the band's own CEILING label means the knob needs no label of its own. The steady-state caption went too — the scope already prints "DRAG THE LINE — SETS THE CEILING" — leaving words only for the two states that are not self-evident: why the buttons are disabled, and that a measurement is in flight.
  - **⚠ THREE LAYOUT FAULTS WERE ONLY VISIBLE BY RENDERING IT, and reading the markup would not have caught any of them.** Putting Output Trim UNDER the OUT meter made that column the tallest in the row and left **about 100 px of dead space beneath the scope**; the steady-state caption wrapped to **four lines** in a narrow flex child; and the lamp was **clipped off the right edge** because the group beside it grew past the 656 px of content width. Fixed by moving the trim BESIDE the meter (bottom-aligned — centred, it read as a dial floating next to the display rather than as the output column's control), dropping the caption, and pinning the lamp with `shrink-0`. **Screenshot the panel; do not review a faceplate from its template.**
  - **⚠ THE CEILING AND HF EMPHASIS CANNOT COEXIST, AND THE CEILING WON — `emphasisDb` is pinned at 0.** Reported from use on a tutorial recording: "almost no lowering of the loudest peaks even on HARD or SQUASH", and "dragging the threshold into the body of the waveform doesn't match the reduction that actually occurs". **Both were one bug.** The curve compares the PRE-EMPHASISED signal against the threshold, so where a sample crosses depends on ITS OWN HF content, and the lift compensation raises T by the average lift at loud moments — right for holding depth, wrong for a stated ceiling. On that file the 20 loudest 10 ms blocks carry **−22.6 dB of HF-to-LF energy against −6.3 dB at median loudness**: the peaks are nearly pure low frequency, so they took no lift while T rose 2.67 dB and escaped entirely.
  - **OUTPUT PEAK MINUS THE CEILING SET, four real files × two presets: 1.43 / 1.47 / 1.77 / 2.58 / 3.13 / 3.13 / 4.03 / 5.04 dB of escape at emphasis 7, and 0.000 on every one of them at emphasis 0.** On the reported file the ladder goes from 0.000 dB of peak reduction at every preset to **1.68 / 2.58 / 3.50 / 4.03**. Pinned by a test that requires both the promise to hold at 0 and to visibly break at 7.
  - **⚠ THE AIMING IS GENUINELY GIVEN UP, and that is the trade rather than a free win.** Non-zero emphasis decides WHICH transients the curve works on — a real feature, never measured. What it cannot coexist with is a single dBFS number that says where peaks stop. It stays a live kernel parameter reachable from the admin tuning panel. It also happens to be the cleanest setting: peak-matched, 0 beats every other value by 2.2–3.4 dB of residual.
  - **⚠ "PEAKS STOP HERE" DEPENDS ON THE LIMITER BEING UP.** At Limiter 100 (the shipped default) the output peak lands on the ceiling exactly; at Limiter 0 the curve alone is far too gentle near the threshold and peaks escape by **1.7–4.9 dB** even at emphasis 0. The caption is true for the shipped patch and not for every setting of it.
  - **⚠ SIXTEENTH TIME SYNTHETIC MATERIAL WAS TOO CLEAN, and the missing ingredient was HF CONTENT BETWEEN THE PEAKS rather than anything about the peaks.** The narration probe has plosives but no fricatives, so its lift is **0.05 dB** and emphasis 7 looks harmless (0.10 dB of escape) — the contract test passed under the mutation it existed to catch. Adding sibilance takes the lift to 4.49 and the escape to **6.00 dB**, reproducing the real file.
  - **⚠ ENGAGED DOES NOT EQUAL 100−p and must not be sold as if it did.** The curve reads a pre-emphasised signal against a threshold the HF lift raises by up to `emphasisDb`, so the effective ceiling sits above the number set. The ladder is monotonic and material-relative; it is not a percentage guarantee.
  - **STATIC MODE WAS BUILT AND THEN REMOVED, and the removal is the point.** `thresholdMode: 'static'` set T from a measured speech level plus Headroom — motionless and level-invariant, which was right — but a ceiling the user can read and turn in dBFS is the same motionless threshold expressed more directly. Two parameterisations of one idea is the duplication this codebase keeps learning not to ship (see EQ/VoiceRx). Its measurement plumbing was repurposed rather than deleted: worker → `processing` → composable is the same path, now carrying a ceiling instead of a speech level. **`SPEECH_LEVEL_PERCENTILE = 0.90` and its four-file derivation are void** — that fit was against a different statistic and does not transfer.
  - **⚠ THE PANEL DEFAULT NOW DIFFERS FROM THE KERNEL DEFAULT, deliberately.** The kernel still defaults to `adaptive`, so anything rendering without the panel is untouched and the old measurements stay reproducible; the composable's `thresholdMode` ref is `'fixed'`. Opening the preview runs MEDIUM once to place the ceiling — a dBFS number means nothing until it is placed against the material, and the kernel's −10 default is arbitrary for any given recording — **unless the user has already turned the ceiling this session**, which is tracked so the panel cannot discard a deliberate choice.
  - **A null measurement leaves the ceiling alone.** A region with no measurable content has no sensible ceiling, and moving the knob to some fallback would be worse than not moving it. Mutations caught: dropping the voiced floor (silence drags every percentile toward the noise floor), ignoring the percentile in the worker (the whole ladder collapses to one button), and failing to clear the preset lamp on a hand turn.
  - **RESOLVED: the panel does not offer adaptive, and level-invariance is bought a different way.** The worry was that a fixed dBFS threshold makes the user think in absolute terms, which adaptive existed to avoid. The presets supply it instead — the ceiling is measured from this recording's own peaks, so SOFT means the same thing on a file at −30 dBFS and one at −6 (verified: the measurement tracks input level to within 0.01 dB). Adaptive stays in the kernel as the default and for the measurements that compare against it; nothing in the app sets it any more.
  - **Part of it is by design and the size is not obviously accounted for.** A threshold that follows the speech level keeps working through quieter passages, where a fixed one is idle — so some gap is expected. But `art` shows the LARGEST gap of the three while being the hard-mastered file with the least level variation for the tracker to follow, which is the wrong way round for that explanation. **Open: dump the threshold trajectory against the speech level on all three and find out what the tracker is actually doing.** Until then, band comparisons of limiter topologies should be run in FIXED mode, or the tracker's behaviour is inside the measurement.
  - **With a fixed threshold the split's peak-control ceiling disappears and its cost shrinks.** It reaches art's −2.5 dBFS target easily at T = −6.79 (adaptive could not get below −2.69 at any setting). Curve peak GR **3.11 / 2.29 / 1.73 dB** against broadband's 0.03 / 0.54 / 0.00, residual **−43.5 / −35.5 / −36.4** against −82.9 / −71.3 / −90.1 — still trading real shaping distortion for 0.05–0.5 dB of band preservation, but less of both. Output levels match within 0.19 dB on every pair, so a fixed-threshold A/B needs no trim.
  - **⚠ AT CEILING = T THE SPLIT CANNOT REACH THE SAME PEAK CONTROL AT ALL ON HARD-MASTERED MATERIAL, at any Headroom.** On `art` its deepest output peak is **−2.69 dBFS at Headroom 0** against broadband's **−4.36** at the same setting — 1.7 dB short, and flat from Headroom 2 up. The split's sum overshoots, the curve is capped at `MAX_REDUCTION_DB` = 6, and together they run out of authority. Found because the peak-match search bottomed out and the render landed **1.31 dB hot**; a run that silently fails to hit its target is the failure mode a peak column catches and an A/B does not. Structural, not a tuning issue: the naive split is strictly weaker as a peak controller on exactly the material that most needs one.
  - **⚠ THE ALLPASS CORRECTION IS ALMOST INERT AT THESE CROSSOVERS, so a test written at them guards nothing.** The reconstruction error without it is `(1 − AP(f2))·LP(f1)`, and AP(f2) ≈ 1 wherever LP(f1) still has content — so the two have to overlap. Measured: dropping it costs **0.09 dB at 300/3000 Hz** (3.3 octaves apart) and **2.8 dB at 400/800**. The mutation test uses the close pair.
  - **⚠ AN IMPULSE CANNOT PROBE THE OVERSHOOT — measured, 0.00 dB at two bands.** LR4 smears an impulse over tens of samples and the bands' peaks arrive at different instants, so they never add. It takes sustained broadband content (a noise burst) to put two bands over the ceiling at once. **Fourteenth time a synthetic probe has been too clean to answer the question asked of it.**
  - **⚠ A DIRECT RESIDUAL COMPARISON AGAINST THE CURVE CANNOT ADJUDICATE, and the numbers below are recorded only so nobody re-runs them expecting an answer.** Matched on output peak, residual against dry: greenberg −35.69 (curve) vs −31.91 (limiter) at −3 dBFS and −21.78 vs −20.74 at −6; messy −26.00 vs **−32.95**; art −26.66 vs −26.79 and −14.92 vs −14.26. Mixed, and meaningless as stated: for the limiter almost all of that "residual" IS the intended gain reduction, not distortion, while for the curve almost all of it is added harmonics. **The two errors are different in kind and the metric cannot tell them apart.** A fair comparison has to discount slow gain changes — fit and remove a slowly-varying gain before measuring — or be done by ear. ⚠ The messy −3 dBFS row is degenerate anyway: that file peaks at −4.15, so neither path had anything to do.
- **THE FACEPLATE IS THE CEILING, DRIVE AND OUTPUT TRIM; LIMITER, KNEE AND HF EMPHASIS MOVED TO A HIDDEN ADMIN PANEL** (`?softClipperTuning=1`, or the localStorage key; `?driveTuning=1` still works). All three are shipped kernel behaviour with the knob hidden, not scaffolding — the kernel's defaults are what a user gets either way, which is the difference from the Drive ratios sharing the same flag. The case for hiding each is on record: **Limiter changes the stage's latency while engaged** (50 samples → 242), which is a research control's business and not a user's; **the knee is worth at most 0.7 dB** of residual peak-matched against **HF Emphasis's 3.4**, the smaller lever by a factor of five; and **HF Emphasis has no interior optimum** to find by turning — peak-matched, 0 is cleanest and the knob's actual job, aiming, has never been measured. The panel now carries the two decisions a user can make about this stage plus the A/B trim.
  - **THE DEFAULTS MOVED WITH THEM: knee `tanh4` (LATE) and `limiter: 100`.** ⚠ **The limiter default is not cosmetic** — the shipped stage now delays by 242 samples rather than 50, and its gain envelope reaches below the threshold, which is the measured 24–36% of sub-threshold samples ducked by 2.2–5.4 dB. "Unity below T" is a property of the CURVE, and at the shipped default the curve is no longer the only thing acting. What it buys is what the hybrid path was built for: 2–9 dB less shaping residual for the same peak control, growing with how hard the material is.
  - **⚠ THE KNEE ANCHOR WAS TIED TO THE DEFAULT SHAPE, AND MOVING THE DEFAULT SILENTLY RE-DERIVED ALL THREE CURVES.** `SHAPE_KNEE_DB` read its anchor off `SOFT_CLIPPER_KERNEL_DEFAULTS.shape`, so switching the default to tanh^4 took the knees from **8.490 / 7 / 6.221 to 9.982 / 7.997 / 7** — the whole family shallower, **2.57 dB at the anchor against 3.25** — from an edit that reads as a UI preference. `KNEE_DB = 7` is a measurement of tanh^3 and of nothing else. `SHAPE_KNEE_ANCHOR_SHAPE = 'tanh3'` now names the calibrated shape separately from the default, and the test pins both sides: the calibrated shape sits exactly on `KNEE_DB`, and the default is free to be something else without moving it.
  - **⚠ `emphasisDb` IS PINNED AND REACHABLE, WHICH IS THREE STATES RATHER THAN TWO.** Shipped: forward nothing, the kernel's pin governs. Tuned: forward the number. And the trap between them — forwarding the key with no value, which does **not** fall back to the pin, because the kernel merges partials over its own defaults; it overwrites the pin with undefined and NaNs through the recompute guard. So `SOFT_CLIPPER_DEFAULTS.emphasisDb` is **null** (present, so `setParam`'s `name in params` guard accepts it; valueless, so nothing is forwarded) and `toKernelParams` spreads the key only when it holds a finite number. A real **0** still reaches the kernel, which is the failure the ratio knobs already had once.
  - **⚠ EVERY CURVE-ONLY TEST NOW PINS `limiter: 0`, and 18 of them failed before they did.** Unity below the threshold, the DELTA reconstruction at `SOFT_CLIPPER_LATENCY_SAMPLES`, the knee anchoring, the residual readout, the emphasis compensation — all of them measure the curve, and with the hybrid path shipped by default they were measuring the limiter and reporting it as the curve. Same convention this suite already followed for `shape` and `emphasisDb`: **a probe that cares about a default states it rather than inheriting it**, so moving a default breaks the tests that are ABOUT the default and leaves the rest alone.
  - **The ceiling presets say why they are dead, and one of the three reasons was a silent drop.** Reported from use: the buttons do nothing with no selection made and nothing says so. Two bugs behind it. `applyCeilingPreset` bails on a missing selection but the button was never marked disabled for it, so **the click was accepted and discarded** — the worst of the three states. And the only disabled styling that existed covered the bypassed case, so a busy or unclickable button looked exactly like a clickable one. The row now greys out and prints which of the three reasons applies; a preset MEASURES THE SELECTED REGION, so the selection is not incidental to it, it is the input. **The first selection also runs the opening measurement** — previously the panel's open-time preset was skipped when there was no region yet and the ceiling sat at the kernel's arbitrary −10 dBFS until the user clicked a button they had no reason to think was waiting for them. Never over a hand-set ceiling.
- **THE PEAK PATH IS A TWO-POSITION SWITCH ON THE FACEPLATE — PEAK CONTROL: CLIP (limiter 0, "low latency") and LIMIT (limiter 100, "low distortion") — with the continuous knob kept on the admin panel.** ⚠ **The labels name the MECHANISM, not a degree**, because at LIMIT the curve's peak reduction is 0.00 dB and the lookahead limiter is doing all of it — two different processes, not two strengths of one. An earlier pair, PRECISE/CLEAN, described the result and read as one process turned up or down, which is the thing that is not true here. Two positions rather than three, and the case has two halves.
  - **The latency is BINARY: about 1.1 ms at limiter 0 and about 5.1 ms at every setting above it** (50 vs 226 samples at 44.1 kHz; 50 vs 242 at 48 — the lookahead is a fixed 2 ms, so the sample COUNT scales with the rate and the time does not. ⚠ A bare sample count here was misread as milliseconds once; quote the time). There is no intermediate cost to buy an intermediate benefit with.
  - **And the benefit is wildly non-linear.** Matched on OUTPUT PEAK on the shipping configuration, curve residual across limiter 0 / 25 / 50 / 75 / 100 — at 2.5 dB of peak reduction **−33.32 / −33.98 / −34.38 / −50.90 / −76.51 dBc**, at 5 dB **−19.83 / −21.49 / −25.86 / −44.54 / −76.23**. Limiter 50 pays the entire latency for 1.1 dB at the gentle setting and 6 dB at the deep one, where 75 buys 17–25 dB and 100 buys 43–56 for the same latency. **Once the latency is paid, stopping halfway is the worst of both.** ⚠ It can also be actively worse: on one narrator limiter 25 leaves the curve doing MORE than limiter 0 (3.95 dB against 3.90, residual −33.01 against −33.35) — the recorded non-monotonicity, reproduced.
  - **⚠ AT LIMIT THE CURVE IS COMPLETELY IDLE — peak GR 0.00 dB, residual ~−76 dBc, which is the oversampler's own floor.** So in that mode the stage is not clipping at all: it is a lookahead limiter whose no-overshoot guarantee is structural, with the clipper behind it as a safety net. Worth saying plainly rather than selling it as a gentler clipper, and the panel caption names which thing is doing the work rather than implying a degree of the same thing.
  - **⚠ EVERY EARLIER LIMITER FIGURE ABOVE PREDATES THIS BUILD** — measured in adaptive mode, with non-zero emphasis, tanh³ and Soften present. The sub-threshold ducking that once justified a middle setting is **1.8% at 2.5 dB and 11.3% at 5 dB, against 24–36% on record**, because a fixed ceiling placed near the peaks leaves little underneath it to duck. Output RMS now moves **0.02 dB** across the whole knob against 0.07–0.52 recorded, so an A/B between modes needs no re-trim.
  - **The switch shows NO position when the admin knob is between the two**, rather than lighting the nearest — the same rule the ceiling presets' lamp follows. The latency in the caption is read from `softClipperLatencySamples` rather than restated, because a caption disagreeing with the audio path is exactly how the apply path came to trim 50 samples off a 226-sample render.
  - **⚠ THROWING THE SWITCH SHIFTS THE PREVIEW BY ~4 ms.** The apply path reads latency per render so the timeline is right either way; the preview jumps, which is inherent to putting a lookahead in circuit, and the caption states the latency for that reason.
- **THE EMPHASIS/LIFT MACHINERY IS GATED ON `emphasisActive` NOW, so the stage stops paying for a feature that is pinned off.** The FILTERS were already bypassed at `emphasisDb 0`; the detector work around them was not — a full `monoEmph` copy per block, a peak follower per sample and a `linToDb` per voiced sample, all feeding a value then clamped to zero. **Bit-identical at every setting** (0 / 3 / 7 / 12, differenced across builds on real narration, worst |diff| = 0), for **~3–5%** of the stage. ⚠ **An earlier claim of 7–8% here came from a single timing run and overstated it**; paired best-of-25 runs give 431→401 ms and 426→413 ms on 17.7 s of audio.
  - **Nothing is foreclosed: the knob still works.** `emphasisDb` remains a live kernel parameter reachable from the admin tuning panel, which is what the pin's own note promised — the aiming question is still unmeasured, and this keeps it one flag away rather than a rebuild away.
  - **The `monoEmph` copy could go because its second reader left.** It fed the asymmetry offset's skew tracker, which needed the emphasised downmix whether or not the emphasis was engaged. That tracker went with asymmetry, so the only remaining reader is the lift follower — which is now gated off in exactly the case the copy was serving. "The filters are bypassed" and "the feature costs nothing" had quietly become two different claims.
  - **⚠ A TEST PREMISE THAT WAS WRONG TWICE, AND THE PRE-GATE BUILD IS WHAT PROVED IT.** The obvious re-enable check — turn Emphasis up after a long stretch at 0, compare against a kernel that ran at 12 throughout — fails, and fails with **identical numbers on the build without the gate**, so it was never about the gate. Two mechanisms keep those kernels apart: a kernel starting at 12 SEEDS its lift from the MAX over its warm-up window, and `liftDb` converges only while the gate is open AND the moment is loud, so its 3 s constant is 3 s of GATED time. Measured: the always-on kernel still reads **11.66 dB after twelve seconds** while the measurement it is converging toward is **6.29**. **Running the failing test against the previous build before touching anything is what separated "my change broke it" from "my expectation was wrong".**
  - **⚠ AND THE WARM-UP SEED THEREFORE DOMINATES FOR MUCH LONGER THAN THE 3 s CONSTANT SUGGESTS — pre-existing, unrelated to the gate, and not addressed.** It is conservative by design (a lift that is too high merely does less), but a seed sitting ~5 dB above the converged measurement for 12 s of real material is worth knowing about before anyone reads `LIFT_TAU_S` as "settles in three seconds".
  - **⚠ ONE COMMENT CORRECTED BY MUTATION TESTING.** The draft said the `fastPeakEmph` parking was load-bearing once the follower stopped running. It is not: deleting it fails no behavioural test, because the follower's 1 ms attack catches up long before a 3 s gated lift can be moved. It is kept as hygiene and pinned white-box, labelled as such. ⚠ That pin also had to be written against the right instant — the parking happens at block START, so it holds the raw follower's value as of the previous block's end.
- **THE TAPE-CHARACTER FAMILY NOW LIVES IN `src/audio/dsp/tapeCharacter.js`, BUILT AND TESTED AND MOSTLY UNWIRED, AND THE SOFT CLIPPER IS PEAK CONTROL AND NOTHING ELSE.** Asymmetry, its skew tracker, its DC blocker, Soften and HF Loss are one family — the medium's colour — and they were scattered across a stage whose identity is transparency, a plugin that could not host two of them, and git history. The module is where the Tape Saturation / combined Saturation-Distortion plugin will pick them up. Same arrangement as `bandSplitLimiter.js`: built, measured, tested, unwired. **Tests are what stop dormant code rotting, not callers** — `test/dsp/tapeCharacter.test.js`, 18 of them, each carrying the mistake it exists for.
  - **⚠ THE DOCUMENTATION IS THE ASSET, NOT THE CODE — about fifty executable lines against roughly 650 of measurement.** Counted from the diff: asymmetry was **101 lines of which 3 were constants**, the skew tracker 97 lines / 4 constants, the DC blocker 41 / 1, plus ~50 runtime lines and 372 lines of tests. The offset itself is **two lines**. About 80% of the implementation was the SIGN decision, not the effect.
  - **What the module preserves that code alone would not:** that only the *sign* may come from the material and never the magnitude (scaling by skew silently zeroes the knob on symmetric input); that a running third moment reads **1.15 at 0.5 s on a probe whose settled value is 0.002**, so the decision must wait a full time constant of gated evidence or it latches backwards for the whole file; that `ASYM_MAX_FRACTION = 1` is a provable ceiling only while the reference is clamped to the curve's threshold (unclamped, measured **121 dB of attenuation**); and that the DC blocker looks droppable at one operating point and is load-bearing at another.
  - **Soften left the clipper too, and the stage's first guarantee loses its qualifier.** It had to read "unity below T **when Soften is 0**" for as long as Soften lived there, because at scale 1 the limit provably cannot bind and therefore does nothing — measured, the fastest instant in a real file is slope/T **0.157 to 0.273 against a bound of 0.785**. To do anything it had to bind below the threshold. It now reads without the qualifier.
  - **HF Loss has one owner instead of two.** Tube Saturation imports `HfLossShelf` rather than carrying a private copy of the same constants — the duplication this codebase keeps recording. ⚠ Two behaviour changes came with the move, both small and both stated: the depth ramp now advances **once per block instead of once per channel per sample** (the inline version converged a 30 ms ramp in 15 on stereo — the rate depended on channel count), and the shelf now runs **after the ±1 clamp rather than before it** (a block pass cannot sit inside the per-sample loop; the clamp only acts on overload and the shelf provably cannot boost, so the ±1 guarantee survives either ordering).
  - **⚠ A PROBE BUG WORTH REMEMBERING: `sin(p) + a·sin(2p)` HAS A THIRD MOMENT OF EXACTLY ZERO, however large `a` is.** The first skew probe used it, the tracker correctly refused to commit, and it read as the tracker being broken. The second harmonic has to be in **quadrature** — `cos(2p)` — to lean a waveform. Three tests failed on this before the probe was fixed rather than the code.
- **THE APPLIED SOFTEN DID NOT MATCH THE PREVIEW, AND THE CAUSE WAS THAT ITS DEPTH DEPENDED ON HISTORY.** Reported from use: preview is always the more softened of the two. Measured on a 10 s region of real narration, applied came out **1.5–2.3 dB less softened** at Soften 100. `speechLevelDb` is a 3 s gated tracker and an offline region render starts it COLD: preview had it settled at **−12.96 dB** while the apply render read **0.00 at one second, −9.88 at three, −11.41 at six**, and never reached the settled value inside the region. Soften's allowance scaled with that reference, so a larger reference meant a larger allowance and the limiter bit less the whole way through.
  - **⚠ NO AMOUNT OF PRE-ROLL FIXES IT, measured.** Feeding the render real audio from before the region closes the gap **1.59 → 0.59 dB at 4 s and 0.19 at 8 s** and never reaches zero, at the cost of nearly doubling the render — and it is unavailable near the start of a file. (The 10 s row reads exactly 0.00 and is degenerate: at that length it is the same render as the preview.)
  - **THE REAL PROBLEM IS THAT "WHAT THE PREVIEW PLAYED" IS NOT A FIXED TARGET.** The tracker's state depends on where playback started, so two previews of the same region can differ from each other. A control whose result gets committed to the timeline cannot be history-dependent, which is what makes this a design fix rather than a warm-up patch.
  - **`CHARACTER_REFERENCE` IS NOW `T`, AND PREVIEW AND APPLY AGREE TO 0.01 dB** at every setting on two real files. In fixed mode — the only mode the panel offers — `T` is the ceiling the user set plus a lift that is zero at the shipped emphasis, i.e. a constant known at sample 0, so the stage becomes history-free.
  - **⚠ THIS REVERSES THE RECORDED ARGUMENT ABOVE, and the reversal is legitimate because the threshold changed underneath it.** "Tying character to the peak detector produced controls that only touched peaks and were therefore weak" was measured when the threshold was ADAPTIVE — a quantity that follows the speech level and rises exactly where the peaks are. The panel does not offer adaptive any more. **A fixed ceiling is not a peak detector**, and the objection was to the peak detector. ⚠ In adaptive mode `T` still follows the tracker, so that mode is not history-free and nothing here claims it is.
  - **It also restores the guarantee the control claims.** Bernstein's bound is about a signal bounded by `A`; the allowance is `SOFTEN_REF × scale × charRef`, so "at scale 1 the limit provably cannot bind on material at or below T" is exact only when charRef IS T. Referenced to the speech level it bounded a different quantity.
  - **`SOFTEN_MIN_SCALE` re-derived 0.02 → 0.014, and the two must move together.** The allowance is proportional to the reference, and on the reference clip the ceiling sits about 3 dB above the speech level — so the same knob position became 1.4× more permissive the moment the reference moved, taking Soften 100 from −8.08 dB above 4 kHz to −6.12. 0.014 restores it: **−8.13 preview, −8.12 applied**.
- **⚠ A SECOND BUG IN THE SAME REPORT: THE APPLY PATH TRIMMED 50 SAMPLES OF LATENCY FROM A RENDER DELAYED BY 226 (at 44.1 kHz).** `SOFT_CLIPPER_LATENCY_SAMPLES` is the OVERSAMPLER's latency and is right only when the limiter is bypassed; the limiter now ships at 100. So every applied region came out **shifted 176 samples late and missing that much of its tail** — a seam at both boundaries, from a control nobody touched. `softClipperLatencySamples(params, sampleRate)` computes it per patch and is pinned against a real kernel at five limiter settings.
  - **⚠ A COMMENT ON THE LATENCY GETTER CLAIMED "the offline path reads it per render and is correct either way". It did not — it read the constant.** The getter is also only correct after the first block, because `limiterActive` is set in the per-block derivation rather than in `setParams`, which is why the standalone function mirrors the arithmetic instead of instantiating a kernel: the offline context's length depends on the answer, so it is needed before anything exists to ask.
  - **⚠ `softClipperEffect.latencySamples` still carries the bypass constant.** Nothing in the live chain consumes it today, so it is metadata rather than a live defect — but it is wrong metadata, and the next thing to wire delay compensation through the chain will inherit it.
- **THE COLOUR LEFT THE SOFT CLIPPER: HF LOSS MOVED TO TUBE SATURATION, ASYMMETRY IS DELETED, AND DRIVE COLLAPSED TO SOFTEN.** The stage's identity is transparency and it had three colouring controls behind one knob. They turned out to be three different KINDS of thing, which is why they had three different fates rather than one.
  - **HF Loss moved as a copy, because it had no coupling at all.** A first-order high shelf, `g·x + (1−g)·LP(x)`, constant depth, no dependence on the curve, the threshold or the character reference — a linear filter with a knob on it. ⚠ **Two comments in the kernel still described it as envelope-driven** ("driven by how far the envelope sits ABOVE the threshold... exactly absent on material the stage is not working on") three lines above the code that made it constant. It now lives in `vocalSatProcessor.js`, measured at full knob: **−0.22 / −0.79 / −2.34 / −4.75 / −6.51 dB at 1k / 2k / 4k / 8k / 16k**.
  - **⚠ IT ACTS ON THE FINISHED OUTPUT, NOT THE WET PATH, and that is measured rather than argued.** It models the MEDIUM's bandwidth, so blending a dulled copy under a full-bandwidth dry copy is not what tape does — and at the default Wet/Dry it barely does anything either: **−3.77 dB above 4 kHz on the output against −0.79 dB wet-only**, converging exactly at Wet/Dry 1. The cost is that Wet/Dry 0 no longer bypasses the plugin once the knob is up, which is the one place that plugin's parallel-blend contract is deliberately broken. ⚠ **It also has to sit AFTER the output level match**: before it, `dry_rms/out_rms` reads the removed treble as a level drop and pushes the whole signal back up — the level match silently undoing the tone control. Three tests fail on that mutation.
  - **⚠ SOFTEN DOES NOT SURVIVE THE MOVE — built, measured in three placements at three depths, removed again.** It needs a CLEAN, BROADBAND signal at the oversampled rate, just ahead of ONE nonlinearity, referenced near that nonlinearity's operating level. Tube Saturation's three-band split offers none of them, and the measurements are decisive: limiting the summed wet path (the only broadband oversampled point, which is *after* the three curves) gives a tilt of **+0.66 and +1.38 dB — HF RISING**, on a control that provably cannot boost, because slew-limiting an already-saturated LF-dominated sum makes it triangular and a triangle is harmonics (+3.29 dB at the deepest setting tried). Limiting the high band alone is inert (worst −0.13 dB). Limiting all three bands before their curves is the best available and still only **−0.11 to −0.21 dB**, turning positive (+0.65) as soon as it bites the low band. **Ceiling of about −0.2 dB against −3.31 dB in its old home, and every route to more inverts the sign.** It stays in the soft clipper.
  - **⚠ THE REFERENCE WAS THE OTHER HALF OF THAT FAILURE.** Tube Saturation is not level-invariant — drive multiplies absolute sample values into a fixed tanh/arctan — so there is no tracked operating level to scale an allowance against, and importing the clipper's gated speech tracker would mean carrying a copy of its detector. Against a full-scale reference the shipped `SOFTEN_MIN_SCALE` of 0.02 puts the allowance at **0.0314, which is the p99 of the wet path's own slope distribution** (p50 1.8e-4 to 2.1e-3, p99 3.0e-2 to 5.5e-2) — it bites the top 1% of samples and nothing else.
  - **⚠ AND THE FIRST READING OF ALL THIS WAS POSITIVE FOR A SECOND REASON THAT IS NOT THE EFFECT.** Soften would sit inside the wet path, upstream of both `wet *= dryRms/wetRms` and `out *= dryRms/outRms`, so whatever energy it removes is partly handed back as broadband gain — an absolute >4 kHz reading rises even where the filter is working. **Any future attempt must measure TILT (the band against the broadband) or it is measuring the level match.** A separate harness bug made every candidate `MIN_SCALE` below the shipped one produce identical numbers, because the emulation route hit the kernel's 0–100 clamp; the column looked plausible — small, monotonic — and was one render repeated four times.
  - **Asymmetry is deleted because it was never a separate process.** It was `softClip(x + off, T) − off`: add an offset, run the curve, subtract it. Below the threshold `softClip` is exactly unity, so that expression is `(x + off) − off = x` — **add-then-subtract is the identity function, and the offset had no effect of its own whatsoever.** All of its even harmonics were this curve's own, generated off-centre. So it could not be ported: "moving" it would have meant writing a new offset against Tube Saturation's tanh/arctan, with different harmonics, its own bound argument, and no measurement carrying over. That plugin is an asymmetric-capable saturator already, so the capability is not lost — only this implementation of it. Its skew tracker (third moment, sign only, deadband + evidence delay) and its 2 Hz DC blocker had no other caller and went with it.
  - **Drive collapsed to Soften.** A knob that splits one component between one component is that component with an extra multiply. `DRIVE_ASYM_RATIO` and friends are gone, the `driveRatios` tuning override is gone, and `softClipperTuning.js` is now just the admin-panel flag. ⚠ **Every recorded Drive measurement is void** — the sweeps above (added content −27.4 → −13.2 dBc, HF −0.98 → −3.90 dB) were three components at fixed ratios and describe nothing that still exists. Soften's own solo figures survive.
  - **The panel is Ceiling, Soften and Output Trim**, with Limiter / Knee / HF Emphasis on the hidden admin panel. Soft clipper `soften: 0` and Tube Saturation `hfLoss: 0` are both bit-identical to the builds before them, verified sample-for-sample.
- **⚠ SUPERSEDED — THE DRIVE KNOB NO LONGER EXISTS; see the bullet above. Every figure in this bullet and its children describes the three-component group and is void.** ~~THE SOFT CLIPPER IS TWO KNOBS NOW: Headroom and DRIVE.~~ Asymmetry, HF Loss and Soften are three views of one idea — how hard the material is being pushed into the medium — and nobody sets them independently on purpose. They shipped as four colour knobs defaulting to 0 on a panel whose identity is transparency. `DRIVE_ASYM_RATIO` / `DRIVE_HF_LOSS_RATIO` / `DRIVE_SOFTEN_RATIO` = **1 / 1 / 0.65**, fixed where they can be measured. Drive 0 is bit-identical to the clipper alone. Output Trim stays as an A/B gain match. ⚠ **The KNEE switch has since moved off the faceplate too** — see the admin-panel bullet above; HF Emphasis was already off it.
  - **THE RATIOS ARE UNEQUAL BECAUSE THE THREE SCALE COMPLETELY DIFFERENTLY.** Solo at full, three narrators: **asymmetry** adds −29.1 / −33.5 / −35.4 dBc and changes HF by 0.00 dB; **HF Loss** cuts −2.38 / −3.93 / −2.16 dB above 4 kHz and adds no distortion at all; **Soften** cuts −8.41 / −11.92 / −3.27 dB. Soften at full removes nearly as much as the signal contains, so it tops out at 0.65; asymmetry is mild at full and runs the whole way.
  - **Measured Drive sweep, three narrators — added content and HF change at 25/50/75/100:** greenberg **−27.4 / −22.8 / −18.3 / −13.2 dBc** and **−0.98 / −1.68 / −2.50 / −3.90 dB**; messy −25.6 → −16.0 dBc and −1.84 → −7.77 dB; art −30.7 → −20.6 dBc and −0.90 → −2.22 dB. **Loudness does not move — output RMS travels 0.11–0.21 dB across the whole sweep**, so an A/B needs no re-trim.
  - **⚠ SOFTEN IS THE LEAST PREDICTABLE MEMBER AND THAT IS THE WEAKEST PART OF THE DESIGN.** At one setting it spans nearly 5 dB across the three files (at soften 65: −1.66 / −4.81 / −0.06 dB above 4 kHz) because it depends on how fast each voice's waveform moves relative to its own speech level — a property of the speaker and the room. HF Loss, a fixed linear filter, spans 1.7 dB on the same files. So the same Drive setting colours two narrators by noticeably different amounts and no calibration removes that.
  - **⚠ HF EMPHASIS IS PINNED, and the value is a judgement rather than a measurement. IT IS 7 NOW, AND THIS BULLET'S ARGUMENT WAS MADE FOR 3** — the reasoning below (roughly half strength, about 0.7 dB of the cleanliness cost) describes 3 and does not transfer to 7, which has no measurement behind it at all. The knob is reachable on the hidden admin panel, which is where a number to replace it would come from. Peak-matched, **0 is the cleanest setting by 2.2–3.4 dB** — the only measured evidence there is — but the knob's job is AIMING, deciding which transients the curve works on, and that has never been measured. 3 keeps the aiming at roughly half strength for about 0.7 dB of the cleanliness cost, and keeps the lift compensation live and justified rather than turning ~200 lines into dead code. Recorded as a compromise with no measurement behind the specific number.
  - **⚠ THE RATIO KNOBS DID NOTHING FOR THEIR FIRST REVISION, AND IT WAS FOUND BY EAR.** Reported as "a lot of colouration from Drive even with all three ratios at zero", which is exactly right: `createSoftClipper.setParam` guards with `name in params`, where `params` is a copy of `SOFT_CLIPPER_DEFAULTS`. A key absent from that object is not rejected, it is **silently dropped** — so every ratio update was discarded, the kernel never saw `driveRatios`, `ratios?.x ?? CONSTANT` fell through to the fixed constants, and the panel displayed numbers that described nothing. **A whole listening session was spent tuning a dead control.**
  - **The reason the suite could not see it is structural, and that is fixed too.** `effects/softClipper.js` imports a Vite `?worker&url` specifier that only the bundler resolves, so nothing in it — including the guard's allowlist — was reachable from node. The param contract now lives in **`effects/softClipperParams.js`**, which is importable, and `test/ui/softClipperTuning.test.js` pins that every key the panel can set survives the guard, that `toKernelParams` forwards none of the pinned params (forwarding `hysteresis` or `emphasisDb` would overwrite their pins with undefined), and that a real **0** ratio reaches the kernel rather than being treated as absent by `??`. Removing `driveRatios` from the defaults fails that test.
  - **⚠ THE RATIOS ARE TUNABLE BY EAR BEHIND A FLAG, AND THAT SCAFFOLDING IS MEANT TO COME OUT.** `?driveTuning=1` (or the localStorage key) reveals three ratio knobs and an amber "NOT SHIPPED" badge — the same pattern and the same reason as `voicerxBaseline`: measurement can rank the three components and cannot say which blend sounds like tape, and that decision needs a person, one file and no rebuild. With no flag set the panel is exactly two knobs and the kernel reads its constants, so a half-finished tuning session cannot reach a user. `src/audio/softClipperTuning.js`; ratios clamp to [0, 1.5] because above that a component reaches full travel before Drive is halfway and the rest of the sweep does nothing — the saturating-control failure this collapse existed to remove. Pinned in `test/ui/softClipperTuning.test.js`, including that the panel's seeded ratios still match the kernel's constants: if they drift, opening the tuning panel changes the sound before anyone touches a knob.
  - **⚠ TWO MUTATIONS SURVIVED THE FIRST DRIVE TESTS: cutting drive's path to Asymmetry, and to Soften.** Monotonicity is satisfied by any ONE component being wired, so a silently disconnected control would have passed. Each is now pinned by overriding it back to 0 and requiring the output to change. **⚠ And that check needed a different probe** — `speechLike` does not move fast enough for Soften to engage at all at this ratio (pinning it to 0 moves the output by 4e-8), so the wiring check could not see it. **Twelfth time synthetic material has been too clean to answer the question asked of it.**
- **THE CHARACTER CONTROLS ARE REFERENCED TO THE SPEECH LEVEL, NOT THE THRESHOLD, and their depth no longer follows the envelope.** `CHARACTER_REFERENCE`. Everything here was referenced to `T`, which is peak-referenced and moves with Headroom — tape's colouration is referenced to the medium's operating level, a property of the body of the signal. Tying character to the peak detector produced controls that only touched peaks and were therefore weak. Landed in two steps: an alias of `T` first, verified **bit-identical across three real narrators × five patches**, then a one-line switch.
  - **⚠ CONSTANT DEPTH, NOT `instantaneous − reference`, AND THAT WAS A CORRECTION FROM USE.** The obvious design makes the colour fade through every pause — a room that BREATHES, which a listener hears as pumping long before they hear the colour. Reported as the thing to avoid and it is right. What makes constant depth safe is the tracker's own behaviour: `speechLevelDb` updates only while the gate is open and **holds** through a pause rather than decaying. An earlier scoping note of mine called that hold a hazard; with constant depth it is the mechanism.
  - **⚠ THE REFERENCE IS BOUNDED BY `T`, and leaving it unbounded was a real defect, not a moved goalpost.** In adaptive mode the clamp never binds (T is speech level plus Headroom ≥ 4 dB). In FIXED mode the two decouple completely: a ceiling at −30 dBFS under speech at −3 leaves the asymmetry offset **eight times the threshold**, pinning the curve at its bound for the whole file — measured, **121 dB** of attenuation. A medium whose colour is referenced above the level the signal may reach is incoherent.
  - **IT WORKED FOR HF LOSS. Measured on three narrators, HF above 4 kHz, speech frames and pause frames separately:** at full knob the shelf now lands **−1.4 / −2.6 / −1.4 dB on speech** and **−2.1 / −1.2 / −2.0 dB in pauses**, i.e. speech-vs-pause disagreement of only **0.65–1.33 dB**. Before the change it was gated to peaks and did essentially nothing on ordinary material. The room stays the same room.
  - **SOFTEN BREATHES AND IT STAYS THAT WAY — the alternative was measured and is twice as bad.** Speech-vs-pause disagreement at full knob is **5.52 / 8.82 / 0.65 dB** across the three narrators, against HF Loss's 0.65–1.33. The reasoning that followed was that a slope limit is intrinsically level-dependent and its "consistent" form — allowance tracking the instantaneous amplitude — is a constant *relative* slope, i.e. a fixed cutoff, i.e. a lowpass redundant with HF Loss. **⚠ THAT REASONING WAS WRONG, AND ONLY BUILDING IT SHOWED WHY.** It is true of the transfer function and false of the behaviour: in a pause the envelope collapses, the allowed slope collapses with it, and the limiter chews the room tone in proportion. Measured on the worst file, removal during speech / during pause: **speech-referenced −8.76 / −4.28 dBc, gap 4.47 dB**; **envelope-referenced −12.87 / −2.32 dBc, gap 10.55 dB**. Referencing to the HELD speech level is the version that treats speech and pause most alike, and it is what shipped. Confirmed by ear on the worst file and left as-is.
  - **`HF_LOSS_MAX_DB` RE-DERIVED 6 → 12, AND THE SHELF SATURATES rather than deepening indefinitely.** The structure is `g·x + (1−g)·LP(x)` with `g = dbToLin(−depth)`, so as depth grows the output tends to the one-pole itself and no further — the constant scales the plateau, it cannot steepen the slope. Measured shelf at 2k / 4k / 8k / 16k: **−0.63 / −1.87 / −2.28 / −3.51** at 6, **−0.80 / −2.47 / −3.69 / −6.00** at 12, **−0.93 / −2.80 / −4.94 / −8.50** at 24. Returns halve between 12 and 18, so 12 is the knee. Program above 4 kHz at full knob, three narrators: **−2.38 / −3.93 / −2.16 dB**. ⚠ Deeper HF loss than this needs a lower corner or a steeper filter, not a bigger constant. Note the transfer is a **fixed linear filter**, so it is file-independent — the three files only show how much program each depth removes.
  - **`ASYM_MAX_FRACTION` RE-DERIVED 0.35 → 1, AND 1 IS A PROVABLE CEILING RATHER THAN A TASTE.** The offset is `frac × charRef` with charRef clamped to T, so `off ≤ frac·t`; the curve is monotone with `f(t) = t`, so any input past the crossing comes out at least `t − off`, non-negative exactly when `frac ≤ 1`. **Above that the stage FOLDS — measured, frac 1.2 flips the sign of real samples**, which is the one failure this control exists to avoid. At 0.35 against the new reference the whole knob spanned about **1 dB** on three narrators; at 1 it spans **−34.5 → −29.1**, **−36.1 → −33.5**, **−39.9 → −35.4 dBc** across asym 25/50/100.
  - **⚠ THE CLAMP HAD TO MOVE FROM `targetDb` TO `T` FOR THAT PROOF TO HOLD.** `targetDb` is the pre-clamp value and exceeds T whenever `T_MAX` binds, so clamping to it does not bound the offset.
  - **⚠ `ASYM_MAX_BOUND_EXCESS_DB` 0.25 → 1.6 AND IT IS NO LONGER A PROOF.** At frac 1 the output past the crossing can reach zero, so the attenuation measured against the raw sample has no finite dB bound in principle. Measured it stays well inside — 1.52 dB over `MAX_REDUCTION_DB` on the synthetic probe, and **below `MAX_REDUCTION_DB` entirely on all three real narrators** (worst 5.47 dB at asymmetry 100). The provable guarantee is now the sign-flip one; this constant is a regression tracker.
- **SOFTEN — the tape effect the "hysteresis" knob is named after, shipped as a TONE control after listening said it was worth keeping.** A level-scaled limit on how fast the waveform may move, applied inside the oversampled path just ahead of the curve. `SOFTEN_REF` is Bernstein's bound and the knob maps geometrically into `SOFTEN_MIN_SCALE = 0.02`. Default 0, bypassed, shipped patch bit-identical.
  - **⚠ IT IS THE FIRST CONTROL HERE THAT FORFEITS "UNITY BELOW T", and it has to.** At scale 1 the limit provably cannot bind on material at or below T — and measured, that means it does **exactly nothing** on real narration, bit-identical at every setting, because the fastest instant anywhere in the file is slope/T **0.157 at emphasis 0, 0.273 at emphasis 6**, against a bound of 0.785. To do anything it must bind below T. The stage's first guarantee now reads "unity below T **when Soften is 0**".
  - **It does two real things and neither is peak reduction.** Matched on output peak (−3 dBFS), against a reference running the same T, emphasis, oversampler and limiter with only the curve skipped: curve residual **−33.90 → −34.29 → −37.79 dBc** and its >8 kHz part **−52.96 → −55.10 → −62.99** across the knob, while 4–10 kHz program comes down **0.00 → −0.46 → −3.31 dB**. So it softens the top end AND cuts what the curve then has to do — 3.9 dB less distortion overall, 10 dB less above 8 kHz. **Output peak does not move at any setting.**
  - **⚠ IT IS A BROAD HF SHELF, NOT A SIBILANCE-SELECTIVE DE-ESSER.** 4–10 kHz and >8 kHz come down together (−3.31 and −4.44 dB at the top), so it should be described as softening the top end rather than as de-essing.
  - **Placed before the curve on structural grounds, not measured ones** — after the curve instead moves the totals by about 0.2 dB. Before is where the distortion reduction has a mechanism: the curve sees an already-rounded peak.
  - **⚠ TWO BROKEN CONTROLS ON THE WAY TO THAT TABLE, and the second inverted the answer.** Differencing against the ordinary bypass (`fixedThresholdDb: 0`) fails because the limiter's allowed slope scales with T — so the reference was barely limited while the wet path was heavily limited, the removed HF did not cancel, and the curve's residual read **−13.10 dBc instead of −37.79**, i.e. the feature appeared to make distortion far worse rather than better. **The listener's ear had it right and the measurement was wrong.** The valid control keeps every stage identical and skips only the curve.
  - **⚠ IT SHIPPED AS "SLEW" AND THE NAME WAS A DEFECT CAUGHT BY THE FIRST PERSON TO SEE THE PANEL.** This plugin already has a `skew` — the waveform-lean measurement that signs the asymmetry offset — and the two sat one letter apart on the same faceplate; the knob was read as the other. `slew` also names the mechanism rather than the effect. **Soften** names what the user is choosing.
  - **It and Hysteresis are close to orthogonal, measured.** Matched to −3 dBFS out, the 2×2: residual **−33.90 / −10.06 / −33.07 / −10.30 dBc** and >8 kHz **−0.02 / −5.37 / −0.02 / −5.03 dB** across hysteresis 0/100 × soften 0/100. Soften moves the top end and the residual; hysteresis moves neither, and costs the same ~0.8 dB of residual whether Soften is engaged or not. They are separately reasonable-about: **Hysteresis decides how eager the curve is after a loud moment (threshold, control path); Soften decides how sharp an edge is allowed to reach it (audio path).**
  - **A mutation that survived four assertions: inverting the knob's mapping.** Every HF test still passed, because the tone probe sits 19 dB over the threshold where the limit binds even at scale 1 — Bernstein's promise covers material at or below T only. Monotonicity across the knob is what catches it, and is now its own assertion.
- **A LEVEL-DEPENDENT RATE LIMIT — REAL TAPE-STYLE TRANSIENT SOFTENING — MEASURES AS EXACTLY NOTHING ON SPEECH WHILE IT RESPECTS TRANSPARENCY, and the reason is structural rather than a tuning failure.** Prototyped in the oversampled path both before and after the curve: allowed slope `S = (π/OVERSAMPLE_FACTOR)·T·factor`, with `factor` shrinking as the limiter's own output rises above `T`. The reference is **Bernstein's bound** — a signal bandlimited to the base rate's Nyquist and bounded by `T` cannot move more than `2πB/fs_os·T` per oversampled sample — which makes "unity below T" exact rather than approximate, and it verified **bit-identical** on quiet material at full knob.
  - **It works, and speech never triggers it.** On a loud 8 kHz burst it bites hard (peak 0.406 → 0.173). On 35 s of real narration, at every peak target and both positions and every knob setting, the output is **identical to the last decimal** — residual −33.90 dBc at −3 dBFS out whether the limiter is at 0 or 100.
  - **THE NUMBER THAT EXPLAINS IT, measured on the signal the curve actually sees (post-emphasis, oversampled) across EVERY sample rather than only the peaks.** Slope/T at HF Emphasis 0: p50 0.0014, p99 0.031, p99.99 0.096, **max 0.157**. At HFE 6: p50 0.0016, p99 0.045, **max 0.273**. The transparency bound is **0.785**. So the single fastest instant anywhere in the file — sibilants and plosive bursts included — is **2.9× under** the slowest limit that keeps "unity below T" exact.
  - **⚠ AN EARLIER NOTE HERE SAID "A VOICE DOES NOT HAVE FAST HF TRANSIENTS". THAT IS WRONG AND WAS CHALLENGED.** A voice obviously has fricatives and plosive bursts. Two things were also wrong with the measurement behind it: it was taken on the RAW signal rather than the emphasised one the curve sees, and it was gated to samples already above the threshold, so it could only ever have described the low-frequency peaks. The corrected figures above are ungated and measured in the right place — and they say the same thing for a different reason. **"Fast" here is set by the sample rate, not by speech**: the bound has to accommodate a full-amplitude sine at the base rate's Nyquist, so it is enormous compared with anything a voice does at a level near the threshold. The right statement is that nothing in this file moves fast enough RELATIVE TO T, not that the voice lacks HF.
  - **What that closes off.** Rate limiting cannot contribute to peak control on voice without abandoning bit-transparency below the threshold, and abandoning it buys a lowpass, not peak control. It also retroactively explains why the "hysteresis" here became a threshold modulator: the rate mechanism has nothing to grab on this material. ⚠ **This does not generalise past voice** — on drums or full-band music the slope distribution is entirely different and the same code could matter a great deal.
- **⚠ THE SOFT CLIPPER'S "HYSTERESIS" IS NOT TAPE HYSTERESIS, AND THE NAME INVITES THE WRONG READING.** It is a control-path term: a memory of recent drive that lowers `T`, the threshold the waveshaper reads. It never touches a sample. What people mean by tape hysteresis is a memory inside the **transfer function** — the medium not fully following a fast enough change, so a transient returns lower and with its slope rounded while a slow excursion of the same amplitude passes intact. Ours does neither: the curve reacts instantly given `T`, and the memory makes it react **more** to the next transient rather than less. Measured, it also **concentrates** distortion on onsets (residual 21 dB hotter there than on sustained speech, widening 1.3 dB across the knob) rather than spreading it.
  - **BEFORE OR AFTER THE WAVESHAPER IS NOT A REAL CHOICE HERE, and that is provable rather than arguable.** The curve is level-invariant, so `softClip(x, T/g) = (1/g)·softClip(g·x, T)`: lowering the threshold by g dB IS raising the drive by g dB into a fixed threshold and taking g dB back off after. Built both in the kernel and rendered 35 s of real narration — they differ on **373 of 1.7M samples, worst −144.5 dBFS**, which is float rounding. Applying the memory *after* the curve instead is a different and worse thing: a slow level ride that lowers output peak and RMS together (−3.53/−21.78 against −3.49/−21.71) and adds no shaping, so it subtracts from peak control rather than adding to it.
  - **⚠ A NAIVE SLEW LIMIT IS NOT THE ANSWER, AND THE PROBE THAT SAID SO WAS UNFAIR.** Matched on output peak, a global slew limit measures **−8.27 dBc against the clipper's −33.90** — 25 dB worse — with >2 kHz residual at −15.53 dBc and output RMS down 0.4 dB. But an always-on slew limit slews everything, so it is a heavy lowpass whose "residual" is mostly *removed program content*, not added harmonics, and the dBc metric cannot tell those apart. The fair test is a **level-dependent** rate limit — engaged only above the threshold, which is what makes tape's version level-dependent too — and it has not been run.
- **How it works, and why the threshold is what moves.** It is a short-term memory of recent drive — the "lite" version the tape architecture asked for, a one-pole lag rather than a Jiles-Atherton model, and it should be described as a memory effect rather than as a simulation of magnetisation. The obvious alternatives are to modulate the drive into the curve or the knee, and **both reshape the curve**, which puts the monotonicity guarantee back in play on a curve already spending 0.717 of its slope budget at LATE. Moving `T` **translates** the curve without changing its shape, and a translated monotonic curve is monotonic — the guarantee survives by construction rather than by measurement.
  - **⚠ "A LOUDER INPUT ALWAYS PRODUCES A LOUDER OUTPUT" DOES NOT SURVIVE, and should not be claimed.** That is a statement about a memoryless curve; no state-dependent gain can keep it, which is true of every compressor in this app and is what nobody calls a fold. The property that actually prevents the destructive sound is **no instantaneous fold** — at any frozen state the transfer curve is monotonic. That is what translating `T` guarantees and what the tests check.
  - **⚠ IT SHIPPED FIRST WITH A SEPARATE 80 ms RELEASE AND THE RELEASE DID NOTHING.** The comment credited the loop to asymmetric ballistics; measured, that was wrong. Swept 5 / 80 / 150 / 300 / 600 / 1200 ms against a fixed 5 ms attack, loop width is **identical to three decimals at every value** — 1.881 dB on a 100 ms ramp, 1.508 on a 500 ms one — and symmetric 5/5 reproduces 5/80 exactly. A one-pole chasing a signal that has already been through the detector's own **1 ms / 150 ms** follower just tracks it. **The asymmetry that makes the loop comes from upstream, not from this stage**, so there is one time constant here now rather than two. A constant that cannot move any measurement is not a tuning.
  - **The loop is real and the knob widens it: 0.61 → 1.31 → 1.88 dB** across hysteresis 0 / 50 / 100 on a 100 ms ramp, narrowing to 0.65 at full on a 2 s one — it needs the level to be moving faster than the state can follow. **The baseline is not zero**, for the same reason: the detector's follower is already asymmetric, so the stage always had a little of this and the knob deepens an effect rather than introducing one.
  - **`HYST_TAU_MS = 5` is a choice, not a fit** — loop width at hysteresis 100 runs 1.570 / 1.881 / 2.135 dB at tau 0.5 / 5 / 30 ms on a 100 ms ramp, a slope with no knee anywhere on it. 5 ms is far enough above the detector's 1 ms attack to add something and far enough below the syllable rate that the effect stays tied to transients instead of becoming a third level control.
  - **Absent at zero, not flat** — the same rule the emphasis pair and the asymmetry offset follow, so the shipped patch is bit-identical to the build before this existed. Mutations caught: a state moving at audio rate (0.01 ms — it would be a nonlinearity wearing an envelope's clothing), the threshold rising with drive instead of falling, drive measured on absolute level instead of relative to the threshold, and **dropping the knee normalisation**, which passes every other assertion while letting the threshold fall by tens of dB — pinned by asserting the depression stays inside `HYST_MAX_DB` and never goes the other way.
  - **WHAT IT DOES TO THE SOUND: it is a depth control AND a selectivity control, and on real narration the selectivity is the bigger half.** Measured on a 35.5 s narrator clip at the shipped Headroom 6.5, knob 0 → 50 → 100: peak GR **2.97 → 3.42 → 3.93 dB**, residual **−34.0 → −32.2 → −30.5 dBc**, output crest 18.71 → 18.22. Loudness does not move — output RMS travels **0.02 dB** across the whole knob (−21.69 → −21.71) while output peak comes down 0.5 dB, so an A/B needs no re-trim.
  - **DEPTH-MATCHED IT IS NOT A HEADROOM OFFSET, which is the finding that justifies the control.** Binary-searching the hysteresis-0 Headroom that reproduces hysteresis-100's peak GR: at Headroom 6.5 the knob is worth **1.8 dB of effective headroom** (4.72 matches it), and at the same 3.93 dB of peak reduction it adds **2.0 dB less distortion on half as many samples — 1.61% against 3.34%**, keeping 0.5 dB more output crest. At Headroom 4 the gap widens: 5.12 dB of peak GR either way, **−22.94 dBc on 4.99% of samples against −21.24 dBc on 11.88%**, a 2.4× difference in how much of the file gets touched. Lowering Headroom works on everything; the memory concentrates the same depth on the transients that charged it.
  - **THE ONSET BIAS RE-MEASURED AT MATCHED OUTPUT PEAK, and it partly rehabilitates the knob.** Every onset figure recorded below was taken at matched *Headroom*, i.e. confounded with depth. Matched on output peak instead (both −2.765 dBFS, Headroom 6.98 against 7.50): total residual **−35.73 → −34.67 dBc** (the ~1 dB cost), but split by whether the envelope is rising, **onsets −28.54 → −27.24** and **sustained speech −50.50 → −53.08**. So the knob does not simply add 1 dB of distortion: it moves **2.6 dB of it OFF sustained speech and 1.3 dB ONTO onsets**, widening the onset advantage from 21.97 to 25.84 dB. Whether that is a good trade is a perceptual question the energy total cannot answer — sustained speech is arguably where distortion is most audible — so the "remove it" case is weaker than the headline figure suggests.
  - **The bias toward onsets is measurable directly.** Splitting on whether the envelope is above its own value 40 ms earlier, residual on onsets runs **21 dB hotter than on sustained speech** (−26.9 vs −47.9 dBc at knob 0), and the knob widens that gap a further 1.3 dB. That is the difference from a compressor: this leaves the body of a phrase where it was.
  - **⚠ ELEVENTH TIME SYNTHETIC MATERIAL FAILED TO ANSWER THE QUESTION, and this time by understating rather than exaggerating.** On `variedSpeech` at the shipped Headroom the stage produced **0.10 dB** of peak GR against the real file's 2.97 — it barely engaged at all, so every ratio was measured in a regime the stage never operates in. The synthetic depth-matched comparison showed the selectivity as 11.5% vs 13.2% of samples, a difference small enough to dismiss; the real file shows 1.61% vs 3.34%. **The direction was right and the magnitude was off by more than an order of magnitude.**
  - **⚠ AND ONE OF THE STATISTICS WAS BROKEN ON REAL AUDIO.** "Samples touched", measured as output-minus-input past a relative floor, read **80%** on the real file — because the oversampler's reconstruction error touches every sample whether or not the curve fires, and on real material it clears any relative floor. Isolating the curve by differencing against the same render with the threshold at 0 dBFS (so the oversampler error cancels) takes the same figure to **1.5–5%**. A metric that saturates reports nothing; it happened to work on synthetics only because their pauses are near-silent.
- **INFLATOR** — a port of Kiriki-liszt/JS_Inflator (a VST3 reimplementation of the Sonnox Inflator). It raises quiet material without moving the ceiling, which is a different mechanism from every other density control here: the compressors pull the loud parts down and hand the level back as makeup, the soft clipper reshapes the peaks, this one lifts everything underneath and leaves full scale where it is. `src/audio/dsp/inflator.js` holds the curve and the split; the kernel is `inflatorProcessor.js`.
  - **THE CURVE'S FOUR PROPERTIES ARE ALGEBRAIC, NOT FITTED, which is why it was worth porting exactly rather than approximating.** An odd-symmetric quartic in `s = |x|`: `f(s) = A·s + B·s² + C·s³ − D·s²(1−s)²`, with `A = 1.5 + p`, `B = −2p`, `C = p − 0.5`, `D = 0.0625 − p/4 + p²/4` and `p = Curve/100` over [−0.5, +0.5]. **(1) f(1) = 1 at every Curve setting** — the D term carries a factor that vanishes at s = 1, so `A + B + C = 1` identically. **(2) The small-signal gain is f'(0) = A = 1.5 + p**: +3.52 dB at the default, unity at Curve −50, +6.02 dB at Curve +50. **(3) f'(1) = 0 at every setting**, since `A + 2B + 3C = 0` identically, so the curve arrives at full scale FLAT rather than at an angle and the fold-back region joins it C¹ — there is no corner at 0 dBFS to generate a burst of high-order content, which is the structural reason this reads as density rather than as clipping. **(4) Monotonic and bounded by 1 on [0, 1]**, swept rather than argued.
  - **SO CURVE IS SHAPE AND CANNOT BE DEPTH, and that is the point.** This codebase has shipped a hidden depth control twice — the soft clipper's KNEE switch and its HF Emphasis knob — and both times the mechanism was that a control advertised as character silently moved how much work the stage did. Here the ceiling is pinned by the polynomial's own algebra, so the failure is not available. Pinned to four ULP rather than to exact equality, because `A + B + C` is exactly 1 in real arithmetic and one ULP low in binary at Curve −10.
  - **MEASURED ON A 6 s PROBE (peak −6.61 dBFS, crest 13.30), change in peak / RMS / crest:** default (Effect 50, Curve 0) **+1.51 / +1.79 / −0.28**; Effect 100 **+2.80 / +3.28 / −0.47**; Effect 100 at Curve +50 **+3.70 / +4.92 / −1.22**; at Curve −50 **+1.68 / +1.15 / +0.53**. RMS rises faster than peak at every setting except Curve −50, where it does the reverse — that gap IS the density, and Curve −50 is the one position that expands rather than compacts it.
  - **⚠ "THE PEAK DOES NOT MOVE" BITES ONLY AT FULL SCALE, and the table above is the honest qualifier.** `f(s) ≤ 1` bounds the OUTPUT, it does not hold the input's peak still: a file peaking at −6.6 dBFS sits well inside the lifted region, so its peak rises too — just by less than its RMS. On a full-scale tone the peak comes back at full scale, which is what the test asserts.
  - **⚠ THE CEILING GUARANTEE IS BROADBAND-ONLY — BAND SPLIT BREAKS IT, measured.** Split sums THREE curve outputs, each individually bounded by 1, so the sum is not: **1.38 on hot material, +2.8 dB over full scale**, against broadband's 0.9994. That is the reference's behaviour rather than a porting error, and it is what the Clip switch is for in that mode. The panel says so in amber whenever Split is on and Clip is off, because finding it on an export is worse.
  - **⚠ AND IT IS NOT A PEAK CONTROLLER AT ALL.** The curve cannot REDUCE a peak, and with Clip off, material above full scale is FOLDED BACK toward zero by `2s − s²` — a sample 6 dB over comes out at silence. The soft clipper is the stage that controls peaks; this one belongs before it.
  - **The three-band split is two one-pole lowpasses and the bands are DIFFERENCES of them** — `low = LP240`, `mid = LP2400 − LP240`, `high = x − LP2400` — so they sum to the input EXACTLY, sample for sample. That is a stronger reconstruction guarantee than `bandSplitLimiter.js`'s LR4 split manages (0.06 dB) and it is why the topology was kept rather than replaced with the house one. The cost is selectivity: one pole is 6 dB/octave and the bands overlap heavily, which is the right trade — a steep split would make each band's saturation audible AS a band.
  - **The mid band's extra drive is derived, not chosen.** `G = HP.C·(1 − LP.C)/(HP.C − LP.C)` falls out of the two filter coefficients — 1.1110 at 4x, about +0.91 dB — and it MOVES WITH THE RATE THE SPLIT RUNS AT (1.1099 at base rate), so it is computed rather than pinned. The split runs inside the oversampled loop for that reason, as in the reference.
  - **Oversampling is fixed at 4x and unconditional (`COMPRESSOR_OVERSAMPLE`, 50 samples), where the reference offers 1x/2x/4x/8x and defaults to 1x.** Same reasoning `vocalSatProcessor.js` records: the apply path trims a fixed count, so a factor that changed under a running preview would move the region on the timeline mid-drag. ⚠ The reference's 1x default aliases audibly on a quartic with a fold-back corner. Its linear-phase mode is not ported either — it routes through r8b at 3388–3465 samples (77 ms), where our halfband profile is linear phase already at 50.
  - **Effect defaults to 50% where the reference ships 0%.** A VST must be inaudible until asked; this app opens a plugin engaged and metering, and a panel that does nothing on open reads as broken. Every other default is the reference's.
  - **⚠ SIX OF THE FIRST SEVEN MUTATIONS SURVIVED THE FIRST SUITE.** Deleting the D term, dropping the mid band's G drive, building the split at the base rate, taking the dry from before the input gain, removing the ±2 guard and forcing the wet path on — all passed 21 behavioural tests. What kills them is a golden table on the curve, a golden vector through the split, and a blend-law assertion; the last one closed two at once, and they shared a cause worth remembering — **every other test sat at Effect 0 or 1, where `wet * effect` is either skipped or a multiply by one**, so nothing exercised the blend at all.
  - **⚠ MUTATION TESTING ALSO DISPROVED A COMMENT I HAD WRITTEN.** It claimed skipping the wet path at Effect 0 is what makes the output bit-exact dry, by keeping the oversampler's ~−70 dBc reconstruction error out. It is not: forcing `wetActive = true` leaves every test passing, because the blend multiplies the wet side by exactly zero. The bit-exactness comes from the multiply; the branch is a CPU saving. Recorded in the kernel so nobody "simplifies" the multiply away on the strength of a comment that was wrong.
  - **⚠ CLIP IS NOT A BRICKWALL, AND MUST NOT BE DESCRIBED AS ONE.** It clips at the OVERSAMPLED rate and the downsampler then band-limits a signal with flat tops in it, which overshoots — measured at 1.0002, about +0.002 dB. Inherent to clipping inside an oversampled path and true of the reference too; clipping after the downsampler instead would put an unfiltered corner straight into the output. Anything needing a guaranteed ceiling wants the soft clipper's lookahead limiter, whose no-overshoot guarantee is structural.
  - **⚠ THE ±2 GUARD BOUNDS THE DRY PATH AND NOTHING ELSE**, which is the opposite of what it looks like. The curve already returns 0 for `s ≥ 2`, so the clamp is redundant on the wet side; what it actually bounds is the dry signal, captured from it. Found by removing it and working out why no test failed.
  - **⚠ TWO DEFECTS WERE VISIBLE ONLY BY RENDERING THE PANEL, both invisible in the template.** The brand mark read **"IN FLATOR"** — `FloatingWindow` puts an unconditional `&nbsp;` between `brandLead` and `brandTail`, which is right for the two-word marks (OPTO SMOOTH, TUBE SAT) and wrong for a single word split across them. And the two switches threw `syncClip is not a function` on every click, because the composable exported `toggleClip`/`toggleBandSplit` while the window destructured `syncClip`/`syncBandSplit` — a runtime error no test in this suite can reach, since `test/ui/` stops below the components. **Screenshot the panel; the file already said so and it was right twice more.**
  - **Still open: the faceplate has no transfer-curve display.** For a plugin that IS a transfer curve, drawing it — with the operating point riding on it — is the obvious readout, and every other property here (the pinned ceiling, the flat arrival at full scale, the fold-back) would be legible at a glance instead of asserted in a caption. Not built, because a canvas cannot be reviewed from its template and the two faults above are what happens when one tries.
- **PLUGIN PRESETS ARE REAL NOW, AND THE ONE THAT SHIPPED WAS A MOCKUP.** OptoSmooth carried a dropdown listing "Drum Glue / Vocal Bus / Master Bus / Podcast Voice" that changed nothing — four names for a plugin nobody had written a preset for. `src/audio/pluginPresets/` is a plugin-agnostic store (`store.js`), one content module per plugin, and one menu component (`PresetMenu.vue`) driven by `usePluginPresets`. A plugin joins by declaring its param keys and a `normalize`, then handing the composable two functions: `read()` returns its current params, `write(p)` puts a set into effect. **Five factory presets each for OptoSmooth, FET Punch and ResoTame** — and ResoTame ships two tables, one per targeting model, see below; the user's own persist in `localStorage`.
  - **A PRESET CARRIES ONLY PARAMS, AND THE WHITELIST IS THE MECHANISM.** `paramKeys` is declared per plugin and everything in or out goes through it. The failure it prevents is ResoTame's: DELTA, the per-zone delta and the selected zone are MONITORING and UI state, and `applyResonanceRegion` spreads its param object straight into the kernel — so a preset that round-tripped one would be a menu click and an Apply away from **rendering a difference signal into the timeline**. The zone delta is the more dangerous of the two because it *is* expressible as ordinary parameters (every other zone at depth zero), which is exactly why refusing it has to be structural rather than a convention. `refMode` is excluded on the same footing: it is a build-level research override, and the two references disagree about what Selectivity measures by an order of magnitude.
  - **A FACTORY PRESET STATES EVERY PARAM — it is NOT a partial over the plugin's defaults**, and `definePluginPresets` throws on an incomplete one. Inheriting is how the soft clipper's knee anchor got silently re-derived by an edit that read as a UI preference: moving one default moved three curves calibrated against the old one. A preset is a recorded operating point and has to survive its plugin's defaults moving underneath it.
  - **THE AUTO-OWNED MAKEUP KNOB IS CANONICALISED OUT OF THE COMPARISON, and without that every preset reads as MODIFIED a moment after it is chosen.** With AUTO on, both compressors own their makeup knob and write a measured value into it from the selection — so a preset stating a gain disagrees with the knob within one measurement, through no edit by the user. `normalize` zeroes it while AUTO is on and restores it as a real param when AUTO is off. It matters more on FET Punch, where Input drives the audio path as well as the detector and the measured makeup moves by tens of dB across that knob's travel.
  - **⚠ A NULL-FOCUS CRASH ON THE ZONE FLAG WAS FOUND BY OPENING THE PANEL, and it made that whole path dead.** `resFocus` is null under the zone model; `:focus-nodes` guarded on `focusMode` and the `:focus-threshold` line beside it did not, so reading `.global` threw on ResoTame's FIRST RENDER and `?resoTargeting=zones` took the entire panel down. **`componentBindings.test.js` cannot catch this and is not meant to** — the name IS declared, it is the value that is null — which is the same reason that test's own header gives for existing. Fixed as a computed, so the guard is stated once with its reason rather than inline.
  - **⚠ THE MENU IS TELEPORTED OUT OF THE WINDOW, AND THAT FAULT WAS ONLY VISIBLE BY RENDERING IT.** `win-frame` is `overflow-hidden` for its rounded corners, so a menu absolutely positioned in the header is **clipped by the panel**: measured in a real browser, five presets with descriptions is about 430 px opening below a header on a window barely taller than that, and the last two rows and the Save item were cut off. It now teleports to the body in viewport coordinates, flips above the trigger when there is no room below, caps its own height, and closes on a drag or a scroll rather than following a moving anchor. **Same lesson the soft clipper's faceplate already records: screenshot the panel, do not review it from its template.**
  - **⚠ RESOTAME HAS TWO AUTHORING MODELS AND A PRESET BELONGS TO EXACTLY ONE — THE PLUGIN ID CARRIES WHICH.** The kernel dispatches on `focus`: a non-null patch TAKES OVER from the zone set. So a zone preset pushed into a focus session is inert, and a focus patch pushed into a zone session switches the model out from under a panel still showing zone controls — both from a menu click, both looking like a working menu. The factory table is chosen by `resolveTargeting()`, at module load, the same moment and the same answer the composable gets. **The USER's collection needs the same split and is the reason the id is `resonance-suppressor:focus` / `:zones` rather than a filter** — user presets persist across sessions and are keyed by plugin id, so one saved under zones would otherwise turn up in a focus session's menu carrying `focus: null`. Both tables are authored and tested; the flag is what reaches the other one. **`focus.solo` is the monitoring mode that would not look wrong**: unlike DELTA it is an ordinary field on the patch, so the whitelist cannot catch it — `normalize` rebuilds the patch field by field and drops it.
  - **A node's amount is stated the way a person thinks about it, which is the opposite of the arithmetic.** Selectivity is a THRESHOLD (higher means less is cut, stock 20, idle from about 28), so a node's positive `biasDb` — "work harder here" — is SUBTRACTED from the global, and a preset standing a band down carries a NEGATIVE amount. Getting it backwards yields a preset that looks entirely functional and does the reverse of its name, so the intent is asserted directly rather than left to a downstream measurement.
  - **A stored preset is normalised on the way OUT as well as in**, because unlike a knob value it never went through a control. ResoTame is the case that needs it: zone boundaries out of order, out of range, or a top zone stopping short of Nyquist are all reachable from an older build's storage, as is a focus patch with an unknown node shape or more nodes than the rail can hold — and all of them reach the kernel if nothing checks.
  - Saving over one of your own names overwrites in place, keeping its id — two entries with one name is a menu that cannot say which is which. A **factory** name is refused: a shipped preset is a fixed reference point, and one that quietly became something else would make every note citing it wrong. Deleting a preset does not touch the knobs — tidying a menu is not an edit to the sound, and there would be nothing to undo. Pinned in `test/ui/pluginPresets.test.js`.
- **EQ** — parametric, 12 bands, live analyzer. One strip per band (gain knob, filter shape, frequency and width knobs) with all bands on screen at once; shape options are positional, so cuts and shelves are offered only on the lowest and highest bands. Opens on a neutral four-band starting layout.
- **Spectrum Analyzer** — the conventional RTA display, and deliberately not a new one. Every other plot in the app answers a question specific to its plugin and earned its shape; this one exists so that someone who has used an analyzer before can read a file without being taught anything. It taps the **effect chain's output**, not a plugin's — each effect window already shows its own output with everything downstream missing, and the question here is "what does this file sound like right now", so it sits where the ears do. Asking for the chain is also what makes it work on a file with no effects engaged: playback only routes through the chain if one exists.
  - **The FFT is resampled onto a log grid before it is drawn, taking the LOUDEST bin per cell.** At 4096 points and 44.1 kHz the bottom octave is two bins spread across a tenth of the display and the top octave is 926 bins crammed into the same tenth — drawing the raw array overdraws the right-hand tenth and interpolates a straight line across the left. Max rather than mean because what is being looked for up there is usually narrow (a whistle, a ring, a switching supply), and averaging it with thirty quiet neighbours is exactly how it disappears; broadband noise reads slightly hot, which is the safe direction. Cells finer than a bin interpolate, or the bottom octave draws as a staircase. Bin 0 is never drawn — it is DC, and letting it into the first cell paints a permanent wall at 20 Hz.
  - **The vertical window is a control, not a fit.** An analyzer that rescales itself turns "the hiss got quieter" into "everything moved", which is the one comparison it exists to support — same reasoning as the resonance display's fixed window. Tilt (0/3/4.5/6 dB per octave, anchored at 1 kHz so it is not a second level control) is the setting that makes a falling spectrum readable; 3 dB/oct puts pink noise flat, and the test asserts exactly that.
  - **Peak hold ages per cell**, for the reason ResoTame's does: one shared timer is reset by any of 384 cells rising, one always is, and the hold never reaches its decay phase. `test/dsp/spectrumDisplay.test.js` pins both that and the tone-survives-resample property.
  - **Off-scale readouts say so** — `getFloatFrequencyData` does not clamp to `minDecibels`, so silence reports numbers like −196 dB, which reads as a broken meter rather than as silence. Below the window it prints `< -100 dB`.
  - **The tap is released on unmount, not on the close button.** Escape reaches the window manager directly and pops a window without anyone emitting `close`, so a teardown wired to the button leaks an AnalyserNode that keeps being pulled for every quantum of every playback for the rest of the session.
- **THE PEAK-ENVELOPE REFERENCE SHIPS; THE CEPSTRAL ONE IS THE OVERRIDE (`?resoRef=cepstral`).** The swap was made on measurement. A +12 dB Q=8 resonance planted on 46 s of real narration (median F0 195 Hz), dB removed at that frequency: **cepstral −0.01 / 0.00 / 0.06 / 4.63 / 7.56 / 6.22 / 1.86 / 0.01 / 0.00** at 60 / 80 / 110 / 150 / 250 / 400 / 900 / 2500 / 6000 Hz, against **peak 1.74 / 2.76 / 0.34 / 4.00 / 4.66 / 6.52 / 0.86 / 0.76 / 4.39**. The cepstral reference works in a band roughly **150–900 Hz and nowhere else** — blind below the fundamental where rumble and room modes live, and blind above ~1 kHz where sibilance and ring live. That is most of what a resonance suppressor is asked to remove.
  - **THE FIRST EXPLANATION OFFERED FOR THE HIGH END WAS WRONG, and the measurement that killed it is the useful part.** The cepstral envelope's resolution is uniform in Hz, so the obvious theory was that it tracks — and therefore hides — resonances that are wide in Hz. Swept at 6 kHz by bandwidth, cepstral removes **0.03 / 0.00 / 0.01 / 0.01 dB at Q 40 / 20 / 8 / 3** against peak's 6.08 / 6.33 / 6.05 / 4.96. Bandwidth is irrelevant; it does not see anything up there at any width. The remaining explanation is **unproven**: cepstral compares a RAW bin against a smooth envelope, and at high frequencies the raw spectrum's own bin-to-bin scatter is comparable to the threshold, where the peak path compares a max-filtered value against a wide octave-scale average.
  - **The historical objection to peak no longer reproduces — and the corrected measurement is far better than "a wash".** It was rejected once for worse pitch-movement artefacts. Matched at 3.0 dB of mean cut on the same clip, gain jitter slow/fast is **0.91/1.25 cepstral against 0.92/1.35 peak** at stock ballistics, and **0.84/1.13 against 0.35/0.77** once both run slow — peak is less than half as jittery on the fast-pitch frames, which is the column the objection was about. Matched on p90 depth instead the gap holds at every depth: 0.76/1.05 vs 0.32/0.68 at p90 6 dB, 1.18/1.53 vs 0.49/0.88 at p90 10 dB.
  - **⚠ THE FIGURES THIS BULLET USED TO CARRY (2.59/3.52 cepstral against 2.51/3.73 peak) WERE MEASURED THROUGH A BROKEN HARNESS AND ARE WITHDRAWN.** After the zone refactor the kernel reads `zones` and has no flat `selectivity`, `depth`, `maxCut` or `preserveHarmonics` — passing them flat is silently ignored, not an error. `scripts/resonance-real.mjs` went on passing them flat, so **every configuration in it rendered the same stock zone patch**, differing only in the params that are still flat (refMode, ballistics, mix), and `solveSelectivity` bisected a value nothing read and returned the midpoint of its own search window as a calibration. Any number taken from that harness between the zone refactor and this fix describes the stock patch whatever its row was labelled. The configs now declare per-band settings under `zone` and a flat key that belongs in a zone is a **hard error**, because the entire failure was that it looked like it worked.
  - **⚠ THE ONE MEASUREMENT AGAINST THE SWAP, unresolved.** Peak spreads its work far more widely on material with nothing planted in it. Matched at 3.0 dB, mean reduction per band on untouched narration — cepstral **−0.01 / −6.66 / −2.67 / −1.66 / −0.52 / −0.07 / −0.00** at 60 / 120 / 250 / 500 / 1k / 2.5k / 6k, peak **−4.24 / −5.52 / −5.70 / −2.20 / −0.25 / −0.70 / −0.58**. −4.24 dB at 60 Hz on a file with nothing deliberately wrong there. On this clip that is very likely room rumble and welcome, but a number cannot say so, and it is the axis on which peak may turn out to be less surgical rather than more capable. **One narrator, one clip.**
  - **SELECTIVITY'S MAXIMUM IS 36, AND 24 DID NOT REACH ZERO.** The range was set for the cepstral reference, whose stock was 8 — mid-travel there. Peak's stock is 20, which put the default at 71% of the old travel with almost no authority left above it, and the top of the knob was not "off": at 24 the effect still removed **1.30 dB mean / 3.60 dB p90** on the reference clip, so the only way to stop a band being treated was to switch the zone off entirely. Measured, mean cut in 100–400 Hz across the threshold: **17.92 / 13.11 / 9.34 / 5.76 / 3.05 / 1.30 / 0.39 / 0.05 / 0.00 dB at sel 3 / 8 / 12 / 16 / 20 / 24 / 28 / 34 / 40**. 36 rather than 34 buys margin for material more resonant than one clip, at the cost of a little dead travel at the very top — the cheaper of the two errors. Stock 20 now sits at 52% of the range. **The minimum stays 3**: below it the curve saturates (0.5 removes 20.30 dB against 3's 17.92, a 2.4 dB spread over five sixths of the remaining travel) and every setting down there is well past destroying the material.
  - **⚠ NO SYNTHETIC SIGNAL IN THE SUITE REPRODUCES THE RESIDUAL AT 24, so half the property is guarded only by `npm run reso:real`.** Three probes all say the effect is already idle there: a pure tone is cut 27 dB at *any* shippable top (a sine sits ~35 dB above its own peak envelope whatever its level, because the reference scales with it), a planted peaking resonance up to **+30 dB at Q=20** is untouched at 24 (the peak envelope is drawn *through* a boost that wide), and a voice with its noise floor raised to −20 dB is untouched at **18**, where the real clip loses 4.3 dB. Real narration's residual comes from narrow, moving spectral structure none of these have. **Eleventh time synthetic material has been too clean to answer the question asked of it.**
  - **THE DEFAULT VIEW IS "REMOVAL ONLY" (design 1c), WITH THREE OVERLAY TOGGLES.** The plot carries a 0 dB rail, the reduction trace hanging off it, and the named resonances — nothing else. The header leads with `DEEPEST CUT −6.4 dB` at 30 px (fed by `readMetering`, which is the max per-bin reduction since the last read, so the label is literally true) and `N RESONANCES TRACKED · AVG −X.XX dB` on the right. `GRID` / `HISTORY` / `SPECTRUM` fold context back in, independently rather than as the design's single `DETAIL` button — they answer different questions and someone who wants the grid rarely wants a waterfall behind it. **Persisted in `localStorage` and deliberately NOT in `params`**: they are display state, like DELTA and the per-zone deltas, and `applyResonanceRegion` spreads its param object straight into the kernel. Unlike the monitoring modes they *are* persisted, because a monitoring mode you switch on to check one thing is a trap to carry across sessions and a preference for seeing the grid is not.
  - **THE INPUT SPECTRUM CURVE AND THE THRESHOLD STAIRCASE ARE BACK, AS THE `SPECTRUM` OVERLAY, AND THEY REPLACED THE INPUT WATERFALL.** 1c dropped them on the argument that the plot's vertical axis is decibels of REDUCTION while the overlays' is TIME, so a curve measured in dBFS has nowhere to live. **That argument holds for the axis and not for the picture**: the staircase says where the line was drawn, and it is read against the shape of the input beside it rather than against the numerals on the right — so both curves carry their own 90 dB window (−102…−12, the two-lane display's) inside the same box, faint, unlabelled and behind everything, exactly as the waterfall is. Nothing invites them onto the reduction scale and the numerals down the right still belong to the trace. **What it buys back is the one real cost of 1c**: the threshold was the only place per-zone Selectivity was legible while the knob was being turned — the kernel's own decision boundary drawn where the decision is made — and without it Selectivity could only be judged by the cut it produced, which is a slower loop. It is `reference + selectivity`, summed in the component rather than in the kernel so the line moves on the frame the knob is turned instead of on the next one out of the worklet, and it is a **readout, not an editor**: it rides `reference[]` at ~46 Hz, and a handle on a curve that bounces cannot be aimed (see the discarded Gaussian nodes above). **The output curve and the sliver stay gone** — output is the input minus the reduction the trace already draws 3–4× larger, and at this window the sliver measured ~5 px at the stock mean cut.
  - **`HISTORY` IS THE CARVE, AND THE INPUT WATERFALL IT USED TO SIT BESIDE IS GONE.** In the source design they were the same picture — 1a's underlay and 1c's `DETAIL` "spectrum" are one input waterfall at two opacities. `HISTORY` is the **carve** — output level per bin with the moments a cut landed marked in white — which is the one a suppressor is actually asked about ("is it working the same band over and over"); a plain output waterfall could not say it, because a band that is simply quiet looks identical to one being suppressed, which is what the white marks fix. **`SPECTRO`, the plain input waterfall, was dropped for the `SPECTRUM` curve above**: the question it answered ("what does the file have") is answered better live, against a level axis and with a threshold drawn on it, than as a picture of a second ago with no number on it. What remains scrolls down on the display's own 192-point log grid, **8 s** (`HISTORY_COLS = 368`), recorded **continuously** whether or not the overlay is showing — an overlay switched on to a blank plot cannot answer the question it was switched on for.
  - **The scroll carries its sub-row remainder, and dropping it is a silent 30% error.** A 60 Hz frame is 16.7 ms against a 21.7 ms row, so flooring each frame independently writes a row only one frame in three and the buffer holds far more than the 8 s its label claims. Pinned in `test/dsp/resonanceOverlays.test.js`. A backgrounded tab's multi-second `dt` is **capped and dropped rather than carried** — it is time the display was not running, and painting it would smear one instant across a span it never described.
  - **THE RAMP IS THE DESIGN BRIEF'S HEAT RAMP (teal → mint → amber → red) AT OUR OWN STOP POSITIONS.** It was generated from the panel's accent, on the argument that importing a five-stop heat ramp puts a second palette on a faceplate that takes its accent as a prop. The brief settles that the other way: **the accent this panel is given IS the ramp's mint** (`--plugin-resonance` #8de0a8, the brief's MINT), so the ramp extends the accent past its own top rather than competing with it — which is what a level ramp needs and one hue cannot do, and is how `--meter-cool` → `--meter-hot` is already built. ⚠ **Brightness is therefore no longer monotone across the whole ramp**: amber and red are darker in luminance than the mint below them, so the guarantee holds only up to the mint apex at 0.95 — everything below about −30 dBFS, i.e. the floor and the whole of speech — and the test's ceiling says so (in *relative* luminance, not a channel sum, which calls the apex a hair darker than its neighbour purely for trading blue for green). **The stop POSITIONS are ours, and that is the calibration that survived**: per-bin speech sits near −35 dBFS, which is 0.7–0.8 of the −95…−25 window, so the brief's own positions — full mint by 0.78 — would paint most of the plot at full mint and the underlay would stop being ground, exactly as seen on the first render of the generated ramp. Ours hold the deep teals to 0.68 and reach mint at 0.88. The cut marks are the brief's pale mint `rgba(205,244,220,·)` rather than pure white, and the overlay is drawn at the brief's own underlay weights — **0.5 alpha under a 42% scrim**, down from 0.62, because the heat ramp is the brighter of the two.
  - **THE PLATE, THE RING AND THE RADIUS COME FROM THE DESIGN SYSTEM, and they were the part of the brief the display had not taken.** `--bg-canvas-flat` (#080a0d) for the recess, `--color-border-1` for the hairline around it, `--radius-lg` for the corner, `--inset-canvas` on the bezel — the system's rule being that inset hairlines do the structural work and drop shadows are reserved for things that genuinely float. The plot was a square box of flat black on a warm near-black bezel (#0a0806, radius 9), which read as a different material from every other canvas in the app. **Every layer inside now clips to the same rounded path** (`clipPlate`) — the waterfall clips an image, the zone columns a fillRect, and either one squares the corner off on its own — and the ring is stroked last, over the artwork rather than under it.
  - **The hero curve is the brief's:** a fill from `accent` at .34 down to .03, outlined at **1.6 px in the pale tint** (`bright()`, the brief's MINT_HI #cdf4dc, derived from the accent rather than pasted so the prop still governs) over a **10 px glow** of the accent — the one glow on the plate, spent where the design system spends `--glow-accent-sm`, on the thing that is actually emitting. The mark pills take the brief's geometry and type (98×22 at radius 6, `rgba(10,14,16,.8)` backing, frequency in mono 600 11 px lit, depth in mono 500 10 px at `--color-text-dim`), the numerals move to the faceplate's own voice (mono 500 9 px at `--color-text-faint`), the out-of-band veil becomes `--bg-scrim`, and the peak hold stops being white — it is the pale end of the ramp, so it reads as the trace's shadow rather than as a second, colder measurement.
  - **WHICH resonances are named updates 4x a second; HOW DEEP each one is updates every frame.** Both halves are needed and the second was a real bug: recomputing the set every frame makes pills flicker between neighbouring peaks of nearly equal depth, but freezing the depth for 280 ms makes the pill disagree with the trough under it — observed as a pill reading −6.1 sitting in a zone whose own readout said −5.6. A mark already placed survives down to half the floor before it is dropped, so a resonance hovering at the threshold does not have its pill picked up and put down four times a second. `findResonanceMarks` requires a peak to beat its neighbours at **±1 and ±3 bins** (±1 alone accepts every ripple on a broad cut as its own peak) and skips the array ends — a peak with no shoulder on one side cannot be shown to be a maximum of anything, the same rule the F0 tracker's edge guard applies.
  - **A mark says which FREQUENCY, a zone readout says which BAND, and both stay.** They are not redundant: the frequency is what someone reaches for the EQ with, and the zone number is what ties a reading to the knobs editing it. Near an edge the label slides inward and grows a leader; **the dot stays at the true frequency**, because the dot is the measurement and the label is the annotation.
  - **⚠ THE PILLS ARE BEHIND A CLICK NOW — DOTS ALWAYS, ONE LABEL ON DEMAND.** Every mark used to carry its label all the time, which meant up to four fixed-size objects re-placed four times a second, each carrying a depth that changed every frame, sitting on the one curve the panel exists to show. Reported as distracting, and the mechanism is that a label does not scale with what it names: four of them cover a real fraction of the plate whatever the audio is doing, so the display was busiest exactly when the effect was working hardest. **The dots stay** — they are what says a peak was identified as a resonance rather than as ripple, they are the target, and a reveal whose trigger is invisible is not discoverable at all (hence the `pointer` cursor over one, the same argument the selection edges' `ew-resize` makes). Clicking a dot names it, clicking it again puts the label away, clicking anywhere else clears it — and a dot **takes the click from the zone underneath**, because a click that lands on a 12 px target should do one thing. **Selection is held as a FREQUENCY, not an index**, so it survives the mark set being republished 4x a second (nearest within 1/6 octave); a named resonance that goes quiet **keeps its selection and loses only its pill**, because an intermittent ring is the hardest kind to catch and the one whose name most needs to stay put. **Up and down walk the resonances, including an off position**, so the frequencies are reachable without a pointer — the accessible name can describe a zone's settings, but a resonance's frequency exists nowhere else on the panel. That name now lists every tracked resonance for the same reason, and it **stopped saying `Processing NaN Hz to NaN Hz`**: the sentence read `freqFloorHz`/`freqCeilHz`, props that went with the low/high Range fader, so `formatHz(undefined)` rounded to NaN and every screen reader landing on the canvas heard it.
  - **THE PLOT NO LONGER DIMS WHEN THE TRANSPORT STOPS.** It faded to 0.3 after 300 ms with no new frame, on the argument that a frozen frame is still true about the moment playback stopped and that dimming reads as *not moving* where blanking reads as broken. Right about the fading, wrong about what the plot is for: with the marks now revealed by clicking one, **a stopped transport is exactly when the display is read** — playback stops, and then you go and find out what that ring at 3 kHz was. A picture whose dots are dimmed to a third while you aim at them is at its faintest precisely when it is being studied. What says the transport is stopped is the transport.

  - **The range-bracket control from the source design was deliberately not taken.** Zones already do that job, they do it per band with their own settings, and two mechanisms that can both exclude a span is one too many — the same argument that removed the low/high Range fader.
  - **ONE LANE, WITH REDUCTION AS THE HERO — it was two, and the split was backwards.** The reduction lane took 36% of the plot and the spectrum 64%, on the argument that reduction is one curve against a scale where the spectrum is three against each other. True, and beside the point: the two were drawn on scales four times apart in sensitivity, and **the big one could not resolve the effect at all**. The spectrum spans 90 dB (−102…−12), reduction spans 24 on a voltage law, so at 280 px per dB of actual cut the reduction lane gave **19.9 / 50.8 / 62.6 px at 3 / 9 / 12 dB** against the spectrum's **5.5 / 16.6 / 22.1**. The SMALLER lane was **3–4× more legible per dB**, and the shaded sliver between input and output — the one element that claimed to show removed resonance — rendered at about **5 px at the stock mean cut**, the thickness of the strokes around it. It said something had happened and could not be measured. Two thirds of the display was spent on the file and the decision boundary, which is the *explanation* of a cut rather than its *result*.
  - **The two do not fight for ink as much as it sounds.** The spectrum window tops out at −12 dBFS while per-bin speech peaks sit near −35, so the top quarter of the plot is normally empty and that is exactly where reduction hangs. A cut deep enough to reach into the trace is a cut deep enough to be worth seeing there. Verified in a real browser at light and heavy settings before shipping — the fill is lighter than it was in its own lane precisely because it now covers ground with something under it, and the 1.5 px stroke carries the reading.
  - **The output curve and the sliver went with the split.** Output is the input minus the same reduction, and a third curve tracing the input everywhere the effect is idle is ink spent on agreement. What remains is the pair the reduction curve cannot say by itself: what the file has, and where the line was drawn. ⚠ **The kernel still computes and posts `output`** — summarised per display cell from its own bin rather than derived, which is a real distinction worth keeping until the new display has been listened to. Nothing draws it; the component no longer smooths it.
  - **THE REDUCTION TRACE IS DRAWN ONLY WHERE THERE IS A CUT, and that is not cosmetic either.** In its own lane a continuous stroke along the top read as that lane's zero datum; across the full plot the same line reads as a frame edge, or worse as activity — the identical argument the peak hold already made for itself. Broken at the same **0.3 dB** the per-zone readouts and the hotspot line use, so trace and numbers appear on the same frame. **Each segment opens on the bin before it crosses and closes on the one after**: starting at the first bin over the threshold was tried and on a resonance a few bins wide the curve is already several dB down by then, so the trace began mid-descent and drew a stub instead of a trough.
  - **DELTA is expressed on the reduction fill now the sliver is gone**, which is its natural home rather than a substitute for one: in DELTA the removed signal is what is being heard, so the curve bounding it is the thing to light up.
  - **The display is per-zone now, because the detector was multiband and the readout was not.** Each zone prints its own deepest cut at the top of its own column, and the readout line scopes to the selected zone (`Z2 180 Hz–1.10 kHz · -4.1 dB`) instead of a single global `PEAK <hz> · -<db>` spanning the whole spectrum — the same objection that got the gain-reduction meter replaced by this plot in the first place, quietly reintroduced in the text line above it. In practice the global line almost never appeared anyway: a zone is essentially always selected and `zoneText` wins the slot. **Deepest cut rather than the zone's mean**, which is dominated by the bins the effect is correctly leaving alone and reads near zero whatever is happening. **A silent zone reads `OFF`, not `-0.0`** — zero is a measurement, and a bypassed band reporting it says the effect looked and found nothing when the truth is that it never looked; a zone silenced by another zone's delta is read the same way, since it is still `enabled`. Columns narrower than 30 px carry no number rather than a clipped one that can be misread as the neighbour's. The arithmetic is `zonePeakReductions` in `resonanceZoneEdit.js` rather than the component, per the same rule as the rest of the zone geometry: a cut attributed to the wrong column looks exactly like one attributed to the right column.
  - **The zone stock carries peak's calibration and it is NOT yet listened to** — `selectivity: 20, depth: 1` are the peak reference's previous real-audio calibration (protection off, old F0 tracker); a fresh solve on the same clip puts the 3 dB point nearer **16.3**. `sharpness` and `maxCut` were never re-derived against the peak envelope at all, and sharpness means something different there — the geometric window of the peak reference rather than a cepstral lifter cutoff.
  - **`protect` now defaults OFF, and that is behavioural rather than a number.** The mask exists because the cepstral reference sits at the inter-harmonic floor; the peak envelope is drawn THROUGH the harmonic peaks, so nothing protrudes at a harmonic and there is nothing to protect against. Switched on under peak it **inverts** — partials held, the floor between them attenuated — which is pinned in `resonancePitch.test.js` and measured not to improve the harmonic-to-noise ratio on real narration.
  - **The panel relabels the mask per reference, because it is not the same control under the two.** `PRESERVE HARMONICS` / `PROTECTION OFF` with an amber warning under cepstral, where turning it off really does thin the material; `BETWEEN PARTIALS` / `ACROSS SPECTRUM` with no warning under peak, where its off state is the normal one.
  - **The kernel tests pin `refMode: 'cepstral'` explicitly.** They were written and their thresholds derived against it, and they measure what the two references share — threshold, knee, depth, spread, mask, mix — which all sit downstream of the envelope. Pinning the mode means the shipping default can move without silently re-tuning what they measure; half of `resonancePitch.test.js` is the evidence for this swap and would say nothing if it followed the default.
- **ResoTame** — dynamic resonance suppression, with a **per-frequency display in place of a gain-reduction meter**. A compressor pulls everything down by one amount, so one number describes it; this cuts a handful of narrow bands and leaves the rest alone, where "6 dB" cannot distinguish a surgical notch from 6 dB taken off half the spectrum. ONE lane over a log-frequency axis (`src/components/meters/ResonanceSpectrum.vue`) showing **removal only**: the reduction curve hangs from a 0 dB rail on the same voltage-law scale the other panels' GR meters use, with a decaying per-bin peak hold that makes an intermittent ring findable, and the deepest resonances named by frequency. Grid, carve history and input spectrogram are optional overlays rather than part of the default. **The curves are the kernel's own numbers, not a second analyser on the output** — an FFT of the output could show the result of a cut but never the reference it was decided against, and that reference is the whole explanation of why a peak was or was not treated. **The drawn curves are averaged with a 103 ms time constant** — the Spectrum Analyzer's *averaging* knob at 85%, stated as a time constant rather than a per-frame pole because this plot is fed at ~23 ms and drawn on rAF, two rates that need not agree (it was 75 ms, i.e. 80%). The kernel resamples its frame onto a 192-point log grid and posts **five curves** with the meter message (`readDisplay`, ~46 Hz): magnitude, reference, output, live reduction and held reduction. Magnitude is normalised to dBFS. **The output curve is sent, not derived as `magnitude − reduction`** — those two summarise a display cell from different FFT bins (loudest vs most suppressed, different bins in 65% of the cells carrying any cut on real speech), so subtracting them draws a notch up to 2 dB deeper than the one that happened. ⚠ **Nothing draws that curve since the lanes merged** — it is still computed and posted, and kept for now because the distinction above is real and the merge has not been listened to yet; strip it from `readDisplay` once it has. Reduction is sent twice for a related reason: the live curve agrees with the spectrum beside it, and the held curve — the maximum since the last read, so a peak landing on an unread frame is not lost — feeds the peak-hold outline and nothing else. **The peak hold ages per bin.** One shared timer was tried and is broken by construction: it resets whenever any of 192 bins rises, something always is, so the trace never reaches its decay phase — an intermittent 3 kHz ring still read full height three seconds after it stopped, against 0.49 → 0.37 → 0.16 with per-bin ages. Side effect worth knowing: with `PROTECTION OFF` the display shows the suppressor eating the harmonic comb, so the warning that it thins the material is now visible rather than only asserted. **A `DELTA` monitor sits beside ON/BYPASS in the header** — audition only what is being removed. It applies the *complement* of the gain inside the same STFT (`ResonanceKernel.setMonitor`) rather than subtracting two signals downstream: the transform is linear and reconstructs exactly, so `ISTFT(X·(1−G))` is `ISTFT(X) − ISTFT(X·G)` sample for sample, with no delay to align and no second path to drift (pinned in `resonance.test.js` — output + delta reconstructs the input to 7e-9). **⚠ THE COMPLEMENT IS TAKEN AGAINST THE TRIM, NOT AGAINST UNITY, and `1 − g` was a real bug.** `gain` carries the output trim (`gain = trim·((1−mix) + mix·g)`), so on a patch removing NOTHING — every zone bypassed, depth at zero — the complement of unity is `1 − trim`, which is not zero unless the trim is. Reported from use as *DELTA keeps playing the file with everything switched off*, and it did: measured on a 180 Hz tone at 0.2, delta peak **0.199 at +6 dB of trim** (the whole file, at full level, polarity flipped), 0.058 at −3 dB, 0.000 at 0. It is `trimLin − g` now — the same arithmetic with the trim factored out of the complement and left on the result, so the delta is the removed signal monitored through the same output trim the processed signal is, and it is **silent whenever nothing is removed, at any trim**. Mix needs no such treatment: it scales how much is removed, so a delta that goes quiet as Mix falls is correct. The cost is the exact form of the identity — **output + delta is now the TRIMMED input** rather than the input — and at the default 0 dB it is bit-identical to what it replaced. Both halves pinned. **It is not a parameter and must never become one**: `applyResonanceRegion` spreads its param object straight into the kernel, so a monitoring mode living in `params` would be one careless key from rendering a difference signal into the timeline. It travels on its own port message, which the offline path never sends. **The display cost the panel 175 px it did not have** — everything below the fold was reachable only by scrolling, which pushed Depth off the top — so the faceplate was compacted to fit a 800 px viewport with no scroll: the plot split its height between the lanes by ratio rather than at a fixed 56 px (there is one lane now — see above), its readouts and legend share one line above the plot instead of two either side of it, and Low Limit / High Limit merged into one two-handle log-frequency fader (`src/components/knobs/DeviceRangeSlider.vue`) — the lit span between the handles is the processed band. **Each handle stops at the other one and at nothing else.** It first kept the old per-parameter limits (low ≤ 1 kHz, high ≥ 2 kHz) on the argument that merging two faders is presentational and must not widen what the effect can be set to — wrong about how the merged control reads: on two faders a limit is where that fader ends, on one shared track a handle stopping dead with track visibly in front of it reads as a jam. A closed band is therefore reachable and means the effect processes nothing, which is legible rather than silent because the display washes out everything outside the band. Handles that can meet can also hide each other, so z-order goes to whichever still has somewhere to go. **A range input is not a controlled component** — the browser moves its thumb with the pointer and fires `input` afterwards, and Vue patches `:value` only when the bound value *changes*, so the moment a handle reaches the other one and the clamp starts returning the same frequency there is nothing to patch and the thumb sails past the stop and stays there. `syncThumbs` writes the accepted position back after every event, which is what makes the stop real. **Separately, `FloatingWindow` now says when a panel runs past the fold** (`MORE ↓` over a fade, measured from the DOM): a window taller than the viewport always scrolled, but its hairline scrollbar plus a faceplate's hard bottom edge made a panel with controls below the fold look like a panel without them — reported twice as a control that had vanished. Shortening a panel fixes one viewport; saying so fixes every viewport. **THE ATTACK AND RELEASE MAXIMA WERE INHERITED, NEVER MEASURED, AND ARE NOW 400 / 2000 ms — AND THE DEFAULTS ARE 300 / 1500, UP FROM 15 / 80.** 15/80 came from the server stage, where the suppressor runs inside a chain rather than as something set by ear; the sweep below is the argument for the slow end, and the defaults now sit where it points. Long ballistics were found by hand to suppress the pitch artefacts that appear with `PROTECTION OFF`, and the sweep says the credit is misassigned: at fixed selectivity, longer attack gets **worse** per dB removed (0.351 → 0.417 from 12 to 800 ms) and at 800 ms removes 0.87 dB, barely above the mask-on config's 0.20 — it is a throttle, not a cleaner. Longer release genuinely improves per dB (0.416 → 0.299 out to 4 s). **Matched at 3.0 dB of cut the whole effect is modest and saturates** — jitter 0.96/1.29 at 12/80, 0.80/1.02 by 200/500, then flat to 200/4000 — so the large raw-sweep numbers were the throttle, not the ballistics. What keeps improving is **p90 depth, 8.5 → 5.2 dB**: the same average cut spread evenly instead of concentrated in momentary deep notches, which is the plausible reason the artefacts are audible at all and the reason to raise the tops. 400/2000 captures nearly all of it; 800/4000 is marginally better (0.73/0.90) but needs selectivity at 13.5 to hold the cut and an attack near a second no longer tracks a phrase. **Pause bleed falls rather than rises at matched cut** (−2.47 → −1.19 dB), because the higher selectivity a slow setting needs more than pays for the longer tail. **RESOTAME IS A MULTIBAND DETECTOR NOW: THERE IS NO GLOBAL DEPTH, SHARPNESS, SELECTIVITY, MAX CUT OR HARMONIC PROTECTION.** Each zone carries all five as absolute values, and the panel shows one set of knobs for whichever zone is selected — the arrangement a multiband compressor uses, for the reason it uses it. Two designs were tried and discarded on the way, and both failures are instructive.

  - **Gaussian nodes, discarded.** A node was a bump at a centre frequency with a width in octaves, drawn as a dip in the threshold line and dragged there. **(1) The handle rode the threshold curve, which is `reference + offset` and therefore moves with the audio at ~46 frames a second** — reported from use as a control bouncing three or four times a second and impossible to aim. A control cannot live on a moving curve. **(2) The parametric-EQ gesture promised something this tool cannot do.** Click anywhere, get a bell — that reads as "pinpoint a frequency and notch it", and a node never notched anything: it moved a detection threshold, so on a clean part of the spectrum it did nothing at any setting. The gesture was borrowed from a control whose value is gain; this one's value is not gain. **A fixed notch at a measured frequency is the EQ plugin's job**, and pointing at it there is the honest answer.
  - **Per-zone strips, discarded.** Three settings across up to six zones is eighteen values competing for one row, which forces each into something too small to be a control — the version that shipped printed them as numbers and had to be explained, then as filled tracks, and was still cramped. One zone's controls at a time, selected on the plot, is what the reference designs do.
  - **The dividers are full height and that is the whole zone UI on the plot.** A zone is a COLUMN of the display; its boundary is a line you drag; **its dot along the bottom selects it**. The 38 px lane that used to hold an editable value is gone — it cost a third of the spectrum lane to say something the knobs now say better. **Nothing in the display is a value editor any more**, so no click in the plot can change the sound by accident; clicks select, drags move boundaries, double-click splits or merges.
  - **⚠ SELECTION IS A DOT PER ZONE NOW, NOT A TINTED COLUMN.** The selected column used to carry a 7% wash of the accent, and two things were wrong with that. It is a WHOLE-COLUMN statement about an area already carrying three others — the veil over a silent zone, the reduction fill, and the waterfall with the overlay on — so the faintest of them was the one asked to say which zone the knobs were editing. And **a wash is not a target**: it says which zone is selected and nothing about how to select another, which left clicking-anywhere-in-a-column an undiscoverable gesture. A dot is both at once, and it is the same vocabulary the resonance marks use one layer up — filled for the selected one, ringed for the rest, `pointer` on hover. It sits **at the bottom** because reduction hangs from the top and the per-zone numbers are printed there, and above the dividers' lower grips rather than beside them, since a zone dot and a boundary grip are different gestures. **Clicking the plate anywhere in a column still selects it** — the dot is the signpost, not a narrowing of the gesture — and a bypassed zone's dot carries a slash, because the dot is the one part of a veiled column drawn at full strength. Geometry in `resonanceZoneEdit.js`, pinned in `resonanceZones.test.js`: a dot in the wrong column looks exactly like a dot in the right one.
  - **1–6 zones, three by default** (splits at 180 Hz and 1.1 kHz — the two the panel's own reasoning rests on, below the first being where rumble and the fundamental live and above the second where sibilance and ring do; the old 5 kHz split folded the upper mids and air together), **added and removed with a `−  n ZONES  +` pair that acts on the SELECTED zone.** It was a row of the numbers 1 to 6 with the current count lit, borrowed from the reference design, and it read as a selector for which zone was active — six numbers beside a row saying ZONE 3 cannot help but look like a way to choose zone 3. A pair of buttons around a count cannot be misread that way, and acting on the selection makes both predictable: plus splits the zone you are looking at at its geometric centre, minus folds it into its neighbour — the same two edits the plot's double-click makes. A split inherits the zone's settings, because it means "this span needs to be two spans", not "throw away what I set here".
  - **PER-ZONE DELTA REPLACED PER-ZONE SOLO, and it is the same transform with the opposite monitor.** Solo isolated a zone and played what SURVIVED it; this isolates a zone and plays what it TOOK OUT — every other zone off, plus the kernel's delta monitor, so what comes out is that band's cut and silence everywhere else. Solo answered *what does the file sound like with only this band worked*, which the global bypass already answers; the question a suppressor is actually asked is *what is this band removing*, and that needs the delta scoped to a zone rather than to the whole effect. **IT IS A MONITORING STATE AND MUST NOT BECOME A PARAMETER, and it is the more dangerous of the two the panel has.** The header's DELTA is expressible only inside the kernel; the isolation this rides on is expressible as ordinary parameters — every other zone at depth zero — so nothing about it would *look* wrong if it leaked into what Apply renders. It would simply write a one-zone pass into the timeline. `liveZones()` applies it on the way to the live kernel only; `currentParams()`, which is what `applyResonanceRegion` receives, never consults it, and `test/ui/resonanceZoneDelta.test.js` pins that by reading the source. Cleared on teardown for the reason the header's delta is: the effect entry outlives the panel. **One kernel monitor, two controls**: `monitoringDelta()` is the OR of them, so a zone delta forces it on regardless of the header switch and hands that switch back untouched when it clears — otherwise switching a zone's delta off would silently turn the global one off with it. **Asking a bypassed zone what it removes means silence, deliberately** — a fair question with an honest answer. **Bypass and delta are lettered differently on purpose** (`ON`/`BYP` in the accent, `DELTA` in amber): bypass is stored and rendered, this is not, and two identical lamps would say they were the same kind of control.
  - **The plot washes out whatever is not sounding**, whether that is a bypassed zone or every zone but the one whose delta is being heard — a display that did not follow it would disagree with the speakers. That index reaches the plot as its own prop rather than baked into `zones`, so the knobs keep reading the stored settings.
  - **The low/high Range fader is gone.** A band you want left alone is a zone switched off, and two controls that can both exclude a band is one too many. What remains is `ANALYSIS_FLOOR_HZ = 20`, an analysis bound rather than a taste: below it a 2048-point frame has under two bins to work with. The harmonic-protection walk now runs to Nyquist, so the mask depends on F0 alone and its cache never needs clearing — the golden bin counts in `resonance.test.js` were re-recorded for it.
  - **SHARPNESS IS THE EXPENSIVE ONE, and it is priced by DISTINCT VALUES, not by zones.** Depth and selectivity are per-bin numbers; sharpness sets the scale of the reference envelope, which is a property of a whole transform. So each distinct sharpness among the zones needs its own envelope — the forward cepstrum is shared, so the cost is one extra inverse transform per distinct value per frame, at most five. Three zones sharing a sharpness cost one. `buildResonanceZoneCurves` returns those groups with a per-bin weight each; the kernel blends the envelopes by the same weights that crossfade every other zone setting.
  - **The uniform case ASSIGNS rather than blends, and that is a guarantee rather than an optimisation.** Summing N identical envelopes by weights that sum to 1 differs from the envelope in the last bits, so a panel still on the stock settings would drift from the pre-zones build by an amount that is inaudible and impossible to prove absent. With one group the kernel assigns. **Pinned: the four default zones are bit-identical, sample for sample, to a single zone carrying the same numbers.**
  - **HARMONIC PROTECTION IS PER ZONE, and the measurement is the whole argument.** The mask zeroes reduction near every harmonic of the measured F0, and its coverage does NOT fall off with frequency: measured at F0 90 / 140 it blocks **67–77% of every octave from 60 Hz to 20 kHz**, and at F0 220 it blocks **88% above 10 kHz**. Down where partials are wide and dominant that is real protection — thinning the comb is exactly the damage it exists to prevent. Up where sibilance and hiss live it is a blanket veto over the band, and the "harmonics" being protected are a comb too dense to separate by ear. So *protect the fundamental region, work freely above 5 kHz* is the setting this effect most wants and could not express. It is applied as a per-bin WEIGHT (`reduction *= 1 - protect[k]`) rather than a flag, so a boundary between a protecting zone and an unprotected one crossfades like every other zone setting; the mask itself depends only on F0, so one zone asking for it pays for the whole thing. **THE PITCH RANGE IS FIXED AT 70–400 Hz AND THE VOICE/WIDE SWITCH IS GONE.** It was global on the argument that nothing else about the effect assumes speech and this should not either — a true premise, wrong conclusion. The EFFECT is general-purpose; the MASK is not. It is a comb built from one tracked F0, so it is a voice feature whatever the effect is pointed at, and **WIDE was measurably worse on the only material the mask is for**: on 46 s of real narration the two settings disagree on **18.6% of frames**, with WIDE's p90 at **849 Hz** against a real median of 191 — a comb at the wrong spacing protects the wrong bins and leaves the actual harmonics exposed. WIDE earns its place only above 400 Hz, where VOICE cannot track at all (500/800/1000 Hz sources read as 250/400/333), and a pitched source up there is not what the mask was built for. Its advertised 40 Hz floor was fiction besides — nothing below ~70 Hz resolves in a 2048-sample frame, and 45/55/65 Hz sources report no pitch under either setting. **A zone whose content is not a voice switches protection off rather than retuning the range**, which is the control that already exists. The range is printed in the mask panel rather than chosen, so the fact stays visible. **It is still global and it no longer sits with the global controls**, because it is unreadable apart from the switch that turns the mask on — the two are one decision (what counts as a harmonic here, and what pitch to look for) and they were on opposite sides of the faceplate. Both now live behind a **`HARM ›` door in the zone block**, which SWAPS PLACES with the zone's identity rather than expanding beside it: the row's height is set by the knobs, so opening it moves nothing. **The closed door is tinted amber whenever any zone is unmasked**, which is the one thing a hidden control must not cost — the state stays visible without opening it. It closes on Escape and on selecting another zone, since the protection toggle inside is per zone and a door left open on Z2's harmonics beside Z4's identity would be showing two zones at once.
  - **Max Cut is per zone too**, because the honest ceiling differs by band: a low-mid resonance can lose 12 dB before it is obviously gone, where the same number spent on sibilance is a lisp. It is a field rather than a dial, beside the zone's three knobs.
  - **The panel-level warning survived the control moving.** With protection distributed to the zones there is no global button left to carry a caption, but this is still the one setting that can quietly wreck the material and a per-zone lamp is a small thing to notice — so the sentence appears in the global row whenever ANY zone has it off, and names the zones. **Trim moved next to the output meter**: the meter says what the level is and Trim is what moves it, and they were two rows apart.
  - **DEPTH AND THE CEILING ARE APPLIED ONCE, AFTER THE SPREAD KERNEL.** Applying depth in the detection loop let a neighbouring zone's reduction smear through a boundary — the spread reaches 96 bins either side, and a zone switched off still lost **0.68 dB on a tone 1.6 octaves clear of the edge**, which is not what OFF can mean. Moving it costs nothing, because the spread is linear and scaling before or after is the same arithmetic wherever depth is uniform. The one real change is that `maxReductionDb` now clips the finished reduction rather than an intermediate, which is where a ceiling belongs. **A first attempt applied depth in BOTH places and squared it** (0.67 → 0.449 on the default patch); the existing suppression tests caught it.
  - **Boundaries crossfade over 1/6 octave, and that is not cosmetic.** A hard step means the bin below a split and the bin above it are judged by different rules, so a resonance sitting across the line is half treated and slides between the two regimes as the pitch moves — the same per-bin gain movement the whole effect exists to avoid. Two semitones is wide enough that no single partial spans it and narrow enough that an edge still lands where it was put. The weights sum to 1 at every frequency, which is what lets a threshold, a depth and a whole envelope be blended by the same numbers.
  - **`uniformZones()` is the shape for callers with no opinion about frequency** — a preset block, a test, code that predates zones. Not a compatibility mode: the kernel has one path and this is what "the same everywhere" looks like in it.
  - **THE ZONE BOUNDARIES ARE FITTED TO THE VOICE NOW (`FIT TO VOICE`), AND THE SHIPPED SET TURNED OUT TO BE THE MALE REGION TABLE.** The shipped boundaries were placed "where the voice changes character", and checked against `MALE_REGIONS` that is literally what they are: 180 is `body_warmth`'s geometric centre (183.3) and 1100 is within an eighth of an octave of `lower_presence`'s bottom (1200) — and the 5000 that shipped before the three-way split was **exactly `upper_presence`'s top edge**. VoiceRx already measures what they stand in for — its tables MOVE with the voice, and `classifyVoice` interpolates between them continuously — so on a female narrator every boundary sits **0.26–0.47 octaves low** and her fundamental at ~220 Hz falls in z2 rather than z1: the zone whose whole purpose is the fundamental region does not contain her fundamental.
    - **THE UPPER BOUNDARIES ARE A RATIO, NOT A FREQUENCY.** Each is scaled by its own anchor's ratio against the male table, so **a male voice reproduces the shipped upper boundaries exactly** and nothing already listened to moves. Measured: male F0 110 → `60 / 200 / 1100`, female F0 210 → `100 / 280 / 1375`, F0 170 → `94 / 210 / 1137`. **The fundamental boundary is not one of them — see the Z2 bullet below.** No new constants — every number comes out of `regions.js`, and the calibrated set is read off `DEFAULT_RESONANCE_ZONES` rather than repeated, so the scaling cannot end up anchored to numbers the app no longer ships.
    - **THE SUB-FUNDAMENTAL REGION IS PARTITIONED OFF — one more zone than the shipped set, four against today's three.** Below the corner there is no voice but there is very often HVAC, traffic, handling and plosive thump, and while it shares a zone with the fundamental it is not separately controllable. It is not only shared settings: **the spread kernel reaches ±96 bins and runs BEFORE per-zone depth**, so a deep cut taken on a 45 Hz rumble smears up into the fundamental unless a boundary confines it. EQ is usually the better answer down there and this does not pretend otherwise — but not every file arrives high-passed.
    - **⚠ Z2'S TOP WAS SIZED BY SOMETHING THAT DOES NOT KNOW WHERE THE FUNDAMENTAL IS, and it is `min(2.5 × F0, mud's bottom edge)` now.** It was `body_warmth`'s geometric centre — a region-table anchor with no relationship to a harmonic series. Measured across F0 90–240 it contained the fundamental every time and **the second harmonic exactly never** (2F0 landed above the boundary at every F0 above 90), and the headroom above F0 collapsed as the voice rose: **0.71 octaves at F0 110, 0.42 at 150, 0.17 at 170, 0.04 at 240**. `HARMONIC_REACH = 2.5` rather than 2.0 so 2F0 sits inside with margin instead of on the 1/6-octave crossfade, where it would be split between two settings.
    - **⚠ THE CAP BINDS ON ALMOST EVERY REAL VOICE, so 2F0 IS NOT GUARANTEED.** `2.5 × F0` only comes in under mud's bottom edge below about **F0 80** (male table) or **F0 112** (female), so for a typical narrator Z2 ends exactly where mud begins — **200 Hz male, 280 Hz female**. At F0 110 the second harmonic is 220 and the boundary is 200, so it falls into Z3; reaching it would mean Z2 running to 275 and taking the bottom of mud with it. The reach is best-effort and the containment below is the guarantee — which is the trade that keeps Z3 meaning "mud, boxy, nasal".
    - **`MIN_F0_MARGIN = 1.2` OUTRANKS THE CAP, AND IT FIXES A ZONE THAT EXCLUDED ITS OWN FUNDAMENTAL.** `classifyVoice` saturates — every voice above F0 200 gets the female table — so a cap read off that table is CONSTANT while F0 keeps rising, and at F0 340 the old anchor put Z2's top at **251 Hz, below the speaker's fundamental**. Headroom above F0 is now **0.26–1.32 octaves** across the tracker's whole 70–400 Hz range, against 0.04–1.00 before. ⚠ Where the floor binds Z2 **does** cross into mud: intended precedence, since a zone that excludes the fundamental is broken and one that overlaps mud is merely wide. Swept every 5 Hz in the tests.
    - **⚠ SO THE PLACEMENT IS NOT ONE MECHANISM, IT IS TWO.** The corner and the fundamental top are **derived from the measured pitch**; the presence (and, if re-split, sibilance) boundaries are **scaled stock values**. The stock 180 is no longer used for anything. Recorded because "everything is a ratio against the male table" was true of the first version and is not true now.
    - **THE CORNER IS `rumbleCornerHz`, UNCHANGED AND NOT RE-DERIVED** — 0.75 × p25 F0 or 0.55 × median, whichever is lower, clamped to [40, 100] Hz. "Where this speaker's voice stops" has one definition in this codebase and two would eventually disagree. It is the one boundary that is **not** scaled, because it is a statement about the speaker rather than about a region table; pinned by a test that fails when a mutation scales it with the rest.
    - **ONE TRACKER, ONE GATE, ONE POPULATION.** `voiceProfile.js` runs VoiceRx's own `collectVoicedFrames` rather than a private F0 pass, so the pitch the zones are placed from is the same number VoiceRx classifies the voice with **by construction** rather than by two implementations agreeing. Two estimates differing by an octave-halving error would put regions and zones in different places on one spectrum with nothing on either panel saying so.
    - **THE PLACEMENT IS GEOMETRY-ONLY, and that is the honest claim.** Settings are carried over from whatever zone used to cover each new span — `splitZone`'s rule generalised to a re-partition — so on an untouched panel every zone still carries identical settings and **the curves are unchanged to under 1e-9** (not bit-identical: the extra boundary adds one more crossfade where equal values are blended by weights summing to 1 rather than assigned). It changes no sound. What it buys is the ability to make it change sound.
    - **⚠ THE SHIPPED ZONE SET IS NOT A FIXED LENGTH, and assuming it was cost this a silent failure.** It was three boundaries when the placement was written; the panel folded the upper-mid and air zones together and ships two, and a hard `length !== 3` guard turned that into `placeResonanceZones` returning null — FIT enabled, pressed, and doing nothing, with no error anywhere. The anchors are now read as "one per boundary, low to high", so re-splitting at 5 kHz brings `sibilance` back with no edit. A set LONGER than the anchor list is refused rather than half-scaled: moving the boundaries it recognised and passing the rest through is worse than refusing.
    - **⚠ IT IS NOT WIRED TO SELECTION CHANGES, unlike the soft clipper's ceiling presets.** A ceiling in dBFS is meaningless until placed against material, so it re-measures per region; a zone boundary describes the **speaker**, and re-placing it on every selection drag would move controls the user had set by hand. It is a button, pressed once.
    - **⚠ THE CORPUS CANNOT VALIDATE THIS.** Every real narrator clip on record here is male or near it, so the placement is a near-no-op on all of them — the desired property and also the limitation. Demonstrating it does anything at all needs a female narrator recording, and there isn't one in `data/corpus/`. Verified end to end on synthetic voices at F0 95 / 120 / 210 and in the real panel (F0 120 → Z1 `20–66 Hz`, Z2 `66–200 Hz`).
    - **⚠ A SILENTLY DISCARDED CLICK, FOUND BY RENDERING THE PANEL AND NOT BY READING IT.** FIT was enabled with no selection, `fitZonesToVoice` bailed on the missing region, and the press was accepted and thrown away — **the same failure the ceiling presets shipped once**, in the same panel. It now greys out and prints which of the three reasons applies (bypassed / measuring / no selection). A preset MEASURES THE SELECTED REGION, so the selection is its input, not incidental to it.
  - **Every gesture has a keyboard equivalent** (arrows select, shift-arrows move the boundary, Enter splits, Delete merges), because the only editor for a parameter living inside a canvas is otherwise the one control in this panel some people cannot use at all. **The arithmetic is `src/components/meters/resonanceZoneEdit.js`**, tested in `test/dsp/resonanceZones.test.js` — an axis mapping off by an octave, a boundary drag that lets two dividers cross, or a crossfade that is really a step all still look like a working zone editor.
  - **THE ZONES CANNOT BE PASSED TO THE KERNEL BY REFERENCE, and shipping the nodes that way took the whole display down once.** The param object crosses a structured clone twice — `postMessage` on every knob move and `processorOptions` on the offline render — and the panel holds them in a Vue ref, which hands out a reactive Proxy that `structuredClone` refuses outright. The throw landed on the first param push, so `pushAllParams` never finished: the meter loop never started, `setMonitorDelta` was never restored, and the symptom was **the spectrum plot and DELTA both dead** with nothing on screen about the feature. `copyZones` copies each field, the same thing `manualEq` does with its bands. Pinned against a genuinely reactive array, populated and empty.
  - **A panel showing effective values instead of stored ones lies twice.** `zoneSettings` reports a disabled zone as depth 0 — right for the kernel, wrong for a knob, because switching a zone off would rewrite the number the user had set and switching it back on would look like the panel invented one. Caught twice, in two different components; the controls read stored values and take only `enabled` from `zoneSettings`.
  - **The display got the height all of this paid for: the plot base is 208 px** (140 before zones), the level meters 92, and the global knob row is timing and output only — Attack, Release, Max Cut, Mix, Trim. **Then the controls gave the display 72 px of HEIGHT and the plot base went to 280 px.** Four things paid for it, each measured rather than trimmed by eye. **The input meter is gone** — two meters answer "how much did this change the level", and an effect that cuts a few narrow bands always answers "barely", so the pair spent width to show two columns at the same height. **The output meter moved beside the plot**: a vertical meter is 54 px of scale and labels around whatever bar it is given, so in a row of knobs it was the tallest thing there and set the row height for everything else; alongside the display it gets the plot's full height for free and costs no row at all. **Max Cut and Trim became fields rather than dials** (`DeviceField.vue`) — a knob costs ~70 px of height to express one number and earns it when the number is swept by ear, where a ceiling and an output trim are set once and read often; soothe puts its own max cut and wet trim in the same shape. **And the protection button's caption became conditional**, which is what let it shrink from 186 px and two lines to a lamp: the sentence was there because this is the one control that can quietly wreck the material and a tooltip is invisible to whoever has not already decided to hover — but that argument only ever applied to the dangerous state. "Preserves harmonic frequencies" explains a setting that needs no explaining, so the caption now appears only when protection is OFF, in amber, and the safe state is a lamp. The knee, protection and pitch-range controls share one 26 px line, up from 60.
  - **`DeviceField` is a drag AND a text field, and the gesture decides which** — a press that moves is a drag, a press that does not focuses the box and selects it. That way it is a knob for someone tuning by ear and a number for someone entering a spec, with no modifier and no second control. Arrows step ONE step, ten with Shift; the other way round jumped a 0.5 dB trim by 5 dB on the first press, which reads as the key having done something else entirely.

- **FOCUS — THE SHIPPING TARGETING MODEL (`src/audio/resonanceFocus.js`). Zones are what it replaced, still reachable with `?resoTargeting=zones` or the localStorage key.** The flag survives the promotion rather than being deleted with the loser, for the reason `voicerxBaseline` keeps its: the decision rested on working a file in one model and then the other, and that is the only way back to the comparison — or to a patch built under zones — without a rebuild. **⚠ THE "NOT SHIPPED" BADGE MOVED TO THE OTHER MODEL**: an override is a thing you forget you turned on, so the one that is not the default is the one that announces itself, and it is now zones. Zones give a straightforward mental model — select a zone, set its parameters — and are unwieldy in use: the whole spectrum has to be partitioned and every partition tuned before the panel means anything, contiguous zones can differ abruptly, and a resonance spanning a boundary is half treated. Focus replaces the partition with **one global detector plus a sparse overlay of nodes that BIAS THE THRESHOLD**, `selectivity[k] = clamp(global.selectivity − bias(f_k))`, where `bias` is a sum of Gaussians in log frequency. **Not shipped, not listened to** — the flag exists because no corpus can say which model a person can think in.
  - **THE OFFSET IS THE WHOLE ARGUMENT, AND IT ANSWERS "OVERRIDE OR ADDITIVE?" BY MAKING THE QUESTION UNASKABLE.** A zone's settings are ABSOLUTE, so there is no "no opinion" value: a zone carrying selectivity 20 is not saying "leave this alone", it is saying twenty, and it says it whether or not anyone chose it. That is why the whole spectrum must be set up. An offset has a true zero, so an untouched spectrum is genuinely untouched and the default panel is just the global knobs. And a node carrying `−8 dB` cannot be read as an override of `20` — they are visibly different quantities. The panel prints the sum (`THRESH 6.9 = 20 − 13.1`) at the node's own frequency, so the rule is on screen rather than in a tooltip.
  - **⚠ THE SIGN IS THE OPPOSITE OF THE ARITHMETIC AND IT IS ASSERTED DIRECTLY.** Selectivity is a threshold and runs backwards — higher means less is cut — so an amount stated the way a person thinks about it ("work harder here") must be SUBTRACTED. Backwards, every knob still turns and every curve still draws and the control does the reverse of its label; nothing downstream catches it. `±18 dB` is derived rather than chosen: it is exactly what one node needs to reach either end of the selectivity range from the stock 20, so "work as hard as you can" and "leave this completely alone" are both sayable and nothing past it does anything.
  - **A NODE BIASES ONLY THE THRESHOLD, and that is what keeps it to three numbers.** Reduction is proportional to excess over threshold, so lowering it in a band catches resonances that were being missed AND deepens the cuts already landing — one number covers "work harder here" monotonically. A node with five fields is a zone with extra steps.
  - **⚠ WHAT IT GIVES UP, MEASURED AS A DESIGN COST RATHER THAN HIDDEN: A PER-BAND CEILING.** A bias cannot express "at most 6 dB here", and the honest ceiling differs by band — 12 dB in the low mids is fine, the same 12 dB on sibilance is a lisp. `maxCut` is global here. If listening misses it the answer is an optional fourth node field, not a return to absolute per-band values.
  - **SHARPNESS STAYS GLOBAL, and the conceptual and the mechanical reasons agree.** Sharpness says WHAT SHAPE counts as a resonance (a property of the detector); a node's **Width** says WHERE you are paying attention (a property of the map). Different axes, which is what stops the panel having to explain "node Q versus sharpness" — the question that sinks every node-style suppressor. It is also the kernel's `uniform` fast path: each distinct sharpness costs one more inverse FFT per frame, so one value means one envelope ALWAYS, and the bit-identical guarantee that zones hold only on an untouched panel holds here permanently. The label is **Width**, never Q, and it is drawn as a shaded span rather than a bell.
  - **HARMONIC PROTECTION BECOMES GLOBAL WITH A CEILING, losing nothing measured.** The per-zone flag existed because the mask blocks 67–88% of every octave — real protection where partials are widely spaced, a blanket veto where sibilance lives — so "protect the fundamental region, work freely above 5 kHz" was the setting the effect most wanted. That is a statement about a FREQUENCY, and one ceiling says it directly on every file, where a per-zone flag says it only if the zones happen to be well placed. Crossfaded over the same 1/6 octave a zone boundary uses, for the same reason.
  - **THE KERNEL DID NOT CHANGE — one dispatch line.** `buildResonanceFocusCurves` returns exactly the shape `buildResonanceZoneCurves` returns, because the detector loop, the envelope groups, the mask and the ceiling all read per-bin arrays and none of them knows which model drew them. **A focus patch with no nodes is bit-identical to the stock zone patch**, curve for curve, so switching models on an untouched file changes nothing and an A/B is of the TARGETING rather than of two tunings (`RESONANCE_FOCUS_GLOBAL` is `ZONE_STOCK`, carried over unchanged and carrying its caveats with it).
  - **THE NODES LIVE IN THE PLOT, ON A CURVE FLOATING OVER THE SPECTRUM — THERE IS NO RAIL.** It shipped first as a separate 58 px strip under the display, with a 44 px plate row for the selected node's numbers, and both were rejected on sight: 102 px of instrumentation beside the picture it describes, when the thing it targets is *in* that picture. Two intermediate designs were drawn and also rejected for the same reason — an inset lane inside the plate, and the same lane plus tethers — because moving a rail indoors is still a rail. What ships is one curve over the material, its handles on it, and the selected node's three numbers on a pill at its own handle.
  - **⚠ THE HANDLES CANNOT RIDE THE THRESHOLD LINE, AND THAT IS MEASURED RATHER THAN ASSERTED.** The obvious reading of "put it over the spectrum" is to hang them on the threshold staircase, since that is the line a node actually biases. The spectrum band is 70 dB over ~139 px, so 1 dB is ~2 px, and a per-bin envelope swings tens of dB between a vowel and a pause: on a ±12 dB syllabic probe — conservative against real speech — **the threshold line at one node's frequency travels 43 px in two seconds and up to 7 px between consecutive frames**. That is the discarded Gaussian nodes' "impossible to aim" report in numbers, and it is why the curve keeps the threshold's PLACE and not its MOTION — a static datum, with nothing moving unless a knob does.
  - **⚠ IT RUNS THE FULL WIDTH, CONTINUOUSLY — AND THE ARGUMENT AGAINST THAT WAS OVERRULED BY LOOKING AT IT.** The argument was real: a bias is flat almost everywhere, so an edge-to-edge stroke paints a full-width horizontal line, and a full-width horizontal line is a rail. It shipped broken at **0.3 dB** on that reasoning, the same figure the reduction trace uses. Rejected on sight — over the spectrum, with no plate, no band and no reserved row, a full-width line reads as a floating line ON the display rather than as an independent display area. **Being technically a rail is not the same as reading as one**, and only rendering it settles which. What the break cost was continuity: the curve appeared and vanished as a node was dragged past the threshold, and with several nodes it broke into pieces that looked like separate objects rather than one adjustable line. `BIAS_VISIBLE_DB` and `biasRuns` are deleted rather than left unused.
  - **⚠ AND THE BREAK WAS NOT ASKED FOR — it was substituted for a decision that had already been made.** The choice between the treatments was explicitly "technically still a rail, but it reads as a floating line over the main display rather than an independent display area". Re-deciding that as a "refinement" is the failure worth recording here, not the pixels: a preference of mine dressed as an improvement to someone else's settled call.
  - **`FOCUS_DATUM_FRAC` AND `FOCUS_HALF_SPAN_FRAC` ARE FIXED BY A CONSTRAINT, NOT BY TASTE: the curve must not escape the spectrum band.** Above it is the reduction lane and below it the FOUND strip, both measuring something else, and a curve drawn over either is the two-lane confusion this plot was already undone for once. Datum at 0.22 of the band down from its top, full travel 0.20 either way, so the curve lives in [0.02, 0.42] of the band. At the shipping height that is **1.54 px/dB against the deleted rail's 1.61** — within 5%, so the drag feels the same after moving house.
  - **⚠ POSITIVE BIAS DRAWS DOWNWARD.** More cut lowers the threshold toward the material, and on this plot down IS toward the material — the spectrum is below and the reduction trace already hangs downward for "more". A curve rising for "more cut" would be the only thing on the plate running the other way, and nothing downstream would catch it. Pinned, along with the matching arrow-key sense.
  - **⚠ THE WHEEL BINDING WAS DEAD SINCE BEFORE ANY OF THIS — `@wheel.prevent="onWheel"` with no such function defined anywhere in the file.** Found while wiring the width gesture. **Two guesses about the failure mode were wrong before measuring it in a browser**: it does not throw, and Vue does not drop the binding either. It applies the modifier and calls nothing, so wheeling over the plot **silently swallowed the page scroll and did nothing with it** — in a window that already prints `MORE ↓` when it runs past the fold. The `.prevent` had to go as well as the missing handler, since a template modifier is applied before the handler runs and no early return can give the scroll back.
  - **⚠ DELETING THE RAIL DELETED THE ONLY ACCESSIBLE DESCRIPTION OF THE NODES.** The rail component carried its own `aria-label`; the plot's named the zones and the resonances and never mentioned a node. With the plate row gone too, a node's frequency, width and amount now exist **nowhere else on the panel**, so the plot's accessible name lists them and `FOCUS_HINT` replaces `ZONE_HINT` in that mode. Caught by driving the real component in a browser, not by reading it.
  - **⚠ THE TWO RESERVED BANDS ARE SWAPPED: FOUND AT THE TOP, REMOVED AT THE FLOOR.** Reading the plate top to bottom now runs cause, material, effect, and the material sits between the two things that describe it rather than under both. It also gives the focus curve clean air — its datum sits near the top of the spectrum band, which had it immediately under the reduction lane, the two busiest elements on the plate and one of them a control surface, in the same few dozen pixels. **It does not violate the recorded reason for the strip's old place**: that note is that the held shape needs "a baseline that cannot move", and the plate's top edge is as immovable as its floor; the separate note about a strip colliding with crossings is about an UNRESERVED row, and this is still a reserved band.
  - **⚠ THE PEAK HOLD WAS LEFT AT THE PLATE'S TOP EDGE BY THE SWAP, AND MY SWEEP FOR IT WAS THE WRONG SWEEP.** Everything else in the lane was offset by grepping for `reductionH.value`; the hold reads the local alias — `peakBins[d] * h` — so the grep walked straight past it and the trace went on being drawn from y = 0. It was reported as a stray trace left over from the old layout, which is exactly what it looked like. **⚠ It is NOT vestigial** — it is the reduction's own peak hold, the thing that makes an intermittent ring findable — so it was moved into the lane rather than deleted. A grep for one spelling of a quantity is not a sweep for the quantity.
  - **⚠ EVERYTHING THAT LIVES IN THE REDUCTION LANE HAD TO MOVE WITH IT — including `markAt`, which is the one that fails silently.** The rail, the trace, the peak hold, the grid horizontals, the GR numerals and the marks all offset by `reductionTop`; the hit test is the one that produces "dots that cannot be clicked where they are drawn", which this component's own notes call out and which no test would have caught. Verified in a browser by probing down the lane for the click that actually selects the deepest mark, rather than by re-reading the arithmetic.
  - **THE REMOVED LANE INKS THE COMPLEMENT — the lane is a mass and the cuts are bitten out of it.** Chosen by eye against the two alternatives (the old fill between rail and curve, and the silhouette mirrored to grow upward). The mirrored one was rejected on a stated ground rather than taste: **the focus curve two bands up already means "down is more cut"**, so a trace growing upward for the same idea would put two opposite conventions on one plate. **⚠ What the complement costs is that ink means something different here from everywhere else on the plate** — the focus curve's fill is the bias and the FOUND strip's fill is a crossing, both ACTIVITY, where this one is what SURVIVED. Anchoring the mass at the floor and fading it upward is what keeps that from reading as a measurement; **the case that settles it is the IDLE lane**, which under this scheme is a full slab, and reads as ground rather than as a bright block only because of that gradient. The worked patch cannot show that case, which is why it was rendered on its own.
  - **⚠ THE CURVE'S TWO AXIS LABELS SIT ON A BACKING, because the threshold staircase runs THROUGH them.** Both are at the left edge, which is exactly where the reference is lowest on speech, so the dotted line descends across "MORE CUT" and cuts the glyphs in half. The two are drawn by different functions and neither looks wrong on its own — only rendering it shows the collision.
  - **THE BANDS COLLAPSE WHEN THEIR OVERLAY IS OFF, so the spectrum takes the space back.** The plot tiles three bands — reduction 35%, FOUND 13%, spectrum the rest — and it tiled them at fixed fractions whatever was showing, so switching REMOVED off left a third of the plot empty and the spectrum no larger. Reported as the display feeling cramped, and it was: on a 280 px plot, turning both off hands the spectrum **128 px back**, nearly doubling it. A conditional fraction rather than a second set of constants — the trace, the marks, the GR scale, the strip and the focus curve's datum all read the same two numbers, so one change moves them together and there is no parallel "collapsed" geometry to drift.
  - **A NODE HAS A DELTA, AND IT IS THE ZONE DELTA'S INTENT RATHER THAN ITS TRANSFORM.** The zone version isolated a BAND — every other zone switched off — and a node is not a band, so it cannot be copied literally. What carries over is the question: a zone delta answered "what is being taken out HERE", and a node has a "here" of its own, its own influence. So the threshold is crossfaded between what the patch really does and OFF by the soloed node's own weight, `selectivity = effective·w + max·(1 − w)`. Inside its reach you hear exactly what the full patch does there; outside, nothing is touched. **It needs no special case for shape** — a shelf solos its whole shelf — **and none for a node at amount zero**, because the WEIGHT carries the region where the bias would not.
  - **⚠ ASKING IT OF A BYPASSED NODE IS NOT SILENCE, which is the one place it differs from the zone delta.** A bypassed ZONE removed nothing, so soloing it was honestly silent; a bypassed NODE only means "no opinion here", and the global detector is still working that region — so what comes out is what the region is losing anyway. That is the true answer to the question being asked, and the more useful one.
  - **⚠ IT IS THE MORE DANGEROUS OF THE PANEL'S TWO MONITORS, for the reason the zone delta was.** The delta monitor itself is expressible only inside the kernel; the ISOLATION it rides on is an ordinary parameter (`focus.solo`), so nothing about it would look wrong if it leaked into what Apply renders — it would simply write a one-node pass into the timeline. `liveFocus()` applies it on the way to the live kernel only and `currentParams()` never consults it, pinned by reading the source in `test/ui/resonanceFocusSolo.test.js`. The plot draws the veil over everything outside the soloed region, because a display that did not show it would disagree with the speakers.
  - **A NODE HAS A SHAPE NOW — BELL, LOW SHELF, HIGH SHELF — and a shelf says what no bell can at any width.** "Work harder on everything above 5 kHz" is a shelf; a wide bell aimed at the same place falls away on both sides and lifts the midrange on its way past. **⚠ A SHELF IS A WEIGHT, NOT A SECOND MECHANISM**: every shape returns a number in [0, 1] that the amount is multiplied by, so the sum, the clamp, the curve and the solo window are all shape-blind. `SHELF_K` is set so a shelf is at 5% half a span below its corner and 95% half a span above, which makes `spanOct` mean the same kind of thing on both shapes. An unrecognised shape falls back to a bell rather than producing a fourth behaviour, and the stock patch is unmoved by shapes existing.
  - **THE NODE CARD IS A FLOATING HTML PANEL ON THE PLOT, opened by clicking a node.** Frequency, width and amount as typeable fields, plus shape, delta, bypass and delete. **⚠ IT EXISTS BECAUSE WIDTH HAD ONLY A WHEEL**, which is a poor control on a trackpad and no control at all by keyboard or touch. HTML rather than canvas is the point — real inputs bring focus, selection, typing, tab order and a screen reader's understanding of a spin button for free. It floats and closes again rather than sitting under the plot, which is what stops the panel's chrome growing back. It is hosted INSIDE `ResonanceSpectrum` because it is placed from the node's pixel coordinates, and a card hosted by the panel would need the plot to publish its geometry — a second copy of the mapping, which this component has already recorded the cost of. **The canvas pill is suppressed while the card is open**, or the same three numbers are printed twice with the card over one of them.
  - **`DeviceField` WHEELS NOW, AND ITS FREQUENCY FIELDS ARE LOGARITHMIC — the second was the real defect.** The control was a drag or a typed number, which covers a mouse and a keyboard and leaves a trackpad with the worst of both. Adding the wheel exposed the larger fault: over 20 Hz–20 kHz the LINEAR drag is **133 Hz per pixel**, so one pixel at the bottom of the range jumps 200 Hz to 333, and a 1 Hz wheel notch does not move the readout at all — 3180 to 3181 still prints "3.18k". Both were true before anything wheeled; the field was fine for a ceiling in dB and quietly useless for a frequency. `log` maps drag, wheel and arrows through one 0..1 position, with a notch of **one semitone** — the same unit the plot's arrow keys move a node by. **The linear path is arithmetically identical**, so nothing that does not opt in moved by a bit.
  - **⚠ THE SOLO IS RECONCILED BY THE NODE'S `id`, NOT BY ITS INDEX.** Reported from use: deleting a node left the delta monitor on, auditioning whatever node had shifted into that slot — or nothing at all, with the panel still lit. Every edit replaces the array, so an index survives a deletion happily and silently means something else afterwards. `syncFocus` re-finds the id on every edit and clears the solo when it is gone, which covers deletion, reordering and replacement with one rule. **The reconcile lives there rather than in the gestures** because every route that can invalidate a solo — the card's DELETE, the plot's double-click, the keyboard's Delete — arrives through that one function, and a rule applied per gesture is a rule with a gesture missing from it.
  - **NODES ARE NUMBERED LEFT TO RIGHT, AND THE ARRAY IS STILL NOT SORTED.** They are stored in the order they were added, so the array index numbered them by AGE — the third node placed read "3 OF 4" wherever it sat, which is no help in finding it. ⚠ Sorting the array is the wrong fix: selection, solo and the drag in progress are all indices into it, and re-sorting on a frequency change would renumber them **under a drag**, which is the one moment an index has to hold still. So the order is a VIEW — `focusRanks` for what the card prints and the accessible name lists, `focusNeighbour` for what the arrow keys walk. Ties break on array position, or two nodes stacked at one frequency swap numbers on a repaint.
  - **THE NODE CARD SLIDES ALONG THE FOOT OF THE PLATE.** Docked centre it sits over the middle of the spectrum, which is where the voice is and where the node being edited most often is too — reported as the centre always being blocked. Dragging is the smallest fix that keeps the predictable row: it stays on the foot, and which part of the foot is the user's. **⚠ IT SLIDES FROM ITS LABEL ONLY**, marked with a `data-dock-grip` attribute that is the whole contract between the card (the panel's) and the track (the plot's); a card draggable from anywhere would fight every field and button on it, and the × in the same row is exactly what a whole-header grip would swallow. **⚠ The card's root had a bare `@pointerdown.stop`, which swallowed the grip entirely** — the dock's handler is on the card's PARENT, so stopping propagation at the card means the parent never hears the press. **⚠ And the clamp has to depend on something reactive**: it reads the DOM for the track and card widths, so without `width.value` in it the plot could be resized narrower and leave a pinned card hanging off the plate with no way back.
  - **THE THREE GLOBAL KNOBS SIT ON A PLATE, and the argument against one was wrong.** They were left unplated on the reasoning that a plate is what this panel uses to mean "one thing selected out of several", which the globals are not — true of the zone plate's PURPOSE and beside the point about its EFFECT. Without a background three knobs float in a flex-1 slot wider than they are, and centring them only moves the gap to both ends; reported as looking off-centre, which is what a group with no edges in a track it does not fill always looks like. Harmonic protection stays OUTSIDE the box: the plate is the detector, and protection is a statement about which frequencies to leave alone, which is targeting.
  - **⚠ MAX CUT LOSES ITS CONTROL, AND THAT IS THE SHIPPING PANEL'S OWN PRECEDENT.** Ten controls do not fit one 688 px row. The zone panel hit the identical wall — "collapsing them cost two settings... the SOFT/HARD knee switch and the per-zone Max Cut. Both remain parameters at their stock values; only the controls are gone." Same resolution here; `maxCut` is still in the patch and still honoured.
  - **Geometry is in `components/meters/resonanceFocusNodes.js` rather than the component**, per the same rule as the zone editor: a node editor whose frequency mapping is off by an octave still looks like a working one. **⚠ Drawing and hit testing share ONE scope** (`focusScopeNow`), because this panel already records that the hit test is the half that fails silently — as handles that cannot be clicked where they are drawn.
  - **⚠ EVERY LAYOUT FAULT IN THIS FEATURE WAS FOUND BY RENDERING IT, NEVER BY READING IT — the lesson this file already records for the soft clipper faceplate, repeated three times over.** The knob labels **overlapped their neighbours** ("RELEASETHRESHOLD") because the block used 58 px knobs where the shipping zone panel uses **76**; the rail's full-height octave gridlines made the strip read as a **table with headers**; the detector row **overflowed by about 56 px**; and once the rail was deleted, the harmonic ceiling's `format-value` referred to a helper that had been removed with it, which a Vue warning surfaced only under a real render. Running the shipping panel as the control is what settled that the first was mine rather than pre-existing.
  - **⚠ THE LABELS ARE THE SHIPPING PANEL'S WORDS — Threshold / Sharp / Depth.** An A/B between two targeting models must not also be an A/B between two vocabularies. The rail says **MORE CUT / LESS CUT** rather than MORE / LESS, because a bare direction on a strip biasing a THRESHOLD is ambiguous in the one place it matters: more threshold is less cut.
  - **⚠ THE PLOT DERIVED ITS THRESHOLD FROM THE ZONES, AND UNDER FOCUS IT IS GIVEN NONE — ONE LINE, TWO REPORTED FAULTS.** The plot adds the detection threshold to the kernel's reference ITSELF, so the dotted line tracks the knob on the frame it is turned rather than a frame later; it read that offset through `zoneSettingsAt(props.zones, hz)`, which with an empty array falls through to the stock constant. `threshold[]` froze at 20 — and that one array feeds both the dotted staircase AND `findExceedanceRuns` plus the FOUND trace. So the line stopped following the Threshold knob and the nodes, **and the display went on reporting crossings against 20 with the knob wound fully off**, finding resonances the kernel had stopped touching. Fixed with a `selectivityFn` prop, defaulting to null so the zone path is untouched by construction.
  - **⚠ EVERY ARITHMETIC TEST PASSED THROUGHOUT, BECAUSE THE ARITHMETIC WAS NEVER WRONG — the panel simply was not handing the function to the plot.** `focusThresholdFn` agrees with the kernel's per-bin curve to 1e-9 at every bin, and would have done so while the display was visibly lying. The guard that catches it is a WIRING test (`test/ui/resonanceFocusThreshold.test.js`), reading the source the way `resonanceZoneDelta.test.js` does for a guarantee that cannot be reached under node: it fails when the prop is unwired from the panel and when the plot reverts to the zone lookup. **A correct function nobody calls is the failure mode a unit test cannot see.**
  - **The threshold function normalises ONCE, and that is not a micro-optimisation.** It is called per display bin per animation frame — 192 x 60 — and `focusSelectivityAt` normalises the globals and every node per call, so the obvious wiring allocates an object per node per bin per frame to redraw a curve that only changes when a knob moves. `focusThresholdFn(focus)` hoists it; the panel builds it in a `computed`.
  - **⚠ TWO TRAPS THIS CODEBASE HAS ALREADY PAID FOR, both re-armed here and pinned.** `focus` is **present and null** in `RESONANCE_DEFAULTS` rather than absent, because `setParam` guards with `name in params` and a missing key is not rejected but SILENTLY DROPPED — how the soft clipper's drive ratios shipped as a dead control for a whole listening session. And the patch is **copied field by field** by `copyFocus`, because it crosses a structured clone twice and the panel holds it in a Vue ref: zones shipped without that once and the throw killed the meter loop, the display and DELTA with nothing on screen about it.
  - **⚠ A VACUOUS TEST, CAUGHT BY MUTATION AND WORTH RECORDING.** `ResonanceKernel`'s constructor takes ONLY a sample rate; params go through `setParams`. The first kernel test passed them to the constructor, where they were ignored, so both kernels ran the defaults — it passed under every mutation it existed to catch, including deleting the dispatch outright. Five mutations of the curve builder and six of the rail geometry are now caught; **one rail mutation survived and exposed a real gap** — the width wheel was checked at a single starting span of 1 octave, where a ×1.12 ratio and a +0.12 step land on the same number.
- **⚠ RESOTAME'S COST IS BURSTY, AND THE AVERAGE HIDES IT — STILL OPEN FOR THE FULL-RANGE STAGE; SOLVED FOR A BAND-LIMITED ONE (see the `frameSize` bullet below, where hop 128 removes the burst by construction).** Per-plugin throughput on 20 s of mono speech-like audio at 44.1 kHz (node 22, best of 5, each plugin's own offline kernel): resonance **1174 ms, 17x realtime**, against manual EQ 148 ms / 135x, FET Punch 268 / 75x, soft clipper 282 / 71x, OptoSmooth 298 / 67x, Scheps 327 / 61x — and tube saturation 705 / 28x. ⚠ **An earlier version of this bullet recorded tube saturation at 1387 ms / 14x and called it the more expensive of the two. That figure was a denormal stall, since fixed — see the tube saturation bullet below; resonance is the most expensive plugin shipped, and by a wider margin now.** 5.9% of one core for a live mono instance is comfortable. **The distribution is the problem.** Hop is 512, so three 128-sample quanta in four do nothing and the fourth does the entire frame: **median 0.001 ms, p90 0.647, p99 0.792, max 1.617 ms against a 2.90 ms quantum deadline — 56% of it, from ONE mono instance, in node.** A browser worklet is slower and shares the thread with every other effect in the chain, so this is the number that bites once resonance is stacked with a couple of compressors and the clipper. OptoSmooth's worst quantum is 0.485 ms (17%) for comparison.
  - **Where it goes**, CPU profile, kernel time only: inverse FFT ~31%, F0 `estimate` ~22%, `_analyzeFrame` ~20%, `_peakEnvelope` ~9%, forward FFT ~8%, `_snapshotDisplay` **0.8%** — so the live metering is genuinely free, as its own comment claims. Detection against synthesis splits **63 / 37**, derived from the stereo run: stereo is 1534 ms against mono's 1123, and the second channel adds only resynthesis, so synthesis is ~411 ms of the mono total.
  - **⚠ THE COST IS FLAT IN EVERYTHING THE USER CAN SET.** Zone count, distinct sharpness values, harmonic protection on or off, **and every zone disabled** all land within noise of stock (1105–1123 ms). A patch with the whole effect switched off at the zones still pays for the STFT, the F0 tracker and the envelope. If per-zone bypass is ever expected to buy CPU back, it does not. `refMode: 'cepstral'` costs ~9% more than the shipped peak reference (1226 vs 1123 ms) — the extra inverse transform, as expected. The F0 tracker's 22% is not removable by switching protection off, either: under the peak reference it sets the max-filter spacing, so it runs even though `protect` now defaults off.
  - **WHY IT CANNOT SIMPLY BE SPREAD, and this is the part to read before attempting it.** At boundary N the analysis reads frame N and modifies frame N's spectrum before the inverse transform, in the same quantum. Nothing moves off that quantum for free. Three routes, each paying somewhere different: **(a) defer detection one hop** — apply frame N−1's gain at boundary N and slice frame N's analysis across the four quanta that follow; latency unchanged, moves ~63% of the burst, costs an 11.6 ms stale control signal (~4% of the 300 ms default attack) and is therefore NOT bit-identical, so it needs measuring on real material first. **(b) pipeline the whole frame** behind a deeper output FIFO — moves 100%, output bit-identical after realignment, costs **512 samples of latency, 2048 → 2560 (46.4 → 58.0 ms)**, a 25% rise on the one number that already makes this plugin an outlier. **(c) lower the total instead of redistributing it** — the F0 tracker every hop for a quantity that barely moves in 11.6 ms is the obvious candidate, and the inverse FFT is the largest single line.
  - **⚠ LATENCY IS THE REAL OUTLIER, SEPARATELY FROM LOAD: 2048 samples, 46.4 ms.** The frame *is* the latency, so no setting makes it cheaper. Against 50 samples (1.1 ms) for the compressors and the soft clipper at CLIP, 62 (1.4 ms) for EQ and tube saturation, and 226 (5.1 ms) for the clipper at LIMIT — 40x the shift anything else in the chain imposes, and into the range where it is perceptible against unprocessed monitoring. The offline apply path compensates; the preview does not.
  - **⚠ MEASURED ON SYNTHETIC SPEECH — there is no corpus in `data/corpus/` in this environment.** The ratios between plugins should hold, since every row ran on the same signal, but re-run it on real narration before treating any absolute figure as settled.
- **THE KERNEL TAKES A `frameSize` OPTION NOW, AND A SHORT FRAME IS A BAND-LIMITED INSTANCE RATHER THAN A CHEAPER FULL-RANGE ONE.** Built for a six-stage vocal chain (EQ → FET Punch → Scheps → OptoSmooth → soft clipper → a resonance stage aimed at 5–12 kHz harshness and sibilance), where the shipping stage does not fit: measured on 20 s of mono at 44.1 kHz in 128-sample quanta, the whole chain runs **7.5x realtime on average and lands a 4.088 ms worst quantum against a 2.90 ms deadline — 141% of it**, in node, before any browser overhead. The average hides it completely. With the resonance stage at frame 512 the same chain is **10.5x realtime with a 1.049 ms worst quantum, 36% of the deadline**. Reached through the constructor's `options`, the same arrangement `bandSplitLimiter.js` uses and for the same reason — a frame size that changes the stage's latency has no business one message away from the timeline. **Built, measured, tested, and NOT wired to any panel.**
  - **THE STAGE ITSELF GOES 1387 → 543 ms, 14.4x → 36.8x REALTIME, and its worst quantum 4.470 → 0.448 ms.** Two independent effects, and the second is the one that makes it usable in a chain. Cost falls because the F0 tracker is skipped (below) — the frame alone is worth only about 17%, since frame work scales roughly N log N while frames arrive 4x more often. What transforms the distribution is that **hop 128 IS the quantum**: every quantum does exactly one frame, so the burst documented above disappears by construction rather than being spread. ⚠ **That is the whole reason 512 and not 1024**: at hop 256 the frame straddles quanta and the worst case measured 0.991 ms in one run and 4.750 in another. The hop must equal the quantum.
  - **IT DOES THE JOB AS WELL AS THE SHIPPING FRAME, which is the claim the option rests on.** A planted 7.5 kHz ring in sibilant speech, dB removed at 2048 / 1024 / 512: **−22.49 / −22.74 / −22.87** on the ring, with 200 Hz–4 kHz at −0.03 / 0.00 / 0.00 and 12–20 kHz at 0.04 / −0.00 / 0.00. Equally deep, equally selective. The 2048 frame exists for the LOW end — resolving a 70–100 Hz fundamental takes a long frame — and a stage pointed at 5–12 kHz has no such requirement: at 44.1 kHz a 512-point frame is 86 Hz per bin, far finer than any sibilance feature.
  - **`pitchTrackable` IS A CORRECTNESS GATE FIRST AND A SAVING SECOND.** Autocorrelation cannot see a period longer than half the frame, so the F0 tracker is skipped entirely when the frame cannot cover the pitch range asked for. The failure it prevents is not silence: the tracker would lock onto whatever partial fell inside its remaining window, and a harmonic mask built from that comb protects the wrong bins. That it also removes **~21% of kernel time** — measured, the largest single line after the transforms — is a consequence, not the motive.
  - **⚠ WHAT THE TRACKER IS ACTUALLY FOR ON THE SHIPPING PATH IS THE ENVELOPE'S WINDOW GEOMETRY, NOT THE MASK.** Traced: F0 has three consumers, and under the shipped `refMode: 'peak'` with protection off only one is live. The harmonic mask is gated on `anyProtect && pitched`, so it is idle by default. `lifterCeiling` (from `medianF0`) is read only inside `_cepstralEnvelopeBlended`, so on the peak path it is computed every frame and never used — dead work, but per-frame rather than per-bin and far below noise. The live consumer is `_peakEnvelope`, which uses F0 twice: as the max filter's half-width (`ceil(f0 / binWidth)`, capped) and as the floor on the geometric averaging window (`PEAK_REF_FLOOR_FACTOR * f0 / binWidth`). It is a **spacing to step over, not a pitch to be accurate about**, exactly as that function's comment says.
  - **SO IT CANNOT BE DROPPED FROM THE FULL-RANGE STAGE, AND THE COST OF DROPPING IT IS BROAD OVER-CUTTING ON LOW VOICES.** Measured by replacing the tracked spacing with the constant `PEAK_FALLBACK_F0_HZ` (150) and planting a real peaking resonance (+12 dB) on synthetic voices of different pitch, stock zones at selectivity 12. dB removed at the resonance, tracked against fixed, with the drift of the whole 200 Hz–4 kHz voice band beside it: **F0 90 / 250 Hz → −0.10 vs −1.31, voice −0.15 vs −0.99**; F0 90 / 400 Hz → 0.04 vs 0.04; F0 130 / 350 Hz → 0.00 vs −0.01; F0 200 / 500 Hz → 0.05 vs 0.05; F0 300 / 700 Hz → 0.06 vs 0.06; F0 130 / 3 kHz → −2.83 vs −2.67. **One row discriminates and it is the one the design predicts**: at F0 90 a 150 Hz spacing makes the max filter wider than the real harmonic spacing, the reference sits too high, and the stage takes **1 dB off the entire voice band** rather than finding the resonance. That is not better detection, it is attenuation.
  - **WHICH IS ALSO THE EVIDENCE THAT SKIPPING IT ABOVE 5 kHz IS RIGHT RATHER THAN MERELY CHEAP.** The same table shows the tracker's influence already down to **0.15 dB at 3 kHz** and nil at every pitch of 130 and above. A window that spans one harmonic spacing is a large number of bins at 100 Hz and a rounding error at 7 kHz, so a band-limited HF instance loses nothing measurable by falling back to the constant — which is the path an unpitched frame takes on the shipping configuration anyway. ⚠ **Synthetic voices, one probe design**; the ranking is clear but the 1 dB figure is not a calibration.
  - **⚠ THE CLIFF IS AT THE SHIPPING FRAME AND IS SHARPER THAN IT LOOKS.** Pitch floors at 44.1 kHz are **43.1 / 86.1 / 172.3 / 344.5 Hz** for 2048 / 1024 / 512 / 256, so **only the shipping frame reaches the 70 Hz the mask asks for** — halving the frame once already forfeits harmonic protection. There is no middle setting that keeps it and costs less. Irrelevant at 5–12 kHz, where protection is off by default under the peak reference anyway, and decisive for anything full-range. A caller that narrows the search to a range the frame does cover gets tracking back, which is what the gate tests against.
  - **THE SHIPPING PATH CANNOT MOVE — verified sample for sample.** Default, explicit 2048, cepstral, mix/trim and protection-on all render **bit-identically** to the build before the option existed. An unrecognised frame falls back to 2048 rather than producing a third behaviour, the rule `SoftClipperKernel`'s `oversample` already follows.
  - **⚠ LATENCY IS PER-INSTANCE NOW (`resonanceLatencySamples`), AND `RESONANCE_LATENCY_SAMPLES` IS ONLY RIGHT FOR THE SHIPPING FRAME.** `processResonanceBuffer` takes the option and reports the instance's own figure; `applyResonanceRegion` still passes the constant, which is correct today because nothing sets a frame — and is exactly the trap the soft clipper's apply path fell into once, trimming 50 samples off a 226-sample render. Anything wiring a short frame must carry the latency with it. Pinned by a test that finds where an impulse actually lands rather than trusting the getter.
  - **⚠ SYNTHETIC MATERIAL, node rather than a browser worklet, one machine.** The ratios should hold — every row ran on the same signal — but the chain's real headroom wants confirming in the app before anyone ships a six-stage preset on it.
- **TUBE SATURATION STALLED ON DENORMALS — IT COST 2.26x MORE ON MATERIAL CONTAINING DIGITAL SILENCE, AND THIS APP CREATES DIGITAL SILENCE. FIXED.** Same 20 s of speech-like audio, the only difference a **−160 dBFS dither** filling the gaps: tube saturation **1596 → 705 ms**, against manual EQ 194 → 186, OptoSmooth 428 → 420 and resonance 1685 → 1699. Nothing else in the chain moves; this plugin more than doubles. **Measured mechanism, not inferred:** after signal stops, the base-rate band-split biquads decay exponentially and **80.5% of the low band's samples in a silent tail are subnormal floats** — and every one of them is then fed through 62 FIR taps, three times over, on the up path. Subnormal arithmetic drops to microcode. In the CPU profile `up` falls from **62% of kernel time to 33%** once the denormals are gone. ⚠ **It is reachable in production rather than only in a probe**: digital zero is a product feature here — `SilenceSegment`, the silence operation, and anything cut or padded put exact zeros into the timeline.
  - **⚠ THIS INVALIDATED A FIGURE RECORDED IN THIS FILE.** The resonance perf bullet above first had tube saturation at **1387 ms / 14x** and called it the more expensive of the two plugins. That was the stall, because the synthetic probe hard-gates its pauses. Clean it is **705 ms / 28x against resonance's 1685 / 12x** — comfortably the cheaper. **A gated synthetic probe measures denormal behaviour whether or not that is the question**, and every plugin timed on one wants re-checking against a dithered copy.
  - **THE OVERSAMPLING IS THE SMALLER HALF, AND IT IS THE BAND COUNT RATHER THAN THE OVERSAMPLING.** It shares `TRANSPARENT_2X` with manual EQ — same 125 taps, same 62-sample latency — but EQ runs ONE upsampler and this runs **three**, one per band, because each band has to meet its own transfer curve at the high rate. Measured in isolation over 20 s: **1 up 128 ms, 3 up 383, 3 up + 1 down 460**, against the 4x compressor profile's 1 up + 1 down at 207. So the "2x" plugin does about **twice the resampling arithmetic of the 4x compressors** — 3×62 = 186 multiply-adds per input sample against their 62 — purely from the band count. `applyTransfer` runs three times per high-rate sample too, at 28% of clean kernel time.
  - **THE FIX IS A BLOCK-RATE STATE FLUSH IN `BiquadCascade.process` (`DENORMAL_FLOOR`), AND IT IS WORTH 2.28x ON THE PLUGIN.** Tube saturation on gated material goes **1596 → 699 ms, 12.5x → 28.6x realtime**, and the gap to the dithered control closes from 2.26x to **1.02x** — the signal-dependence is gone rather than reduced. Nothing else moved (resonance 1685 → 1733, OptoSmooth 405 → 405, manual EQ 182 → 184, all inside run-to-run noise).
  - **IT ALSO REMOVED A BURST NOBODY HAD ATTRIBUTED.** Per 128-sample quantum on gated speech: **p99 1.265 → 0.201 ms, max 1.480 → 0.537**. All three probe signals now cost the same to a percent (697 / 692 / 692 ms for gated speech, steady noise and silence), where before they ran 1551 / 707 / 691. The plugin's cost is signal-independent again, which is what a per-sample nonlinearity's should have been all along.
  - **ONCE PER BLOCK, NOT PER SAMPLE, AND THAT IS ENOUGH BY CONSTRUCTION.** The subnormal range spans some fifteen decades, which an exponential decay takes far more than one 128-sample block to cross, so a block-rate check catches the state on its way down and zeros it before it can matter — `sectionCount` comparisons per block against two per sample. Measured cost on the plugins that never had the problem: none detectable.
  - **⚠ THE STATED REASON FOR THE `&&` WAS WRONG, AND MUTATION TESTING IS WHAT CAUGHT IT.** The comment first argued that clearing one half of the state while the other still held level would truncate a decaying tail. It would not: real second-order state decays through the floor in both halves together, and `||` is **bit-identical to `&&` on every second-order section**, resonant ones included — the mutation passed all five original tests. What the guard is actually for is a **first-order section expressed as a biquad** (b2 = a2 = 0), where `z2` is permanently exactly zero and `z1` carries everything: under `||` the flush fires every block and clears a live filter. `test/dsp/biquadDenormal.test.js` pins it, and it is the only one of the six that can tell the two guards apart. ⚠ It guards the **primitive**, not a caller that exists today — the shipped first-order-shaped sections are pass-throughs, whose state is zero anyway.
  - **⚠ THE THREE-BAND UPSAMPLING IS UNTOUCHED AND IS NOW THE WHOLE COST.** Splitting at the HIGH rate — one upsample, then the LP/HP at 2x — would cut the up path by two thirds, but the crossover biquads have to be redesigned at the doubled rate and the split stops being bit-identical to the base-rate one the Python defines. Worth roughly 40% of what is left, and not taken.
- **THE F0 TRACKER'S PARABOLIC INTERPOLATION WAS UNBOUNDED, and it reported pitches far outside the range it had been asked to search.** A parabola through three samples locates a peak lying *between* them, so an offset beyond half a sample is not an interpolation but a runaway — and when the correlation is flat or slightly concave the denominator goes to zero and it runs. Measured on 46 s of real narration inside a **70–400 Hz** search: **4.3% of pitched frames reported an F0 outside that range**, the highest at 5664 Hz and two of them **negative**; on the 40–1200 range, 6.8% with 60 negatives and a peak of 23881 Hz. Those estimates set the harmonic mask's comb spacing and the cepstral lifter's ceiling, so a frame with a nonsense F0 puts the mask on the wrong bins entirely. Clamping the offset to ±0.5 takes it to **0.5%, all within a hair of the limit** (403 Hz against a 400 Hz ceiling — the half-sample edge, which is real).
  - **CLAMPING THE RESULT INTO RANGE AS WELL WAS TRIED AND IS ACTIVELY HARMFUL.** It turns a nonsense estimate into a plausible one sitting exactly on the limit, so a run of garbage reads as a tight, coherent contour: `humDetect`'s concentration veto — whose whole job is to stop an autocorrelation lock on mains hum being mistaken for a voice — stopped firing, because every frame now agreed on 399 Hz. Bounding the offset is the fix; bounding the answer only hides what is left.
  - **A PEAK PINNED TO THE EDGE OF THE SEARCH WINDOW IS TRUSTED ONLY IF IT IS A GENUINE LOCAL MAXIMUM.** Pure 60 Hz hum has a period outside the voice range's lag window entirely, so the largest value *inside* the window sits on the boundary and is not a maximum of anything — the tracker reported a rock-steady 402.7 Hz on it. Rejecting every edge peak was tried first and is wrong in the obvious way: a 400 Hz source in a 70–400 search also pins to the edge, and a tracker that cannot report its own limit is broken. The correlation is computed at every lag and only the *search* is bounded, so the neighbours either side are available whether or not they are in range: a real peak has both lower.
  - **`test/dsp/f0.test.js`'s golden table diverges from the Python in exactly one place now**, and the comment says why: `saw65` used to report 113.82 Hz for a source below the 70 Hz floor and now reports no pitch, which is what is true. Every other value is bit-identical, including the genuine octave-halving at 440. **`server/scripts/estimate_f0_contour.py` still has the original and needs this ported.**
  - **Cost: 6% fewer pitched frames on real narration** — those fall through to the existing hold, so the mask keeps using the last confident pitch rather than a boundary artefact.
- **VoiceRx** — voice diagnosis (renamed from VoxDoc). Client port of Stage 3a's cepstral envelope and edge-anchored deviation detection, producing plain-language findings with measured centre frequency and Q, over a role-knob control surface. **Corrections are applied the moment analysis completes**, not offered for approval — the findings list is a set of live on/off switches with a per-row solo, so the first thing the user hears is the corrected version and switching any of it back off is one click. Nothing touches the file until Apply.
- **Spectral hole detection (VoiceRx only — client has diverged from the server here).** Edge-anchored baselines assume the context windows either side of a scan region are representative. A deep notch inside one — what a previously applied surgical EQ cut leaves behind — drags that anchor down, tips the chord, and makes ordinary spectrum on the far side of the region read as a large hump. A single hole corrupts the region *below* it and the region *above* it, producing a matched pair of phantom cuts, which iteration then drives to the caps. `src/audio/voicerx/holes.js` finds notches by greyscale morphological closing in log-frequency (exactly zero on any monotone slope, so spectral tilt cannot produce a false positive; `min` of the two shoulders, so a brick-wall edge cannot either). Hole bins are excluded from anchor medians and the context window widens past them; a region more than `MAX_HOLE_COVERAGE` inside a hole is reported `skipReason: 'spectral_hole'` and left uncorrected. Holes are surfaced as advisories (`buildAdvisories`) and hatched on the plot — **never auto-filled**. Note the reason: *not* that the band is empty (a notch attenuates, it does not delete — the reference clip still measures 23 dB of speech-above-floor at the bottom of a 17.6 dB hole, so this is **not** the `DEAD_REGION_DB` case and must not be argued as if it were), but that the boost needed exceeds anything the tool spends unasked per `MAX_TOTAL_CAP_FACTOR`, that the band's room tone rises with it, and that the tool cannot know whether the cut was deliberate. `server/scripts/corrective_eq.py` still has the original flaw and needs this ported.
- **THE SHIPPING BASELINE IS THE CHORD; the trend is wired, scored and not default.** The default went to the trend on corpus evidence and came back on listening evidence, and both moves were right on what they had. `analyzeVoiceRx` defaults to `{ baseline: 'chord' }`; the trend is `{ baseline: 'trend' }` and is scored as **`v1trend`**. Harness names track the default, so **`current` is the chord**. `robustTrend` lives in `voicerx/trend.js` (promoted out of `v2/`, and it stays there — shipping code should not import from a directory documented as unwired, and the trend is one flag away from shipping). **To A/B by ear**, `?voicerxBaseline=trend` or `localStorage.setItem('voicerxBaseline','trend')` (`src/audio/voicerx/baselineOverride.js`); an amber badge shows whenever any override is active. Cost of the trend on the live path is 4% (392 ms vs 376 ms on a 4 s selection).
- **WHY THE CHORD WON, AND WHAT IT DOES NOT SETTLE.** The two make opposite errors and the corpus can only see one of them. The trend is better on every countable measure against 13 finished masters — invented bands 89→48, invented gain 289.4→132.0 dB, bands on F0 1→0, convergence residual 0.11→0.00. But those files needed *nothing*, which is not the input this tool receives, so the corpus measures "did it damage good audio" and is silent on "did it find the problem a person can hear". Listening across several files preferred the chord, specifically **its two distinct low-mid cuts over the trend's merged single one**. When a countable proxy and a direct observation disagree about the thing the proxy stands in for, the observation wins. **The trend's advantage remains real and unaddressed**; the two things standing between it and shipping are the low-frequency blind spot and the band merge, both measured and both open.
- **RUMBLE IS ITS OWN HEURISTIC, outside the region/deviation structure** (`src/audio/voicerx/rumble.js`). Reported from use: VoiceRx almost never cuts the low end. It doesn't, and `sub_bass` fails there **four ways at once** — the analysed span starts at 60 Hz, exactly its scan floor, so its left context window is off the end of the spectrum; at `N_FFT` 4096 that scan is **6.5 FFT bins** wide and its context 1.3 (against `nasal`'s 51); it carries the **highest threshold in the table** at 4.0 dB; and real rumble is mostly **below 60 Hz**, which the envelope never looks at. Measured: a +20 dB resonance at 90 Hz moves its deviation 1.12 → 2.83 dB and never fires; +20 dB at 40 Hz moves it **0.06 dB**. No threshold tuning fixes a measurement taken from six bins with one anchor. **Note the same structural flaw at the other end** — `REGION_SPAN_HZ` is exactly the union of the scan ranges with no margin, so `air` has no right anchor either, and that is the region whose +6 dB boosts at 14.8–16 kHz the slope guard had to suppress. One cause, opposite symptoms.
- **How the rumble heuristic works, and what it rests on.** Below F0 there cannot be voice — physics, not a comparison — so it asks a different question entirely and never touches the cepstral envelope. **Corner is prophylactic, depth is measured.** The corner is `clamp(min(0.75 × p25F0, 0.55 × medianF0), 40, 100)`; *not* a low percentile of F0, which is the obvious choice and is wrong — the tracker's search floor is 70 Hz and octave-halving errors pile against it (reference clip: p1 71, p5 76, p10 84, p25 107, median 138, so p5 reports the floor rather than the speaker). Depth comes from the **tilt of the spectrum below the corner**: a clean recording falls away toward DC because nothing is down there, rumble is energy piled at the bottom and flattens it. An absolute energy ratio was tried first and fails — 20 dB of rumble moved it 5.5 dB, and a 90 Hz resonance *above* the corner moved it the same way. Tilt on the reference clip: clean −14.7, +6 dB rumble −11.1, +12 −7.4, +20 −3.2, and a 90 Hz peak −20.3 (correctly ignored). Gain is the excess over a clean tilt, capped at 12 dB, suppressed below 1 dB. It reads the **whole selection including pauses** — HVAC does not stop when the narrator does. `sub_bass` is dropped from the correction set (`skipReason: 'rumble_heuristic'`) so two mechanisms cannot both place a shelf down there. **All three detector baselines are bit-identical after this** — independent confirmation that `sub_bass` never contributed a band.
- **THE RUMBLE MEASUREMENT HAS ITS OWN 16384-SAMPLE WINDOW, and running it on the region machinery's 2048 was a defect with two symptoms** — both found by pointing it at real recordings for the first time. **(1) It returned null, producing no rumble finding at all, on low corners.** The tilt bands are fractions of the corner, so at 2048 they held one or two bins, and below two bins `bandLevelDb` bailed and took `analyzeRumble` with it. Swept 40–100 Hz: at **48 kHz every corner below 75 failed**; at 44.1 kHz every corner below 65 failed, and 75 failed while 70 and 80 passed — bin-alignment luck. A clean synthetic voice at F0 90 returned null outright, so **deep-voiced narrators got no rumble analysis and nothing said so**. That is the same too-few-bins failure this heuristic was written to *replace* in `sub_bass`, whose 6.5 bins its own header criticises. **(2) Leakage worth 8 dB and a sign.** At 48 kHz a 2048 frame gives 23.4 Hz resolution and a ~94 Hz Hann mainlobe, so the whole 20–100 Hz region sat inside one mainlobe and the HIGH band, nearest F0, caught the most — every tilt read steeper than it was. Three real narrators at frames 2048 / 8192 / 32768: **−3.28 → +4.47 → +5.00** (sign flips; that file's spectrum genuinely *rises* toward DC), −3.43 → −3.87 → −3.90, −9.57 → −8.23 → −8.35. **Measured cost: 544 ms → 307 ms** on a 35.5 s selection — the fix is 56% of the old price, because a 16384-point FFT every 4096 samples is less work than a 4096-point one every 512.
- **`CLEAN_TILT_DB` moved −14 → −5 with it, and the two are not separable.** Correcting the leakage shifts every tilt flatter, so the old value began offering **8.8 dB of cut on clean audio** the moment the window was fixed. **⚠ It is still not really a constant**: clean synthetic voices measure tilt −20.10 / −9.49 / −10.27 / −5.20 at F0 90 / 120 / 180 / 220 — a 15 dB spread across recordings with nothing wrong. Any single number therefore trades false positives against misses, and −5 is chosen as the **flattest clean reading**, so nothing measured as clean can be offered a cut. Swept: worst false positive 0.00 dB at −5, 0.80 (not reportable) at −6, 1.80 at −7, **8.80 at the old −14**; detection on −30 dBFS of synthetic rumble is 3.0 dB at −5. A knee, not a point on a slope. **The cost is misses, which is the right way round for a tool that runs unasked.**
- **On the three real files the fix changes the answer for the better:** −9.91 dB (40–60 Hz sits 7.9 dB under its own speech band — heavy rumble, correctly cut), −1.06 dB (raw, −11.5 dB), and **0.00, suppressed** on the hard-mastered file that was already high-passed. Before the fix all three were offered cuts: −10.72 / −10.57 / −4.43.
- **⚠ Still no known-clean unmastered narrator recording.** The flattest clean reading is synthetic; the one real file with a clean bottom end is hard-mastered, so using it as the clean reference assumes what it is meant to prove. **The remaining work is defect (2) proper**: make the clean tilt a function of the corner, or decide tilt is the wrong statistic and measure sub-F0 energy against the noise floor instead.
- **The rumble heuristic cannot be scored by the synthetic corpus, and the reason is a corpus defect.** `synthVoice` gates its pauses with a hard on/off, and those discontinuities splatter broadband energy below F0 that no real recording has: the synth's sub-F0 tilt reads **−1.4 dB** where a real clip reads −14.7, so the heuristic sees rumble that is purely a generator artefact. Rumble bands are therefore excluded from `runScorecard` (they are also unclaimable — no planted defect can match a band justified by physics rather than by deviation), and `test/dsp/voicerxRumble.test.js` builds its own signals with **raised-cosine pause edges**. **`CLEAN_TILT_DB` was calibrated on one file** and was the first thing to re-derive once raw, unmastered narrator recordings existed — every file available when it was written was synthetic or already mastered, and mastering has usually high-passed the bottom away already. ⚠ **It has since moved to −5 alongside the window fix; the −14 quoted in this bullet's history is not the shipped value.** **Sixth time this corpus has been too clean to answer the question asked of it.**
- **`MAX_TOTAL_CAP_FACTOR` IS 1 — the per-region dB caps are TOTAL caps.** `MAX_CUT_DB = 6` for mud now means this tool will never cut mud by more than 6 dB, which is what the number reads as. It was 2, on the argument that holding the total to the per-pass figure would make iterating pointless. That argument was wrong about what iterating is *for*: iteration does not exist to keep spending on a region already at its limit, it exists because **a second feature can be unmeasurable until a larger adjacent one comes down**. That still works at 1 — a region first detected on a later pass gets its own full budget. Reproduced synthetically and pinned: a 900 Hz +10 dB hump beside a 550 Hz +8 dB one hides the smaller entirely until the first correction lands, and `boxy_honky` is then detected **on pass 2**. Same mechanism as the reference clip's mud band. **Measured cost: recovery median 0.50 → 0.42** on the chord (0.44 → 0.42 on the trend) — large defects are now deliberately under-corrected and stay flagged rather than earning a big surgical cut taken on trust. Detection and invented bands are unchanged.
- **THE CHORD'S OVERSHOOT WAS THE THIRD ITERATION PASS — fixed, `MAX_CORRECTION_PASSES` 3 → 2.** Reported from listening: the chord cuts harder than the defect warrants. It does, and the mechanism is that each pass re-derives its baseline from audio the previous pass already altered, so a reference carrying any bias compounds that bias every round. The original argument for three passes was pure convergence arithmetic and assumed each pass re-measures the *same* defect more accurately; it does not. **Detection is 67% at one, two and three passes** — iteration never finds a defect, it only decides how much to spend on one already found — so capping it costs nothing measurable. On the 5 kHz-notch clip the chord goes from **−7.9 dB to −5.7 dB** on a region it measured at 5.12 dB, keeping both bands (340 Hz −2.0 and 609 Hz −5.7; with `MAX_TOTAL_CAP_FACTOR` since taken to 1 it lands at −5.0, the region's cap); corpus invented gain 79.4 → 75.7 dB with detection and recovery unchanged. **One pass is too few** — recovery 0.50 → 0.42 and the mud band vanishes, because it is only measurable once the larger adjacent hump comes down, which is the legitimate half of iterating. The shipping trend is near-indifferent (19.8 → 18.7 dB, detection and recovery identical), which is the same tell as its 0.00 convergence residual: a reference not chasing its own corrections has little to do on a third round.
- **Listening prefers the chord's two-band answer on the notch clip, and that is a real signal about band merging, not only about baselines.** The chord reports `mud 340 Hz −2.0` and `boxy_honky 609 Hz −5.7`; the trend at `thresholdScale 0.8` detects **both regions too** (mud 2.07 dB @ 410, boxy 2.46 dB @ 445) but places their centres 0.12 octaves apart, so `mergeBands` (`MERGE_OCTAVES = 0.33`) collapses them into one band at 427 Hz. So the disagreement heard as "the trend misses the boxiness" is partly **the trend locating the boxy peak 0.45 octaves lower than the chord does**, and then merging. Where each reference puts a peak inside a wide scan region is unexamined and is the next thing to measure.
- **LISTENING SAYS THE THRESHOLDS ARE MISCALIBRATED FOR THE TREND, and the corpus agrees.** Reported from real use: the chord catches critical defects the trend walks past, *and* overshoots — big cuts where a smaller one was right. Both halves have a mechanism, and they are the same mechanism. Every threshold in `regions.js` was tuned against **chord** deviations, which are inflated by the curvature bias (a convex spectrum sits above its own chord whether or not anything is wrong), so each threshold silently absorbed some bias; remove the bias and the same numbers are too high. On the original 5 kHz-notch clip the trend measures a real boxy resonance at **2.46 dB against a 2.5 dB threshold** — a miss by 0.04 dB on a defect a person can hear — while the chord calls the same region 5.12 dB and, over three passes, spends **−7.9 dB** on it (a single pass at `SCALE = 0.70` would spend −3.6). That is the overshoot: iteration compounding on an inflated measurement. Scaling every threshold by **0.80** beats *both* shipping detectors on every synthetic axis at once — detection **70%** (chord 67%, trend 63%), recovery **0.58** (0.50 / 0.44), invented bands **7** (24 / 5), invented gain **27.1 dB** (79.4 / 19.8) — with convergence still 0 and risky boosts still 0. Below 0.75 it collapses (x0.60 → 41 invented bands), so 0.80 is a knee, not a slope. On the clip it finds the low-mid problem the chord found, at **−3.2 dB total instead of −7.9**. **It is NOT the default**: that table is the synthetic corpus, which has been wrong about the real-audio ranking three times, and lowering a detection threshold can only increase what gets offered on audio that needs nothing. Reachable as `?voicerxThreshold=0.8` (or `analyzeVoiceRx(..., { thresholdScale })`) so it can be heard; **run `npm run scorecard:real` before promoting it.**
- **VoiceRx is measured, and the numbers are poor.** `npm run scorecard` runs a 58-case synthetic corpus (`test/voicerx/`) in which a clean voice is corrupted with a *known* EQ move, so the correct output is the exact inverse and needs no human judgement. Baselines in `test/voicerx/baseline.json`. **`current` (trend): detection 63%, recovery median 0.44, spread 0.37, 5 invented bands totalling 19.8 dB, aim 0.011 octaves.** `v1chord` (now `current`): detection 67%, recovery 0.50, spread 0.58, **24 invented bands totalling 79.4 dB**, aim 0.021. Note what the switch bought and cost on synthetics alone: 4 points of detection for a **79% cut in invented gain** — and the synthetic corpus is the one that *disagrees* with the real one about this trade, see the real-corpus table below. Aim is the one strong result on both. Where the trend still invents: the **bandwidth family, 3 bands / 15 dB** (cuts at ~9 kHz on band-limited files — the trend's own edge weakness, distinct from the boost family the slope guard fixed), where the chord invents none. Blind spots are structural: `body_warmth`, `lower_presence` and `air` are dip-only with `MAX_CUT_DB = 0`, so a hump anywhere in 1200–2500 Hz (or at 180 Hz, or 11 kHz) is **undetectable by construction**. The trend adds one of its own, **measured and pinned in `voicerxAnalysis.test.js`**: a defect sitting on the spectrum's own maximum is near-invisible to a smooth local reference, so a 12 dB resonance at 300 Hz on an F0 120 voice reads 1.24 dB against the trend where the chord saw it clearly. That is the mechanism behind the low-frequency misses (180/200/220/300/400 Hz) and it is inherent to the approach, not tunable. `test/voicerx/scorecard.test.js` pins a 6-case subset as a regression guard — it asserts the numbers are *unchanged*, not that they are good; re-record with `node scripts/voicerx-scorecard.mjs --smoke --write-baseline`.
- **VoiceRx v2 exists, behind the harness, not wired into the app** (`src/audio/voicerx/v2/`; its `robustTrend` and `toLogGrid` now live one level up in `voicerx/trend.js` because the shipping detector uses them). Measure (envelope + two half-envelopes + noise floor) → mask (per-frequency **measured SNR**, replacing `DEAD_REGION_DB`/`no_energy`/`flatBaseline`) → robust local quadratic trend (replacing the chord) → continuous peak/trough finding on the residual (replacing the nine-region grid, `mergeBands`, and the directional blind spots) → confidence from four multiplied terms (evidence, conditioning, split-half stability, plausibility — replacing the caps and the hole guard) → `gain = -height × confidence`. **63 hand-set region constants become 6.** Scored on the same corpus: detection **67%→83%**, recovery median **0.50→0.67**, spread **0.58→0.41**, invented bands **27→4**, invented gain **90.1→7.7 dB**, aim **0.021→0.015** octaves. Score both with `npm run scorecard --detector=v2`; both are pinned in the baselines.
- **v2 output policy (step 3).** Continuous detection finds everything, including real fine structure that is not a tonal defect. Three rules shape the output, each measured: a **minimum feature width of 0.22 octave** (below a critical band the ear does not hear a peak as tonal colour — the junk bands on the reference clip measured 0.042–0.125 octave, the planted defects 0.25–0.63); a **minimum spacing of 0.33 octave** between corrections, greedy by strength, which is what killed the adjacent opposite-sign pairs; and a **cap of 6 bands** (a product limit, not a DSP one). Advisories get the same spacing rule, or one wide notch reports itself two or three times. Reference clip: **6 sensible bands + 1 correct hole advisory**, down from 10 bands.
- **THE REAL CORPUS CONTRADICTS THE SYNTHETIC ONE, and the real one wins.** On 13 commercially mastered ACX files (31 windows), where the right answer is very nearly "no correction": v1 offers bands on **30/31 windows, 3.06 per window, 336.6 dB total**; v2 offers **30/31, 3.35 per window, 388.8 dB**. The synthetic corpus rates v2 at 4 invented bands across 58 cases; real finished audio gives ~104 across 31 windows. **The synthetic ranking does not transfer**, and on the metric that matters most for a consumer tool — do not damage good audio — neither detector is fit to ship, with v2 marginally worse by count. Two specific, addressed bugs fell out (below). Do not read the synthetic scorecard as a shipping signal again without checking it against `npm run scorecard:real`.
- **The SNR mask looked inert, and that reading was itself the epsilon bug.** It first measured **100% live on 31/31 real windows**, never excluding anything, and I wrote it off as a mask that is not a mask. Wrong diagnosis: the absolute log-power floor was flattening the *noise* envelope to a constant, so every SNR ratio was measured against a floor that could not go below the epsilon and came out enormous. With the relative floor in place the same corpus reads **40% live to 539 Hz on `bk_ParadeofHorribles`** (SNR 9.9 dB, the file whose pauses are literal digital silence at −240 dBFS), **94–95% live to 11.2–12.2 kHz on two `ProjectHailMary` windows**, and a median speech-band SNR of **48 dB rather than 55.4**. The mask now excludes bandwidth edges and refuses spectrum it cannot measure — on `ParadeofHorribles` that alone takes v2 from 4 bands to 1. It still does **not** exclude sub-F0, so the fundamental bug below stands on its own.
- **v2 cuts the fundamental.** In 17 of 31 real windows v2's lowest band lands within 7.5% of the measured F0 — ratios 0.93 to 1.075, across seven different narrators — and up to −8 dB. F0 is the voice's pitch, not a defect in it. The mechanism is structural: below F0 there is no voice energy at all, the envelope steps up into it, and a smooth quadratic over ±2.5 octaves cannot follow a step, so the envelope sits above the trend at F0 and reads as a resonance. The SNR mask should have excluded sub-F0 bins and does not. `nearF0` in the real-corpus report flags it per band. Measured: **v2 17/96 bands within 15% of F0, v1 1/89** — and the epsilon fix, which repaired the mask everywhere else, moved this count by exactly zero — and v1's single case (ProjectHailMary, F0 105.3, band at 94 Hz −8.0) is the one narrator whose F0 falls in `sub_bass`, the only low region v1 scans for humps. **v1 is protected by its directional blind spot, not by better measurement**: for F0 between ~135 and 280 Hz the fundamental lands in `body_warmth`, which is dip-only with `MAX_CUT_DB = 0`, so v1 cannot cut there whatever it measures. Reproducible synthetically — a clean F0 160 voice gives a 1.29 dB residual bump at F0 (under the 2 dB floor, which is why 58 synthetic cases never showed it), and adding the 60–80 Hz high-pass every ACX master carries takes it to 2.2–2.6 dB and v2 emits a band. **Removing a constraint you do not fully understand means inheriting what it was suppressing.**
- **Two thirds of what v2 says on real audio comes from two addressable bugs.** Half-octave histogram of its 104 invented bands: **177 Hz — 16 bands** (the F0 bug) and **11.3 kHz — 12 bands**, together 27% of everything it emits. v1's own cluster was **16 kHz — 6 bands, every one a +6.0 dB boost pinned at 2× its cap**, the worst possible direction there (boosting 16 kHz raises hiss) — **fixed by the slope guard, that bin is now empty**; v2's two are not, it does not use that code path. v2 also emits a run of **+3 to +5 dB boosts at 4–6 kHz** across many files: mastered audiobooks are de-essed there, so v2 is systematically offering to undo professional de-essing — the direct consequence of a notch reading as a deficiency.
- **Repeatability, measured: v1 74%, v2 50%.** Of the bands a detector reports on one window of a finished file, that fraction recurs in every other window of the same file. v2 tells you something different half the time you ask.
- **How the trend was isolated before it was adopted (`v1trend`, now `current`).** v1's region tables, directions, thresholds, caps, SCALE, iteration and merge unchanged; only the chord baseline replaced by the robust local quadratic. Synthetic corpus: invented bands **27→8**, invented gain **90.1→29.8 dB**, and the **notch family goes to zero** phantom corrections — the failure that started this investigation, gone without a hole detector involved. It costs detection (67%→63%, recovery 0.50→0.44) because v1's thresholds were calibrated against chord deviations and the trend is a tighter reference; that recalibration is deliberately not done against synthetics. **It does NOT fix the bandwidth-edge boosts** — that bug lives in the region structure, not the baseline (the slope guard does, and covers all three detectors' v1-path regions).
- **The two corpora disagree about the trend, and the real one decided it.** Same 13 files, 31 windows, with the slope guard in place:

  | on finished masters | v1 | `v1trend` | v2 |
  |---|---|---|---|
  | windows offered bands | 30/31 | **26/31** | 30/31 |
  | bands per window | 2.87 | **1.55** | 3.10 |
  | total invented gain | 289.4 dB | **132.0 dB** | 349.7 dB |
  | bands within 15% of F0 | 1/89 | **0/48** | 17/96 |
  | bands failing to recur, per file | 0.78 | 0.89 | 1.44 |

  (v2's column is post-epsilon-fix; v1 and `v1trend` are unmoved by it, bit-identical before and after on all 31 windows.)

  `v1trend` invents **half** of what v1 does and **45%** of what v2 does, at a third of v2's total gain, and never touches the fundamental. The synthetic corpus charged it 4 points of detection for the trend; the real corpus refunds that many times over on the axis that matters for a consumer tool. **Its one real cost is repeatability, 75%→56%** — and part of that is arithmetic (at 1.55 bands per window a single non-recurring band costs proportionally more than at 2.87), so a like-for-like recount is the one number to pin down before adopting it (the tooling for that is now in place — see the repeatability note below). v2 is unchanged by the guard, as expected — different code path.
- **The notch advisory fires on 9 of 13 finished masters**, 6–15 dB, at 5.6–10.3 kHz and clustered at 6–8 kHz in eight of the nine, identically for v1 and `v1trend` (the hole detector is baseline-independent). These are most likely *real* — professional de-essing cuts exactly there, so each instance may well be a true positive. That does not save it: **an advisory that fires on 70% of professionally finished audio carries no information**, whatever its per-case accuracy. Before this ships to users it needs either a de-essing-shaped exclusion or a much higher bar in that octave.
- **v2's top-end failure was mostly the epsilon, and is mostly gone.** It scored zero bandwidth-spurious bands on synthetics but on real audio emitted a 12-band cluster at 11.3 kHz plus 2 at 16 kHz, and reported suppressed "resonances" of **19.8–23.4 dB at 11.3–15.9 kHz** on four windows. Those giant phantom peaks were the absolute floor flattening the roll-off into an apparent plateau: after the fix **every one of them is gone**, the 16 kHz and 8 kHz bins empty, and v2 drops from **104 bands / 388.8 dB to 96 / 349.7**. The **12-band cluster at 11.3 kHz survives unchanged** — that one is the trend failing on the roll-off, not the floor.
- **Corrections on a filter slope are refused (`skipReason: 'bandwidth_edge'`).** `air` is a fixed 9–16 kHz dip-scanned band, so on a file whose content stops lower it lifts the roll-off — six +6.0 dB boosts at 14.8–16 kHz on the real corpus, every one pinned at 2× cap. Guarded by local slope, and the separation is enormous: false boosts sit at **−56 to −62 dB/octave**, real deficiencies and clean spectrum at **−5 to −9**. Nothing in between, so the 25 dB/octave threshold's exact value does not matter. Applies to cuts as well as boosts (a feature on a filter slope is a filter artefact whichever way the correction points) and takes v1's bandwidth family to **zero** invented bands with detection unchanged. This one touches shipping code; it only ever suppresses. **Confirmed on the real corpus, which is where the bug was found:** v1 goes from **95 bands / 336.6 dB to 89 / 289.4 dB**, the 16 kHz histogram bin disappears entirely, and **risky boosts above 3 kHz go from six (+36 dB, all at 14.8–16 kHz) to zero** — v1's largest remaining boost anywhere on 31 windows of finished audio is +3.3 dB at 1.5 kHz. This is the only change in the whole spike that has been validated on both corpora and shown to help on both.
- **Three ground-truth-free checks (`npm run robustness`, `npm run robustness:real`).** Invariance (gain and polarity must change nothing — anything under 100% is a bug; window shifts held to a lower bar), convergence (apply a detector's own corrections, re-analyse — a detector reading the voice has little left to say), and direction (boosts above 3 kHz, where a lift adds the very defects users come to remove). They work on any audio, annotated or not. **All three detectors pass everything on the synthetic corpus** — which is a finding about the corpus, not the detectors: it cannot exercise these either. **On the 13-file real corpus they separate, and one of them found an actual bug:**

  | on finished masters | v1 | `v1trend` | v2 |
  |---|---|---|---|
  | exact invariance (min) | **100%** | **100%** | 89% — a bug, now fixed |
  | framing invariance (mean) | 99% | 97% | 95% |
  | convergence, median residual | 0.11 | **0.00** | 0.24 |
  | risky boosts >3 kHz | **0** | **0** | 5, +18.3 dB |

  Three findings. (1) **v2 is not invariant to gain or polarity on one file** (`bk_HarryPotter`, 89%) — a transformation a magnitude spectrum cannot see changed its answer, which is a defect by definition rather than a tolerance. (2) **`v1trend` converges completely** where v1 leaves 11% and v2 leaves 24% of its gain still wanted after applying its own advice — a detector chasing structure in its own reference never settles, and this is the cleanest evidence yet that the trend is reading the voice rather than the baseline. (3) The direction check confirms the slope guard on real audio and re-confirms v2's de-essing-undo problem from an independent angle.
- **The v2 invariance bug WAS the absolute epsilon — found, fixed, and the fix is behaviour-neutral.** Both detectors floored their log-power spectrum with an absolute `+ 1e-10`. Bins below the constant get flattened up to it and bins above keep their value, so which side a bin falls on **moves when you apply gain**: the same recording, 6 dB louder, produced a different envelope. Now a floor **120 dB below each frame's own peak** (`logPowerSpectrum` in `analysis.js`, shared by both detectors — they had separate copies of the same constant), which scales with the signal and is exactly scale-invariant. Verified: doubling the input moved envelope bins by between 6.02 and 10.3 dB before, and by exactly 6.02 everywhere after. **Both scorecards are bit-identical to their recorded baselines** — v1 67% / 0.50 / 24 spurious / 79.41 dB / 0.021 aim, v2 83% / 0.67 / 4 / 7.66 / 0.015 — so this buys the invariant for nothing.
- **Two wrong attributions on the way, and the second is the reusable lesson.** I first reported the epsilon as *ruled out*, because attenuating a case to −60 dBFS and gating its pauses to −40/−80/−140 dB left all three detectors at 100%. Both probes were bad. (1) They ran **end to end through the bands**, where a defect is only visible once it is large enough to change a decision — so the bug hid on every synthetic case while breaking a real file. (2) The gate depths **straddled past the failure**: the error is non-monotonic in level, peaking where the quietest bins sit near the constant, so −40 and −140 both read clean while −60 and −90 would not have. Measuring the property at the layer that must hold it (`test/voicerx/scale.test.js`) catches it on **6 of 7 signals including ungated audio** — the absolute floor broke invariance on ordinary material too, it just never moved a band there. **Assert invariants at the layer that owns them, not through the pipeline that consumes them.**
- **The diagnostic that made this findable.** `invariance()` records which band moved under which transformation, so the real-corpus run printed `bk_HarryPotter / gain +6 dB / differs: 12140Hz −2.9 (base only)` instead of "89%". A band at the top of the spectrum vanishing when the file gets *louder* named the mechanism in one line — a percentage alone is unchaseable by anyone without the file, which for a gitignored corpus is everyone.
- **The repeatability gap was mostly denominator arithmetic — measured, resolved.** A per-file fraction charges a quiet detector more for the same absolute mistake (one stray band out of two is 50%, one out of five is 80%), which is exactly the shape of v1 at 2.87 bands/window against `v1trend` at 1.55. Adding a pooled fraction and an **absolute count of bands that failed to recur** settles it:

  | | per-file avg | pooled | bands that failed to recur, per file |
  |---|---|---|---|
  | v1 | 75% | 74% | **0.78** |
  | `v1trend` | 56% | 50% | **0.89** |
  | v2 | 55% | 55% | 1.44 |

  In absolute terms `v1trend` fails to reproduce **0.11 more bands per file** than v1 — not the 19-point collapse the fraction implied. It is genuinely a little less stable *per band emitted*, and it emits far fewer bands, so the number of findings a user sees change between two runs of the same file is about the same for both. **v2 is unambiguously worst at 1.44**, nearly double v1's, and that is the one number the epsilon fix did not improve.
- **Real-corpus tooling is ready and waiting for files** (`npm run scorecard:real`). Drop finished, already-mastered recordings in `data/corpus/voicerx/` — gitignored, same arrangement referenceEQ uses, so commercial audio never reaches the repo. It runs every detector over several windows per file and reports what each claims about audio a professional has already signed off, plus v2's **mask health** (was a noise floor measurable, what fraction of 60 Hz–16 kHz reads as live, median speech-band SNR). There is deliberately no pass/fail and no baseline: nobody knows what a finished master *should* report, and a finished file may legitimately carry a notch. Read it, do not gate on it.
- **v2's open problems (still do not ship it):** (1) **Low-frequency detection is poor** — planted defects at 180, 200, 220, 300 and 400 Hz are all missed. A defect centred on the spectrum's own maximum is near-invisible to any smooth reference (a +12 dB peak at 300 Hz leaves 2.25 dB of residual), and below F0 there is no spectrum to build context from. Measured, inherent to the approach, not tunable. (2) **`IMPLAUSIBLE_DEFICIENCY_DB` is the weakest constant in the design** — separating a fillable dip from a report-only notch rests on a **1.25 dB margin** in residual height, and the same −6 dB dip reads 3.29 dB at 2.5 kHz or 6.16 dB at 1.6 kHz depending only on local spectral shape. Two better discriminators were tried and failed (wider-scale depth widens the gap only slightly; per-frequency SNR deficit is *inverted*, because an EQ cut applied to a finished file attenuates its noise floor along with the voice). Finding a real discriminator is open. (3) Recovery spread is 0.41 — better than v1's 0.58, still not consistent. (4) **No real-file validation beyond one clip.** (5) **A deep notch perturbs the trend far past itself** — an 18 dB notch at 5 kHz on an otherwise clean synthetic makes v2 emit a spurious −3.6 dB band at 9.6 kHz, where the clean version emits nothing. The mask excludes low-SNR bins but a notch still has SNR, so the notch sits inside the fit window and drags the local trend down; the recovery above it then reads as a hump. Structurally the same failure as the one that started this work, one layer up.
- **The holes patch is frequency-dependent and does not generalise.** Measured: a −20 dB notch at 5 kHz is caught, but the same notch at **800 Hz produces no hole at all** and two phantom cuts totalling 11.1 dB. `min` of the two shoulders is slope-invariant for *rejecting* a monotone slope but slope-*biased* for measuring depth — on a falling spectrum the upper shoulder sits lower, under-reading the notch by roughly the slope across the window, which at 800 Hz is enough to fall under `MIN_DEPTH_DB`. This is evidence for replacing the approach rather than adding a fifth guard.
- **Known remaining weakness in both client and server:** the chord baseline also misreads pure *curvature*. A steep convex roll-off with no notch anywhere near it leaves the envelope above the chord across the whole region and reads as a hump. Fixing it means replacing the two-point chord with a curvature-robust local fit, which recalibrates every region on every file — deliberately not bundled with the hole fix.
- EQ and VoiceRx are **separate plugins with separate band pools and separate nodes in the live chain** (VoiceRx first — corrective before creative). They were built as two views onto one pool; in use, role bands and hand-placed bands sitting in one list looking alike but behaving differently was the problem, not the solution. The only link left is a one-way hand-off: VoiceRx can **move** its corrections into the EQ, where they become ordinary untagged bands. Moving rather than copying makes double-application structurally impossible. See `src/composables/useEqInstance.js`.

**Backend:**
- Config-driven pipeline architecture — all 4 presets share a single orchestrator; stage sequences declared per-preset in `src/audio/presets.js`
- Stage registry (`server/pipeline/stages.js`): 29 stage functions including correctiveEQ, referenceEQ, airBoost, clipGainDeEss, spectralSubtraction, resonanceSuppressor, vocalSaturation, roomPresence, autoLevel, parallelCompress, vocalExpander, clickRemove, humDetect, tonalPretreatment, separateVocals, separationValidation, clearerVoiceEnhance, bandwidthExtension, vadGate
- Noise Eraser as a preset (same runner, different stages array): spectral subtraction → DF3 → tonal pretreatment → Demucs separation → separation validation → bandwidth extension
- Async job architecture (POST → 202 + jobId → polling → download)
- Rate limiting, CORS, temp file cleanup, job TTL
- Python integrations: DeepFilterNet3, RNNoise, Demucs, ConvTasNet, AP-BWE / LavaSR, ClearerVoice

### Not Yet Implemented

- **User authentication** — No auth system
- **Payment / tier enforcement** — Gate logic not present; all tiers currently serve same output
- **Batch processing** — Sprint 5; multi-file + cross-chapter consistency pass
- **API access** — Sprint 6 / Pro tier
- **Test infrastructure** — Partial. `npm test` runs a `node:test` unit suite over the client DSP (`test/dsp/`, `test/voicerx/`, `test/ui/`, 465 tests). No integration or E2E tests, and no coverage of the server pipeline, Vue components or the async job flow — `test/ui/` reaches the editor state composable and the playback scheduler by faking the AudioContext, which is as far up as this suite goes
- **Persistent job storage** — Jobs are in-memory; server restart loses them
- **`docs/acx_production_workflow.md`** and **`docs/instant_polish_gtm.md`** — Referenced but not created

### Input Alignment — a knob position that means the same thing on every file

**The question that started it.** "The OptoComp appears sensitive to the input
level. What I'm not sure about is if raising the PR to accommodate a lower input
level is bit-identical to raising the file level and applying a lower PR."

**It is, and the proof turned out to be the design.** `scDriveDb` has exactly one
consumer — `over = levelDb + this.scDriveDb` — so level and drive add in dB.
Benched: with the tube and cell modulation off, `inputAlignDb = +6.0206` and a
×2 input gain render **bit-identical output, 100 % of samples**; at 12 and 20 dB
likewise. The compression is exactly scale-equivalent. Three properties make it
so, and each was a deliberate earlier decision:

- the gain computer's only input is `over`;
- the compress ratio is **fixed at 3**, not drive-dependent (the old
  drift-with-drive ratio would have broken this);
- `SC_TAPER` is exactly 1.0, so the knob is linear in dB of drive at 0.4989
  dB/unit.

The cell modulation is `rectLp / env - 1`, a ratio, so it is scale-free too.
**The output tube is the sole exception** — driven by level alone, so an input
gain shifts it (rms deviation −56.1 dBr at 6 dB, growing to −50.9 at 20 dB).
That is correct behaviour, not an error: a hotter signal into the same reduction
saturates the output stage harder on the hardware too.

**Then the follow-up question, which was the real one.** If reduction depends on
file level, the same knob position means different things on different files.
Measured, average GR while active at PR 50 on speech:

```
peak dBFS |    PR30    PR40    PR50    PR60    PR75    PR90   PR100
       -1 |    0.58    2.18    4.62    7.30   11.36   15.43   18.15
       -6 |    0.00    0.57    2.17    4.62    8.65   12.71   15.42
      -12 |    0.00    0.00    0.36    1.77    5.40    9.45   12.16
      -18 |    0.00    0.00    0.00    0.20    2.37    6.20    8.90
      -24 |    0.00    0.00    0.00    0.00    0.45    3.06    5.66
      -30 |    0.00    0.00    0.00    0.00    0.00    0.82    2.59
```

**At −18 dBFS peak the default patch does literally nothing** — and −18 to −24
is a narrator who gain-staged with the headroom ACX guidance asks for, i.e. the
beachhead user. At −30 the knob runs out of travel. It also means a saved plugin
preset is only valid at the level it was saved at, so the preset feature was
quietly broken rather than degraded.

**The statistic, and a correction.** The first recommendation was to reuse
`MAKEUP_PERCENTILE`, on the reasoning that one shared reference beats two. The
bench refuted it. Each candidate was calibrated so the reference capture lands at
exactly 4.00 dB of GR at PR 50, then every case aligned to that same target;
spread across 36 cases is the score:

```
gated RMS (30 dB)   1.26     <- shipped
gated RMS (25 dB)   1.28
gated RMS (20 dB)   1.36
plain RMS           1.89
gated RMS (35 dB)   2.15
99.9th percentile   4.99     <- the "obvious" standardisation
true peak           8.22
---
peak-normalise      7.26     <- the workflow it replaces
as captured         3.50     <- at 2.15 dB mean GR, so worse than it looks
```

Reduction is an integral over the envelope distribution, so an **energy**
statistic summarises it and a near-peak one does not. `MAKEUP_PERCENTILE` is
right where the question is "how loud is the loudest thing" and wrong where it
is "how much energy drives the detector". Reasoning by analogy from the makeup
side would have shipped the wrong one.

**The gate is load-bearing.** Plain RMS is strong until handed a narrator's file
with 30 s of head/tail room tone — the case `roomTonePad` exists for — where it
errs +1.44 dB. The first gate was floor-relative (P10-based) and traded that for
a worse error on noisy material (−1.31 dB at a −18 dBFS noise floor, against
−0.20 for plain RMS). Gating relative to **speech level** (blocks within 30 dB
of the file's own P95 block RMS) fixes both. 20 dB reads noisy files hot; 40 dB
lets a −40 dBFS tone back in.

**Implemented as a side-chain drive offset, not an input gain, and that is the
whole safety argument.** An input-gain implementation has to cancel itself
downstream and still leaves the tube shifted. A drive offset cannot: the audio
path, tube, cell modulation, ceiling and makeup never see it, so there is
nothing to undo and preview and apply cannot drift apart on it. `test/dsp/
inputAlign.test.js` asserts the equivalence directly against the kernel rather
than arguing it in a comment, because if it ever stops holding, the feature's
justification is gone and every other test still passes.

⚠ **The exactness test needs an exactly-representable gain.** At 12 dB the two
paths differ by ~1e-9 in average GR — float32 storage of the scaled input, not
divergence. At ×2 the rendered gain curve is bit-identical, but `avgGr` still
differs by 3e-17, because `log10(2·env)` and `log10(env) + 20·log10(2)` differ
by one ULP. The output is exact; the float64 statistic cannot be, and the test
says so rather than leaving a tolerance for someone to widen later.

⚠ **A tighter clamp re-created the bug it guarded.** `ALIGN_MAX_DB` started at
24, on a misplaced worry about extrapolating the taper — `scDriveDbFor` is
untouched and `over` is unbounded, so a large offset extrapolates nothing. What
24 actually did was leave a −30 dBFS file 3.2 dB short, delivering 0.98 dB where
every other level delivered 1.80: the "quiet file runs out of travel" failure,
moved rather than removed. 36 covers to about −39 dBFS peak.

**Anchored to the reference capture's own level** (−17.35 dBFS gated RMS), so
`hardware.unknown.dry.wav` trims to +0.00 dB. Every ballistic, taper, tube and
cell constant was fitted and auditioned against that capture at its native
level; anchoring anywhere else would silently re-voice all of them. ⚠ It is
**not** `NOMINAL_DBFS` — that is the detector's reference, reached through the
rectifier and R37 emphasis, and the two numbers are not interchangeable.

**Not a no-op on hot material either**, which is the cost of pinning it on: a
file peak-normalised to −1 dBFS trims −1.8 dB and its PR 50 reduction moves
2.44 → 1.80 dB. Existing patches compress slightly less on hot files and
enormously more on quiet ones.

**The control went through three designs, and the two dead ends are the useful
part of this entry.**

*First: an ALIGN on/off switch.* It looked like the right hedge — an automatic
correction the user can decline. But it could only turn the correction OFF; it
could not set an offset by hand, so it gave up the measurement without offering
a replacement. A mode switch dressed as an escape hatch, and it was removed.

*Second: no control at all.* The reasoning was that **Peak Reduction is already
the manual control** — the knob is 0.4989 dB of side-chain drive per unit and an
offset is bit-identical to moving it, benched at +12 dB against PR 50 → 74.1 with
the two renders differing by −Infinity dBr. Every misread is absorbable: ±20 dB
of error all land inside the knob's travel. So a trim looked like a duplicate.

⚠ **THAT WAS WRONG, AND IT WAS WRONG BY COMPARING RENDERS WHEN THE DIFFERENCE IS
IN WHAT THE NUMBERS MEAN.** Peak Reduction is a PATCH value — presets save it,
and a preset is only portable because every file it meets has been brought to a
common level first. An input offset is a FILE property, like `ceilingDb` and
kept out of presets for the same reason. A user absorbing a bad measurement
through Peak Reduction reaches the right sound with the wrong number: the panel
then reads PR 26 for what is meant to be a PR 50 patch, and the compensation has
been written into the preset. That is precisely the portability failure
alignment exists to remove, reintroduced one level up, and no amount of Peak
Reduction range makes it not a category error. The bench could not see this
because it only ever compared audio.

*Third, and shipped: an INPUT knob that AUTO owns until you touch it*, the same
contract the Gain knob has under auto makeup. The knob always shows the offset
actually in force; the rejected alternative — a knob starting at 0 that ADDS to
a hidden measured value — splits the truth across two places, and the total is
the one number anybody wants when a file sounds wrong.

⚠ **THE MANUAL RANGE IS DELIBERATELY WIDER THAN THE AUTOMATIC CLAMP** (
`INPUT_TRIM_MAX_DB` 48 against `ALIGN_MAX_DB` 36), and that asymmetry closes the
one case where "PR runs out of travel" survives alignment. Measured with the
automatic clamp in force, a file at −45 dBFS peak gets 0.44 dB at PR 50 and
10.47 at PR 100; wound to 48 by hand it gets 4.02 and 17.28. The automatic path
should not chase that — a file that quiet is more often broken than quiet — but
a person who has listened to it should not be held to the guess's caution.

For completeness on the third option considered: a TRUE input gain (FET Punch's
`inputLin`, which hits both the side-chain tap and the output) would be a
different feature again — it drives the output valves, worth −52.6 dBr at
matched compression — and this panel has no tube control by deliberate decision
(see TUBE_DRIVE_LIN, and the Tube Drive knob removed for being an input level in
disguise). The shipped knob is a drive offset, so the audio path is untouched.

⚠ **The measurement is still load-bearing**, the knob notwithstanding: it is
what every file gets by default and what the makeup is solved against. The
guards on it are `ALIGN_MAX_DB` and the bench, not the knob — a class of
material that fools the gate is a bug to fix in `inputAlign.js`, which is the
argument against the simpler statistics below.

**Why not just use peak, which needs no gate and no tuning constant?** Asked
directly, and the answer is two failures rather than the expected one. The
anticipated caveat — a hot-peak file arrives quieter and wants a bit more Peak
Reduction — would be fine if the error were a constant bias. It is not.

*One click.* A 2 ms tick at −1 dBFS added to the reference capture moves a peak
measurement 1.79 dB and its delivered reduction 1.80 → 1.33 dB; gated RMS moves
0.01 dB and delivers 1.80 either way. This is the SAME defect this branch
already root-caused on the makeup side, relocated to the input: peak-referenced
makeup let one uncompressed onset pin a whole file and made the knob run
backwards.

*Crest factor, and it is inverted.* Same speech at the same gated level:

```
                  peak    gated   crest    GR peak-aligned   gated-aligned
as captured       -2.8    -17.4    15.9         1.80             1.80
lightly clipped   -9.1    -17.5     9.8         4.19             1.81
hard clipped     -18.4    -21.8     4.7         7.12             1.85
```

Peak alignment converts crest-factor variation directly into compression
variation — a 4x swing — and backwards: the already-limited file, which needs
the least, gets the most. A narrator who ran their file through a limiter before
uploading would get 7.12 dB where a raw one gets 1.80.

**The real simplification, if the gate ever has to go, is PLAIN RMS (1.89 dB of
spread) and not peak (8.22).** An energy statistic sees crest correctly by
construction and is equally immune to both failures above. The gate buys exactly
one thing over it: files with long head/tail room tone, where plain RMS errs
+0.57 dB at 10 s and +1.44 dB at 30 s — the ACX narrator case `roomTonePad`
exists for, i.e. the beachhead specifically. `gatedRmsOfChannels` already falls
back to plain RMS when everything gates out, so demoting it is a one-line change
if new material shows the gate is fragile.

**Scheps conforms, and now so does OptoSmooth — neither has a switch.** It embeds the same kernel driven by
`squash` into the same fixed threshold, so it had the identical bug — and it is
worse off, because `squash` is a calibrated default nobody is expected to touch,
so a quiet file makes it sound like the plugin has stopped working with no knob
a user would reach for. Off would only ever mean "does less than it was voiced
to do", so there is nothing to switch.

⚠ **Both solve paths had to learn about it**, and this is the fifth instance of
the measurement-path/render-path split on this branch. On a file 15 dB below
nominal, OptoSmooth's makeup solve returns 0.003 dB without the offset and 5.32
with it; Scheps' trim goes −0.45 → 2.24 dB and its density 0.56 → 1.67. A solve
that does not know the offset levels a compressor nobody is listening to.

⚠ **Alignment is measured over the WHOLE FILE, never the selection.** A
per-selection offset would make the plugin a different compressor on every
selection: compress a phrase, then the paragraph containing it, and the phrase
would come out differently the second time. `regionAlignDb` walks the timeline
in output time so blocks stay aligned across cuts, and counts samples covered by
no segment as silence rather than skipping them.

⚠ **`totalDuration` was used in `useScheps` before being destructured** — caught
by `npm run smoke`, not by the 1062-test suite, which is exactly the blind spot
already documented. That is the fourth time this class has been caught by the
smoke run.

**Still open:** the gate width is fitted on one recording. `data/corpus/` holds
one dry source (the two dry files are byte-identical, correlation 1.0000) and
two wet captures of that same programme, so the 36 cases vary crest factor,
noise, tilt, room and density but not voice, room or microphone. Same exposure
SC_DRIVE_MAX_DB carried, where the single reference turned out to be the wrong
unit entirely. `npm run la2a:align -- --dir <path>` re-scores it. **FET Punch
has the same fixed-threshold topology and is not yet aligned.**

### FET Punch — reference measurement tooling (stimulus stage)

FET Punch has never been compared to anything. Every constant in
`src/audio/fet1176Processor.js` — the input taper and its `-18 dBFS` threshold
reference, the four ratio knees, both ballistics ranges, `TAIL_FRACTION` /
`TAIL_MULT`, all seven all-buttons-in constants and `fetDrive` — reproduces a
*described* behaviour. The module says so; this is the tooling that starts
closing it, against Analog Obsession FETish and Waves CLA-76.

- **THE LA-2A TOOLING WAS SPLIT RATHER THAN COPIED.** `scripts/lib/wav.js`
  (the 32-bit float writer, which existed as two byte-identical copies and was
  about to become three), `scripts/lib/demoMute.js` (the 20 s Waves demo-mute
  grid and the scheduler that places events in the clean windows) and
  `scripts/lib/probeStimulus.js` (zero-crossing steps, continuous-phase build).
  `la2a-ballistics.mjs` and `la2a-tube-capture-tones.mjs` now import them, and
  **all 23 existing stimulus files regenerate byte-identical** — the refactor is
  verified against the artefacts, not against a reading of the diff.

- **⚠ COHERENT DETECTION CANNOT MEASURE THIS UNIT AND THE LA-2A SUITE IS BUILT
  ON IT.** The LA-2A recovers an envelope by demodulating at the probe and
  low-passing at `min(500, f/2.5)`: two poles at 500 Hz rise in ~0.8 ms, fine
  against a 1–10 ms attack. `ATTACK_FASTEST_S` here is **20 µs**, which would
  need a ~19 kHz cutoff and therefore a probe above 47 kHz. There is no
  audio-band probe that makes it work. Run anyway it would report every dial
  from about 5 upward as the detector's own rise time, **and that number would
  look like a measurement.**

- **SO THE GAIN IS RECOVERED BY DIVISION INSTEAD** (`scripts/lib/gainTrace.js`).
  We wrote the stimulus, so the dry signal is known exactly at every sample and
  the applied gain is `wet[i]/dry[i]` — no filter in the path, so no rise time
  of its own, and resolution is the capture's sample period. Verified against
  our own kernel at **2.8e-17** max reconstruction error. The cost is the zero
  crossings, where division is ill-conditioned: the blind window is
  `asin(floor)/(pi·f)`, **31.9 µs at 1 kHz and 8.0 µs at 4 kHz** against a 20 µs
  attack. **That is why the FET probe is 4 kHz where the LA-2A's is 1 kHz** — a
  1 kHz probe cannot see this unit's fast end at all.

- **⚗ THE SELF-TEST FOUND A 2.9× BIAS BEFORE ANY REFERENCE WAS TOUCHED, AND IT
  WOULD HAVE BEEN INVISIBLE IN THE RESULT.** Measured t63 against the kernel's
  own `attackSecondsForDial()`: declared 800 / 433 / 234 / 126 µs, measured
  **2313 / 1188 / 688 / 438 µs**, ratio **2.89 / 2.75 / 2.94 / 3.46**. The cause
  is structural and the references will have it too — the detector is a bare
  full-wave rectifier, so its target is over threshold only near the waveform
  peaks and under it at every crossing; the gain attacks in bursts and releases
  between them, and the peak-to-peak envelope climbs slower than the
  coefficient. **The factor is not a constant to divide out**: it moves with
  Input, level and knee. ⚠ **So the fit is by MATCHED MEASUREMENT — run our
  kernel at each dial, measure its t63 the identical way, match the reference's
  number to ours — never by converting a t63 into a constant.** Fitting
  `ATTACK_FASTEST_S` to a reference's raw t63 would have landed it ~3× too slow
  and the number would have looked entirely reasonable.

- **AND THE OVERSHOOT COLUMN IS THE BETTER STATISTIC ANYWAY.** How far the first
  post-step peak sits above the settled reduction runs **3.55 / 3.42 / 3.20 /
  2.83 / 2.27 / 1.52 / 0.78 dB** across dials 1–7 — monotone over the *whole*
  range, including the three dials no audio-band probe can resolve as a time
  constant, and it is the thing a listener is buying from this unit. Fit against
  it; keep t63 as the cross-check.

- **THE RELEASE TAIL IS VISIBLE AND SEPARABLE.** Measured/declared t63 sits at
  **1.70** for dials 4–7 — the two-stage signature of `TAIL_FRACTION` 0.22 on a
  network `TAIL_MULT` 4× slower. A ratio near 1.0 would mean the tail is
  missing, which is what that column is really watching on a reference.
  ⚠ **The first version of this test took its "open" reference from the end of
  the recovery and was wrong at the slow dials**: at release 1 the tail runs
  4.4 s, so 7 s after the step it still holds 20 % of its share, which put the
  t63 target 4 % low and read as ratio 1.36 where the other six dials read 1.70.
  The open reading now comes from the head of the file, before any event, which
  is the only place the cell has no history at all.

- **THE SATURATOR RIDES ON THE TRACE, AND THAT IS A MEASUREMENT, NOT AN ERROR.**
  The capture is `fet(dry·inputLin·g)·outGain`, so the recovered trace carries
  the output stage's instantaneous compression of the waveform as a ripple at
  **2f** — **0.32 dB at `fetDrive` 0.35**, zero for a pure time-varying gain.
  That is the static nonlinearity observed separately from the compression, the
  same quantity `la2a-pair-compare.mjs` isolates as "peak rounding" and gets at
  a harder way. What it means procedurally is that a ballistics fit must read
  the peak series and never the raw trace.

- **⚠ THE THD SWEEP'S AXIS IS GAIN REDUCTION, NOT INPUT LEVEL**, which is the
  correction the LA-2A work arrived at expensively. THD against input level
  cannot tell a gain-cell nonlinearity from an output-amp one; THD against dB of
  GR can, and on the LA-2A the answer turned out to be the cell after two years
  of a model that put it in the valves.

- **⚠ BOTH REFERENCES ARE PLUGINS AND NEITHER IS EVIDENCE ABOUT HARDWARE.** The
  precedent is in `docs/la2a_tube_capture_protocol.md`: LAEA was asked for an
  output stage it does not model, and two captures that looked like one dataset
  were a plugin and an analog unit that disagreed exactly where it mattered.
  Fit one reference, hold the other out, **do not average them**, and label every
  capture with its reference and settings.

- **⚗ STEP 0 (CONTROL PARITY) IS DONE, AND IT MOVED FOUR THINGS.** Both
  references read off their own panels and manuals. **(1) FETish's Input is
  INTERNALLY COMPENSATED** — "you don't have to reduce volume while you boost
  input" — so it is a **drive offset, not an input gain**, which is exactly the
  distinction `dsp/inputAlign.js` already draws for OptoSmooth. Our Input (and
  the hardware's) drives the detector *and* the audio path, and that interaction
  is the unit's whole gain-staging feel. **FETish therefore cannot speak to our
  Input's audio path at all**, only to the detector side, and ⚠ **the two
  references will disagree on `stairs.wav` by construction** — expected, not a
  bad capture. **(2) FETish HAS NO ALL-BUTTONS-IN.** Its "SLAM" is usable *with*
  every ratio, so it is not the buttons ganged; all seven `ALL_*` constants can
  only come from CLA-76, ⚠ **a single-reference fit with no hold-out**, which is
  the weakest result this exercise will produce and must be labelled one.
  **(3) FETish SAYS THE THRESHOLD MOVES WITH RATIO** — "with higher ratios,
  compression will start at higher input gains" — where we hold `THRESHOLD_DBFS`
  fixed at −18 and vary only `RATIO_KNEE_DB`. Plausible on real hardware (the
  ratio buttons change the feedback network), directly measurable by the ratio
  sweep, and ⚠ **a moving threshold misfits as a knee if you assume it is
  fixed**. **(4) FETish'S BALLISTICS ARE CONTINUOUS WITH µs/ms READOUTS**, so the
  knob goes straight to the time our dial produces and no interpolation is
  assumed on either side — but ⚠ **its advertised 20–800 µs / 50–1100 ms are
  IDENTICAL to our own endpoints because both quote the same datasheet.**
  Agreement at the ends confirms nothing; what these captures can settle is the
  taper between them, which `dialToSeconds` has never had checked.

- **⚠ AND NEITHER PLUGIN'S PRINTED NUMBERS SURVIVED CONTACT.** FETish's Input
  reads −96…0 dB where its manual says 0…60, and its Output reads 0…+36 where the
  manual says −30…+30. CLA-76's Input and Output are documented "−inf…0" with
  defaults of **30** and **18**, which are outside that range. Two plugins, three
  mismatches. **Every printed dB, µs and ms is a knob position to be verified by
  the capture, not a value to fit against** — the R37 precedent, where a knob
  taken for an emphasis trimmer was a mix control, one level up.

- **THE INPUT SWEEP IS NOW CHOSEN BY GAIN REDUCTION, NOT BY KNOB PERCENTAGE.**
  The first matrix said "Input 20 / 40 / 60 / 80", which silently assumed our own
  0–100 knob; neither reference has one, and CLA-76's readout is
  self-contradictory. Positions are now picked to give ~2 / 6 / 12 / 18 dB of GR
  on the −12 dBFS step, **with the readout logged** — which is also what the
  collapse test needs, since the shift that collapses the four static curves is
  the taper and the readouts are what it gets expressed in.

- **CONTROLS THAT MUST BE NEUTRALISED, now concrete rather than generic.**
  CLA-76: **Auto makeup OFF** (with it on, Output moves with Input and
  `stairs.wav` measures compression and makeup summed into one curve, reading a
  threshold that does not exist), **Analog OFF** (it adds hum and noise floor by
  design, and lands in the recovered trace as gain that is not gain, worst at the
  zero crossings where division is already ill-conditioned), Mix 100, Trim 0, and
  ⚠ **Rev fixed** — Waves' own wording is that Bluey and Blacky differ in "gain
  stages, **time constants**, and harmonic distortion", so they are two
  ballistics, not two voicings. FETish: SLAM off, sidechain INT, HPF 20, MID GAIN
  0, HF flat, Mix 100. ⚠ **FETish's sidechain HPF has no bypass** — 20 Hz is the
  floor, costing ~0.17 dB at the 100 Hz probe, which is below what the detector
  hold-out looks for but is noted rather than discovered later.

- **⚗ STEP 0, ROUND TWO — THE CLA-76 READOUT IS RESOLVED AND IT BROKE TWO
  BOUNCES.** Input and Output are both **attenuators, −inf…0 dB, defaults −30 and
  −18**; the faceplate prints "30" and "18" and **hides the minus sign**. So zero
  is maximum on both knobs and fully counter-clockwise is silence — which makes
  "Input at minimum" (null-test bounce 1) a muted track rather than a disengaged
  compressor, and "Output +10 dB" (bounce 2) unreachable, since unity IS the top
  of the travel. Both restated: Input goes to the lowest position that still
  passes signal with the GR meter at zero (**and that position is logged — it is
  the bottom of the I1–I4 sweep**), and Output is raised 10 dB *from its default*
  (−18 → −8). Same class as the LA-2A's R37 — a control read as one thing and
  used as another — and it cost nothing only because the panel was read before
  the bounces.

- **BLACKY IS PRIMARY, AND THAT CHOICE CUTS AGAINST THE DISTORTION FIT.** Bluey
  is Blue Stripe / Rev A-B, "brighter, dirtier, more aggressive with added
  harmonic distortion and grit"; Blacky is Blackface / Rev D-E, "smoother,
  cleaner, more neutral". Blacky is right for the ballistics and the static curve
  — our four buttons plus British mode is classic 1176LN. ⚠ **But it means the
  deliberately cleaner of the two models is our `fetDrive` reference**, and
  Waves' own wording is that the Revs differ in "gain stages, time constants, and
  harmonic distortion" — so the axis where the choice most plausibly changes the
  answer is exactly the one `thd.wav` measures. **`thd.wav` is therefore captured
  on BOTH Revs** (3 extra bounces). Ballistics on both would double the matrix
  and is left as an open question.

- **⚠ FETISH'S OVERSAMPLING IS A HIDDEN TOGGLE BEHIND THE LOGO AND DEFAULTS
  OFF.** Nothing on the panel shows its state. It must be **ON** for the matrix:
  our kernel runs the gain cell and FET stage at 4× because the un-oversampled
  path measured **−47 dBc of folded product on a 9 kHz tone** at the default
  `fetDrive` and **−80 dBc with the FET stage off entirely** — the residue of the
  gain multiply alone, since the detector is unsmoothed and the cell tracks the
  waveform. Capturing an aliasing reference against a non-aliasing model puts
  folded products into the THD columns at frequencies that are not harmonics of
  anything. ⚠ **A hidden toggle with no panel state is a provenance hazard of the
  first order**: a matrix captured half each way reads as scatter and **no number
  in it says which rows were which**, so it is logged per capture rather than per
  reference. One extra bounce captures `thd.wav` both ways — the closest thing
  available to an independent check on whether our own 4× is enough.

- **THE NULL TEST GAINED A FIFTH BOUNCE AND IT IS THE MOST VALUABLE ONE.**
  `thd.wav` at two Input positions with zero GR at both, FETish only: if the
  output level is the same, the compensation is real and Finding 1 holds; if it
  rises, the manual is wrong and FETish becomes a full reference for the Input
  law after all. Either answer reshapes the matrix, for one bounce. Totals are
  now **45 bounces for CLA-76 and 39 for FETish**.

### FET Punch — the null-test reader (first fitter)

`npm run fet:null` reads the Step 1 bounces and reports the verdicts;
`npm run fet:null:selftest` proves it against synthetic captures whose answers
are known. Shared capture-side library alongside it: `lib/probeCapture.js`
(rate check, bypass check, mute detection, alignment, preflight) and
`lib/harmonics.js` (exact-bin DFT, dBc, the stimulus-floor comparison).

⚠ **THE VERDICTS ARE THE PRODUCT, NOT THE ARITHMETIC**, and the self-test found
three wrong ones before any reference was captured. Each would have been acted
on by spending or not spending thirty-five bounces.

- **⚗ GAIN REDUCTION WAS COMPUTED ACROSS TWO CAPTURES INSTEAD OF WITHIN ONE, so
  it carried the insertion gain.** The headline of the most important comparison
  in the protocol — THD against dB of GR — reported **−22.63 dB of reduction on
  a reference whose real reduction was 11.0 dB**. Fixed by measuring down from
  each capture's OWN open gain (its quietest tone, below threshold at any Input
  position the null test uses), so the Input position and any insertion trim
  drop out.

- **⚗⚗ A COMPRESSOR WITH NO SATURATOR WAS REPORTED AS A SATURATOR.** Our kernel
  at `fetDrive: 0` — no waveshaper in the path by construction — still reads
  **0.020 % THD at 10.9 dB of reduction**, and the reader called it "distortion
  rises with compression, the nonlinearity lives with the gain cell". It is the
  unsmoothed full-wave detector modulating the gain at 2f: a tone times a 2f
  modulation puts sidebands at f and 3f, so **odd orders only**, H3 at −74.2 dBc
  with H2 84 dB below it. ⚠ **The same signature LAEA showed with Peak Reduction
  engaged** and the log already recorded. Fitting `fetDrive` to it would put a
  saturator where a ripple is. `harmonicBalance` now separates them.

- **⚠ AND THE EVEN/ODD TEST HAD TO BE DOMINANCE, NOT PRESENCE.** First cut asked
  whether any even harmonic sat above the stimulus's own floor — but the
  stimulus's H2 is near **−311 dBc**, so a capture's H2 at −158 qualifies while
  carrying no energy worth the name, and the ripple case was still called a
  saturator. The test is now a 10 dB margin between the strongest odd and the
  strongest even: the ripple measures **84 dB**, a real asymmetric shaper
  measures **3.7 dB the other way**.

- **A TRANSPARENT CAPTURE WAS REPORTED AS A BYPASSED PLUGIN.** Bit-identity is
  the right bypass test in general, but a reference with no output stage, at a
  setting with no reduction and no makeup, genuinely returns its input — ours
  does. Two synthetic captures were flagged bypassed while **null4 from the same
  "plugin" showed 11.23 dB of reduction in the same run**. null4 is the
  disambiguator, which is what it is in the matrix for, so it is now read first
  and its verdict gates the others.

- **⚗ ALIGNMENT WAS BIASED BY ITS OWN SMOOTHER, BY 332 SAMPLES.** The capture is
  rectified and smoothed to get an envelope; the reference needs no smoothing
  because `buildProbe` hands back the exact amplitude. Comparing smoothed to
  unsmoothed asked the search to absorb the one-pole's group delay as capture
  latency: on a capture with **no offset at all** it reported **332 samples,
  3.5 ms at 96 kHz**, and injected offsets of 0 / 137 / 4096 came back as
  332 / 469 / 4428 — right spacing, wrong origin. Harmless for a THD window
  0.8 s inside a 3 s tone; **fatal for a ballistics fit, where 3.5 ms is longer
  than every attack time this unit has.** Smoothing both sides drops it to ~12
  samples. ⚠ **Still not enough for ballistics**: at a 4 kHz probe and 96 kHz
  there are 24 samples per period, so ±12 sits exactly at period ambiguity. The
  fix when it is needed is to refine against a **step edge** — broadband, placed
  on a zero crossing — rather than the periodic tone. Not built; building it
  against a real capture beats guessing.

- **AND IT WAS 29× TOO SLOW, WHICH ONLY SHOWED UP AS A TEST TIMEOUT.** The lag
  search ran every 8th lag across the whole range at a 128-sample stride —
  240 M operations, **6 s per capture**, ~60 s for a null-test run and past the
  suite's timeout. Multi-resolution (256/32/4/1 with matching strides) costs
  about 3.6 M for the same answer: **6 s → 0.21 s**. The coarse step is safe
  only because the envelope smoother is 5 ms; sharpen that and the step comes
  down with it.

- **THE TWO DISTORTION QUESTIONS ARE SEPARATE AND THE REPORT NOW ASKS BOTH.**
  THD rising with **level at zero GR** is a static/output-stage saturator; THD
  rising with **reduction** is a gain-cell one. Our own kernel shows the first
  plainly — gain flat to 0.002 dB across all five tones while THD climbs
  0.006 → 0.089 % over 24 dB — and a report saying only "linear" would have
  hidden it completely.

- **⚠ `lib/probeCapture.js` DOES NOT REPLACE THE COPIES IN
  `la2a-ballistics.mjs`, deliberately.** Those are written against a
  module-level 44.1 kHz constant; these take the rate as an argument. Merging
  them would be an unverifiable refactor — `data/corpus/la2a-ballistics/captures/`
  is gitignored and empty in a fresh clone, so there is no way to prove the
  LA-2A fitting path still behaves. The stimulus side WAS merged, because its
  output is checkable byte-for-byte and all 23 files were.

### ⚗ FIRST REAL CAPTURES — Waves CLA-76 (Blacky), null test bounces 1-4

Capture hygiene is exact: 96 kHz / 32-bit float / mono, durations matching the
stimulus to the sample (26.60 s and 44.60 s), demo mutes landing at **20.02 and
40.02 s** — dead on the scheduled grid, so the bounces started at sample 0.
**Analog confirmed OFF**: 50 and 60 Hz sit at −388 dBFS (numerical zero) and the
demo mute is true digital silence. Nothing to re-bounce.

- **Insertion gain −9.65 dB, flat to 0.024 dB across 24 dB of level.** The
  no-compression gain path is linear.

- **OUTPUT IS A CLEAN MULTIPLY, AND IT SAYS MORE THAN THAT.** +10.34 dB for the
  10 dB dialled, and **every harmonic unchanged in dBc to 0.1 dB**. A shaper fed
  10 dB hotter would produce more; this one produces exactly as much. So the
  distortion is generated **upstream of Output**, which is our topology —
  waveshaper first, output gain after — confirmed rather than assumed.

- **A STATIC, EVEN-ORDER-DOMINANT SATURATOR IS IN CIRCUIT.** THD 0.012 % at
  −39.7 dBFS out rising to 0.186 % at −15.6, i.e. **0.99 dB of THD per dB of
  level** — the square-law signature. H2 leads H3 by a constant 9.2 dB.

- **⚗⚗ AND THERE IS NO GAIN-CELL DISTORTION AT ALL. THIS IS THE OPPOSITE OF THE
  LA-2A AND MUST NOT BE CONFUSED WITH IT.** The static law fitted from null1,
  where nothing is compressing, predicts **every** null3 tone to within
  **0.9 %** — including the tones carrying 3.1 and 8.2 dB of gain reduction.
  Distortion is a function of level at the shaper and nothing else. For
  OptoSmooth the finding was the reverse (the cell, rising with reduction) and
  it took two years and a published paper to correct; **that finding does not
  transfer to this unit.**

  Our own `fetDrive` shaper already sits after the gain cell and is driven by
  level, so **the topology is validated and only the drive constant is left to
  fit.**

- **⚠⚠ THE READER'S FIRST VERDICT ON THIS WAS WRONG, IN EXACTLY THE WAY THE
  PROTOCOL EXISTS TO PREVENT.** It reported "distortion rises with compression —
  the nonlinearity lives with the gain cell". On `thd.wav` **the loudest tones
  are also the most compressed**, so within one capture level and reduction are
  confounded and cannot be separated. The comparison is now a RESIDUAL against
  null1's static law **at matched output level**, which is the control it needed;
  uncontrolled, it would have fitted `fetDrive` to a mechanism that is not there.
  ⚠ The self-test had passed on this: our own kernel has *both* mechanisms, so a
  confounded verdict looked right on synthetic data and only a real reference
  with one mechanism exposed it.

- **⚠ AND FITTING A LAW THROUGH FIVE ZEROS PRODUCED A RESIDUAL OF 2,895,331 %.**
  Our kernel at `fetDrive: 0` has no static distortion to fit; the regression
  divided by nothing. Guarded — below 0.005 % there is no law and the reader
  says so.

- **⚠ OPEN QUESTION: H3 SCALES LIKE H2, WHICH A MEMORYLESS POLYNOMIAL DOES NOT
  DO.** In dBc, H2 rises 1.0 dB per dB of level (correct for a quadratic term)
  and **H3 also rises 1.0** where a cubic term would give 2.0. H5 likewise. The
  residual has a fixed harmonic shape whose amplitude grows as the square of
  level. Recorded rather than explained — it is the static-curve fit's problem,
  and it may mean our memoryless asymmetric `tanh` is the wrong shape rather
  than the wrong constant.

- **⚠ TWO LIMITATIONS IN THIS BATCH, BOTH CHEAP TO FIX NEXT TIME.** null3 reached
  only **8.17 dB** of reduction and only **two of five tones** compressed by more
  than 2 dB, so the GR axis is thin. And **three of five null3 rows sit above
  null1's measured level range**, so the law is extrapolated by up to 5 dB there
  — defensible on a law that fits its own five points to 0.3 % over 24 dB, but
  it is extrapolation. The protocol now asks for null1 at the **highest** Input
  that still reads zero GR, so the two captures' level ranges overlap.

### ⚗⚗ FETish null test — AND THE TWO REFERENCES ARE NOT THE SAME MACHINE

Captures clean (96 kHz / 32-bit float / mono, exact durations). Five bounces:
null1-4 plus **two** null5 Input positions, giving four Input positions in all.

- **⚗ FETISH'S INPUT IS FULLY COMPENSATED — CONFIRMED ACROSS FOUR POSITIONS.**
  Open gain (the quietest tone, below threshold everywhere) reads **−0.000 dB at
  all four**, while the loudest tone in those same captures goes 0 → 8.55 →
  15.07 dB of reduction. The knob travelled its useful range and the
  uncompressed level never moved. Finding 1 holds: FETish's Input is a **drive
  offset**, not an input gain.

- **⚗ AND CLA-76'S IS A REAL GAIN: +13.20 dB** of open-level change between its
  null1 and null3. That is the hardware's behaviour and ours. ⚠ **The two
  references are opposite on the control our whole gain-staging model is built
  around.**

- **⚠ THE COMPENSATION TEST DID NOT NEED BOUNCE 5 AT ALL.** null3 is null1 with
  only the Input moved — which is exactly what bounce 5 asks for — so the
  question was answerable from bounces 1-4. The reader now treats every
  Input-only bounce as a position and reads them together; null5 variants
  (`null5a_`, `null5b_`) add positions rather than being the sole route.

- **⚗⚗ THE STATIC SHAPER SITS ON OPPOSITE SIDES OF THE GAIN CELL IN THE TWO
  REFERENCES, AND ONLY ONE MATCHES US.** Tested by predicting ΔH2 (dBc) between
  two Input positions under both hypotheses — before the cell, ΔH2 = k·Δopen for
  every tone; after it, ΔH2 = k·(Δopen − GR), falling away as the tone
  compresses:

  | | rms error, BEFORE | rms error, AFTER |
  |---|---|---|
  | CLA-76 | 3.94 dB | **0.07 dB** |
  | FETish | **0.00 dB** | 26.09 dB |
  | our kernel | 5.82 dB | **0.03 dB** |

  **CLA-76 is our topology; FETish is not.** FETish's H2 is *bit-identical*
  across all four Input positions — the shaper sees the compensated input, and
  the cell scales fundamental and harmonic together afterwards, so the ratio
  survives 15 dB of reduction untouched.

  ⚠ **THE FIRST VERSION OF THIS TEST GOT CLA-76 RIGHT BY LUCK.** It asked only
  whether H2 changed at all. On a reference whose Input is a real gain, a shaper
  on EITHER side sees a different level and H2 moves either way — change alone
  cannot separate the hypotheses. It has to be the quantitative comparison.

- **⚠ AND FETISH'S CURVE IS THE WRONG SHAPE, NOT JUST THE WRONG DRIVE.** H2
  moves **3.00 dB per dB of level** where CLA-76 moves **0.99** and a memoryless
  quadratic term gives 1.00. Its odd orders move 4.0. The leading nonlinear
  terms are 4th/5th order — an almost perfectly flat curve that only bends at
  the top — and **no value of `fetDrive` will reproduce it** with our asymmetric
  `tanh`.

- **WHAT FETISH ADDS UNDER COMPRESSION IS A PURE ODD-ORDER RIPPLE, FLAT WITH
  DEPTH.** H3 goes from the floor to **−52.6 dBc** and then does not move:
  −54.0 / −52.5 / −52.6 / −52.7 at 1.6 / 6.1 / 10.6 / 15.1 dB of reduction,
  with H2 unchanged throughout. THD sits at **0.24 % at every depth**. That is
  the detector's 2f modulation, not a saturator — the discriminator built for
  exactly this case earned its place on the first real capture that showed it.

- **⚠ THE READER PRINTED "187,576 % MORE DISTORTION THAN LEVEL ACCOUNTS FOR".**
  Arithmetically true, useless to read, and it buried the finding. FETish's
  static law predicts 0.0004 % where 0.2417 % was measured, because the fit had
  been run through readings at the **float noise floor** (1.6e-5 % at the
  quietest tone). Points below 5e-4 % are now excluded, three real points are
  required, and a prediction under 5 % of the measurement reports an absolute
  split instead of a ratio.

- **⚠ AND THE OPEN-GAIN GUARD CRIED WOLF ON A GOOD CAPTURE.** It asked the two
  quietest tones to share a gain — but in null3 the SECOND tone legitimately
  compresses (1.63 dB) while the quietest does not. It is a slope test now: the
  bottom step must be markedly shallower than the steps above it, which is what
  "below the knee" actually looks like.

**WHERE THIS LEAVES THE FIT.** For `fetDrive` and the static curve, **CLA-76 is
the reference** — right topology, right curve shape, and a clean square-law to
fit. FETish cannot speak to that stage at all. FETish remains the better
reference for **ballistics** (continuous knobs reading in µs and ms). That
splits the primary reference by constant rather than by plugin, which is
defensible because they are measuring different things — but it must be recorded
as a split, not presented as two references agreeing.

### ⚗⚗ FETISH'S STATIC CURVE, FITTED — AND IT IS A DEGREE-5 POLYNOMIAL

`npm run fet:curve` fits a reference's memoryless transfer curve from its null1
capture (the bounce with no gain reduction anywhere in it, so the capture is the
curve applied to a known tone and nothing else). `npm run fet:curve:selftest`
proves it against curves we chose ourselves.

**THE RESULT:**

```
f(x) = x − 0.0100·x⁴ + 0.0100·x⁵          (c1 = 0.99998)
     = x − 0.01·x⁴·(1 − x)
```

Fitted jointly over all five tone levels. Verified by rendering the fitted curve
through the same tones: **H2 matches to 0.1 dB at every level** (−136.0 / −118.0
/ −100.0 / −82.0 / −64.0 measured and fitted alike), H4 within 0.5 dB, worst
error over 17 usable readings **1.39 dB**. ⚠ **AND IT EXTRAPOLATES**: fitted
without the −6 dBFS tone and asked to predict it, worst error **1.41 dB**. A
level-dependent mechanism fits every level individually and fails that.

- **THE ORDERS ARE READ FROM THE DATA, NOT ASSUMED.** A term of order n makes
  harmonics rising (n−1) dB per dB of level, of its own parity, at or below n.
  FETish measures H2 3.00, H3 4.04, H4 3.02, H5 4.09 — orders 4 and 5 — and
  **H6 through H9 sit at the float noise floor**, which is what a degree-5
  polynomial and nothing else looks like. The corroboration is exact:
  H4/H2 measures **−12.04 dB** against a pure x⁴ term's **−12.04**.

- **⚠ THE COEFFICIENTS ARE −0.01 AND +0.01 TO FOUR FIGURES.** Almost certainly
  the plugin's own design constants rather than a fit artefact.

**THREE TRAPS, EACH OF WHICH PRODUCED A PLAUSIBLE WRONG ANSWER:**

- **⚗ FITTING AGAINST THE RAW STIMULUS.** A memoryless polynomial cannot express
  a delay, and the capture has one (3 samples of measured lag, plus whatever
  fractional shift the plugin's filtering adds). Residual **−14.1 dB** and a
  linear term of **0.980** on a plugin that is unity to five decimals. Rebuilding
  the input as a sine at the OUTPUT's fundamental phase absorbs any pure delay
  and takes the residual to −70 dB.

- **⚗⚗ NOT MEAN-CENTRING, WHICH HALVED THE FOURTH-ORDER TERM.** An x⁴ term
  carries DC — 3A⁴/8 on a sine — and the capture does not. Uncentred least
  squares trades real fourth-order amplitude away to avoid adding DC that is not
  there: **c₄ came out 2.06× too small**. The tell was that fitted H2 and H4 were
  low by **exactly 6.3 dB at every level** — the right shape at the wrong
  amplitude, which is what a scale error looks like and a shape error does not.

- **AN ILL-CONDITIONED MONOMIAL BASIS.** Fitting orders 1-7 gave c₄ = −0.070 and
  c₆ = +0.136; orders 1-5 gave c₄ = −0.022. Unstable, because the high terms were
  fitting noise. Choosing the basis from the harmonic slopes, and fitting every
  level at once, removes it.

### ⚠⚠ AND A CORRECTION: CLA-76'S CURVE IS NOT MEMORYLESS

The earlier entry said CLA-76 was the reference for `fetDrive` — "right
topology, right curve shape, clean square-law to fit". **The topology half
stands; the curve half does not.**

CLA-76's harmonics ALL rise together at ~1.0 dB per dB: H2 0.99, H3 0.99,
H5 1.00, H7 0.99, H9 1.00. H2 at 1.0 is a clean quadratic term. **H3 at 1.0 is
impossible** — a cubic term gives 2.0. Every harmonic rising together means the
distortion residual has a fixed SHAPE whose amplitude grows as the square of
level: a drive following an envelope, or hysteresis. **Not a curve.**

⚠ **Our own shaper is memoryless too, so this is not a `fetDrive` value we are
missing — it is a mechanism we do not have.** No static shaper of any shape
reproduces CLA-76's distortion.

- **⚠ THE FIRST VERSION OF THE FITTER HAD NO SUCH CHECK AND PRODUCED A
  CONFIDENT-LOOKING NUMBER.** It silently dropped the four harmonics its basis
  could not generate, fitted `x + c₂x²`, and reported a worst error of
  **257 dB** — against harmonics the basis cannot produce at all. It now refuses
  to fit when the slopes are inconsistent with any polynomial, and says why.

**SO THE PREFERENCE FOR FETISH IS BETTER SUPPORTED THAN WHEN IT WAS MADE.**
FETish's static curve is exactly fittable by a memoryless shaper — which is what
we have — and CLA-76's is not.

**⚠ ONE SHIPPING CAVEAT: THE POLYNOMIAL IS UNBOUNDED.** Deviation from linear is
0.00 at x = 1 and 0.02 at x = −1, but it reaches +0.16 at x = 2 and **+7.70 at
x = 4**. `inputDrive` can push the shaper's input well over unity, so landing
this in the kernel needs a clamp or a blend back to linear above about |x| = 1.5.
Our `tanh` is bounded by construction and this is the one property it has that
the fitted curve does not.

### ⚗ THE MEASURED CURVE IS IN THE KERNEL

`fetCurve: 'poly'` (default) is the FETish curve; `fetPosition: 'preCell'`
(default) puts it where FETish's measured. `FET_LEGACY_PATCH`
(`{fetCurve:'tanh', fetPosition:'postCell'}`) reproduces the previous kernel and
is pinned **bit-identical** against a render of the pre-change code.

- **AGAINST THE CAPTURE, 0.91 dB WORST ERROR ON H2/H3 ACROSS 24 dB.** And the
  contrast with what shipped before is the whole point: at −30 dBFS the old
  `tanh` made **−61 dBc of H2 where FETish makes −136** — 75 dB more distortion
  at a level where the unit is doing nothing. That is the "dirty when it isn't
  working" behaviour the new curve removes.

- **IT IS ALSO FASTER.** 20 s mono at 44.1 kHz, best of 5: poly/preCell **211 ms
  (95x realtime)**, poly/postCell 196, legacy tanh 244, shaper bypassed 195. A
  polynomial is cheaper than `Math.tanh`, so the voicing change bought throughput
  against the dev-log baseline of 268 ms / 75x.

- **ONE SHAPER ENTRY POINT FOR BOTH PATHS.** The oversampled and base-rate loops
  each carried their own copy of the `tanh` expression; a third copy would have
  made a curve change a three-place edit. `_shapeFet` is the only place a curve
  is evaluated now, so the measurement path cannot drift from the render path.

- **THE UNBOUNDED TAIL IS GUARDED.** Past |x| = 1 the polynomial continues
  linearly at its own edge slope — C1-continuous, so no corner to alias.
  Unguarded it returns **11.70 at x = 4**; guarded, 4.03. The `tanh` was bounded
  by construction and this is the one property it had that the fit does not.

### ⚗⚗ AND IT SURFACED A REAL DEFECT IN THE AUTO-MAKEUP, WHICH IS NOW FIXED

`computeFET1176AutoMakeupDb` rendered its wet path at **`oversample: false`** — a
cheaper and DIFFERENT algorithm from the one apply ships. So the makeup was
solved against a render nobody hears, and apply came out under the target while
the live preview, which runs in the real oversampled path, reported the higher
figure.

- **MEASURED ON THE narration FIXTURE: 0.58 dB ON THE OLD tanh, 0.77 ON THE NEW
  CURVE.** ⚠ **The test tolerance was 0.6 dB — it had been accommodating the
  defect by 0.02 dB.** The `tanh` squashed peaks hard enough to nearly hide it;
  the measured polynomial is close to linear at these levels and passes the
  difference straight through, which is what exposed it.

- **⚠ THE LATENCY IS WHY IT WAS AVOIDED, and it is the part to get right.**
  Oversampled, the kernel delays by `latencySamples`, and the solve pairs
  `dry[i]` with `wet[i]` sample for sample — a 50-sample slip compares a
  transient against the silence before it. The input is padded by that many
  samples so the whole tail renders, and the delay is dropped off the front.

- **LIVE AND OFFLINE NOW AGREE TO 0.00 dB** at Input 40 / 55 / 75, **on both
  curves** — the legacy path was 0.58 dB out and is now exact too. Tolerance
  tightened 0.6 → 0.1 dB, so it guards rather than accommodates.

- **THE COST IS REAL AND IS THE USER'S CALL:** the solve renders oversampled now,
  **327 ms for a 30 s selection against ~90 ms before**. The dev log's full
  measurement path was 417 ms, so this moves the DSP half of it. Exactness was
  chosen over speed because a preview that disagrees with apply is the failure
  this whole tracker exists to avoid.

### ⚗⚗ THE DIAL TABLE WAS BUILT AT A HARDCODED INPUT, AND THE STATISTICS ARE
### DEPTH-DEPENDENT

Asked how exactly the 12 dB target needs to be hit on a VU meter with no digital
readout. It does not need to be hit at all — but answering that found the fitter
comparing at the wrong depth.

- **⚠⚠ OVERSHOOT MOVES MORE WITH DEPTH THAN IT DOES ACROSS THE WHOLE DIAL
  RANGE.** Measured at attack dial 4: **1.93 dB at 2.3 dB of reduction to 8.02 dB
  at 11.4** — a 6 dB spread, against 4.8 → 1.0 dB from dial 1 to dial 7 at a
  fixed Input. `ourDialTable` was built at `inputDrive: 55` (≈4.9 dB) regardless
  of the capture, so a reference taken at ~12 dB would have landed clean off the
  top of the table and been reported as **"OUTSIDE OUR RANGE, slower than dial
  1"** — a confident finding about `ATTACK_SLOWEST_S` caused entirely by a depth
  mismatch. Release t63 is far less sensitive (406 → 358 ms, 12 %) but not
  immune. The table is now built at the Input that drives our kernel to the
  reduction the capture actually reached.

- **⚠ AND THE DEPTH MATCH HAD TO USE THE SAME MEASUREMENT AS EVERYTHING ELSE.**
  First cut bisected on the kernel's internal `grDb` from a plain tone; the
  reference's comes from the analysed trace. They differ by hundredths of a dB —
  one is an instantaneous envelope value, the other a peak-sampled average — and
  that was enough to move the solved Input 0.8 knob units and **the reported
  attack dial by a whole dial**. Bisecting on the analysed reduction instead, on
  an 11 s single-burst plan rather than the 83 s stimulus, puts the known dials
  back at 1.90 / 4.00 / 5.00 / 6.00.

- **AND "OUTSIDE OUR RANGE" NOW HAS TO CLEAR A MARGIN OF ONE DIAL STEP.** A
  target a hundredth of a dB past the endpoint was being reported as a finding
  about the endpoint constant. Inside a dial step it is the endpoint plus noise,
  and the depth match feeding the table is itself only good to a fraction of a
  knob unit.

### ⚗ OUTPUT LEVEL IS IRRELEVANT UNTIL IT CLIPS, AND THEN IT IS NOT

Output is a clean multiply after the FET and the trace is recovered by division,
so a constant output gain cancels: measured across 24 dB of Output, reduction
6.229 dB, overshoot 4.714 dB and release t63 381.6 ms are identical **to three
decimal places** at every position.

⚠⚠ **48 SAMPLES OVER FULL SCALE TOOK OVERSHOOT FROM 4.714 dB TO 1.843.** The
overshoot IS the peak that escapes compression, which is exactly the sample that
clips first — so the one statistic the attack fit rests on is the one a clip
destroys, from a clip nobody would hear. Reduction and release t63 were untouched
at 6.229 dB and 381.6 ms, so nothing else in the report warns about it.

### ⚠ THE DIAL SEARCH COULD NOT FAIL, AND A CONTINUOUS KNOB IS WHAT EXPOSED IT

Asked whether a continuous attack/release control (like FETish's) would need a
different fitter. It does not — but the question surfaced a real defect in the
one that exists.

**The METHOD is unchanged and still necessary.** Matched measurement exists to
cancel the ~2.9x bias between a measured t63 and the constant behind it, and
that bias is a property of the MEASUREMENT — a bare rectifier whose target is
over threshold only near the waveform peaks — not of whether the control has
detents. Both sides go through the same analysis either way.

**What changes is the SEARCH, and it gets simpler rather than harder.**

- **⚠⚠ AN ARGMIN OVER SEVEN DIALS CANNOT FAIL.** `bestDial` returned the nearest
  and printed it with no residual and no range check, so a reference SLOWER than
  our slowest came back as a confident "dial 1" and one faster than our fastest
  as "dial 7" — either of which reads as a successful fit. ⚠ That outcome is
  live: `ATTACK_SLOWEST_S` / `ATTACK_FASTEST_S` have no provenance but a
  datasheet, and Waves' own wording is that Bluey and Blacky differ in **time
  constants**, so a reference off the end of our range is one of the more useful
  things these captures could say. It now names the endpoint constant and calls
  it a finding rather than a dial.

- **AND THE FRACTIONAL DIAL IS THE CONTINUOUS ANSWER, FOR FREE.**
  `dialToSeconds` already takes a float and interpolates geometrically, so 3.4
  is a real setting; a knob reading in microseconds is the same law with the
  same endpoints, minus the detents. The fitter interpolates on the MEASURED
  statistic (what both sides share, not on time) and prints the dial to two
  decimals with its equivalent µs/ms. Verified against the synthetic captures:
  2.00, 4.00, 5.01, 6.00 for known dials 2, 4, 5, 6.

**⚠ AND IF THE KNOB EVER GOES CONTINUOUS, THE FIT BECOMES A RESIDUAL RATHER THAN
A SEARCH — which is strictly stronger.** With both sides declaring a time in
microseconds there is no mapping left to calibrate: set ours to the reference's
234 µs and measure the difference. That tests the ballistics MODEL — one-pole
attack, two-stage release, `TAIL_FRACTION` / `TAIL_MULT` — instead of
calibrating a knob law, and unlike a search it can come back wrong.

### The ballistics fitter, ready for the captures

`npm run fet:ballistics` reads `*bursts*.wav` captures and reports attack t63,
first-peak overshoot, release t63 per hold length, the tail test, and a
matched-measurement dial search against our own kernel.
`npm run fet:ballistics:selftest` proves it on synthetic captures at dials we
chose, with an arbitrary lag injected.

- **⚗ THE DEFERRED ALIGNMENT PIECE IS BUILT AND IT IS SAMPLE-EXACT.**
  `refineLagAtEdge` was noted as needed and left unbuilt ("building it against a
  real capture beats guessing"). It could be built against synthetic ones after
  all: injected lags of 0 / 7 / −13 / 50 / 137 / −200 all recover with **zero
  error**, including the −200 case where the envelope alignment was 16 samples
  out. ⚠ Envelope alignment lands within ~12 samples, which is HALF A PERIOD at
  the 4 kHz probe — a waveform correlation refined from there can lock onto the
  wrong cycle. The step edge breaks the tie because it is a broadband amplitude
  discontinuity: the one-period-away peaks correlate on the waveform but not on
  the jump. The fitter reports the **margin** to the runner-up and refuses to
  trust the attack numbers when it is thin.

- **⚠⚠ THE SELF-TEST FOUND THE FITTER REPORTING "NO TAIL" ON OUR OWN KERNEL,
  whose tail is 22 % of the reduction on a network 4x slower.** The held level
  was read over a fixed 100 ms window before the burst ended — **longer than the
  plan's shortest hold**, so on the 50 ms burst it reached back past the step and
  averaged the OPEN gain into the held level. That put its release t63 at 606 ms
  against 326-389 ms for the longer holds: an outlier pointing the wrong way,
  which inverted the tail verdict. The window is bounded by the burst now, and
  the sequence reads 312 / 326 / 371 / 389 ms — monotone with exposure, which is
  what a tail looks like.

- **AND A BURST THAT NEVER REACHED FULL REDUCTION IS EXCLUDED FROM THE TAIL
  TEST**, with its measured depth named. Releasing from a shallower depth is a
  different experiment; the question is how long recovery takes from the SAME
  place.

- **THE DIAL SEARCH IS MATCHED MEASUREMENT, NOT CONVERSION**, per the earlier
  finding that measured t63 runs ~2.9x the constant behind it with a factor that
  moves with Input, level and knee. Our kernel goes through the identical
  analysis so the bias cancels. Verified: attack dials 2 and 5, release dials 4
  and 6, all recovered exactly from captures that only declared them in a
  filename.

- **⚠ THE DIAL TABLES ARE THE ENTIRE COST OF A FIT RUN** — seven renders of the
  83 s stimulus, oversampled, per sweep — and they were being rebuilt per
  capture. Memoised on params and sweep: **88 s → 45 s**, and the full suite is
  82 s wall on four cores because it runs alongside everything else.

**The capture matrix is unchanged and ready.** `preInput` shipping does not touch
it: the ballistics live in the detector and the cell, and the shaper's position
is downstream of both.

### ⚗ WHAT `preInput` AND `postCell` ACTUALLY DIFFER BY — three axes, not one

Auditioned by ear: `preCell` worst, the other two both usable but different in a
way a single sample does not settle. Measured, they differ on three axes and
they TRADE OFF rather than being more and less of one thing.

| | `preInput` | `postCell` | `preCell` |
|---|---|---|---|
| H2 swing across the Input knob | **0.0 dB** | 36.4 | 79.6 |
| H2 slope vs SOURCE level, knob fixed | **3.01 dB/dB** | 1.83 | 3.00 |
| drive while the cell clamps | **never moves** | follows the reduction | follows it |

- **`preInput` IS CONSISTENT ACROSS THE KNOB AND STEEP ACROSS THE PERFORMANCE.**
  The shaper sees the source, so the colour is a property of how loud somebody
  actually spoke: 3 dB of H2 per dB of source level, and nothing the Input knob
  does changes it.

- **`postCell` IS THE REVERSE ON BOTH.** The shaper sees the compressed signal,
  which is a flattened version of the performance — so the colour is much more
  even across a take (1.83 dB/dB against 3.01) and it MOVES when the Input knob
  does (36.4 dB across the travel).

- **AND ONLY `postCell` BACKS OFF WHILE THE COMPRESSOR WORKS.** Measured exactly
  (no analysis window) on a −26 → −4 dBFS step at ratio 8: `preInput`'s drive
  holds at −4.0 dBFS throughout, while `postCell`'s falls −12.7 → −15.9 dBFS as
  the cell clamps — about **10 dB of H2 decaying away over the attack**, and
  ~36 dB below `preInput` once settled. The colour marks the front of a sound
  and then gets out of the way.

⚠ **AN EARLIER WINDOWED MEASUREMENT PUT THAT DECAY AT 52 dB AND THAT NUMBER IS
WRONG.** The H2 windows were 40 cycles — 20 ms at the 2 kHz probe — so a window
labelled "0.5 ms after the step" actually averaged the entire settling, and the
early rows were dominated by the pre-clamp transient. Tracking the shaper's
drive level directly needs no window and has sample resolution. **A time-labelled
row is only as fast as the window behind it.**

**SO THE CHOICE IS WHICH REFERENCE'S DISTORTION DYNAMICS TO HAVE.** `preInput`
reproduces FETish's: its measured H2 slope against source level is **3.00**,
which is what a compensated Input and a source-fed shaper give. `postCell` is
CLA-76's POSITION (rms 0.07 dB for that hypothesis against 3.94) — though not
its curve, which is not memoryless and which no static shaper reproduces.

### The curve bench, wired to the panel

`FET1176TuningPanel.vue` — two rockers (curve, position) plus a **Legacy kernel**
button, gated off in production exactly as the OptoSmooth bench is
(`localStorage['wavely:fet-bench'] = '1'`, or any dev build). Backed by
`fet1176Tuning.js`, a plain store on the same contract as `la2aTuning.js`:
module state, never serialised into a preset or an undo entry, and
`fet1176TuningOverrides()` returns **only** keys that differ — so an untouched
session produces kernel params byte-identical to those from before the panel
existed.

- **LEGACY IS ONE BUTTON, NOT TWO ROCKER POSITIONS.** "The plugin as it was
  before the capture" is a PAIR of choices — the `tanh`, after the cell — and
  either alone is a configuration that never shipped and was never voiced. The
  button writes `FET_LEGACY_PATCH`, imported from the kernel rather than
  restated, so the two cannot drift.

- **THE OVERRIDES MERGE IN `toKernelParams` AND NOWHERE ELSE**, which is what
  keeps the live worklet and the offline apply path sample-identical. Threading
  the tuning through every caller and relying on none of them forgetting is the
  alternative.

- **A BENCH CHANGE RE-MEASURES THE MAKEUP.** Both the curve and its position
  change the RENDER, and the auto-makeup is solved from the render; leaving the
  makeup where it was would show the previous curve's gain against the new
  one's peaks. On the `tanh`/MEASURED A/B that is several dB, and it would read
  as the curves differing in LEVEL rather than in colour — which is exactly the
  comparison the bench exists to make honestly.

- **⚠ AND THE EFFECT WRAPPER HAD ITS OWN COPY OF `fetDrive`'S DEFAULT, WHICH
  WENT STALE.** The kernel's moved to 1 with the measured curve;
  `FET1176_DEFAULTS` in `fet1176Compressor.js` stayed at 0.35. Since
  `toKernelParams` always sends `fetDrive`, the kernel's value never applied in
  the app — **the panel would have shipped 35 % of the curve while every test
  and script saw the whole of it.** The presets' `normalize` fallback carried
  the same stale number. Both now track the kernel.

### ⚠⚠ CORRECTION: THE "13 PRE-EXISTING TEST FAILURES" WERE A MISSING INSTALL

Reported repeatedly through this branch's work as "13 failures, identical on a
clean checkout". The clean-checkout comparison was real and the conclusion drawn
from it — that they were not caused by the change in hand — was right. **The
attribution was wrong.** `node_modules` was absent from the session container,
so every suite needing a dependency failed to load.

With dependencies installed: **1273 tests, 1273 pass, 0 fail.** The suite is 188
tests larger than the 1085 that had been running, and the repo is green and has
been throughout.

⚠ **`npm run smoke` had been reported unavailable for the same reason** and now
runs: all thirteen panels open clean, FET Punch included, with the bench panel
mounted (the smoke runs a dev server, so the gate is open).

### ⚗⚗ THE INPUT CONTRACT, RESOLVED WITHOUT ADOPTING THE COMPENSATION

**The decision: keep our Input as a real gain and keep the makeup architecture.**
That made `preCell` — FETish's own measured topology — the wrong default, and the
number says so plainly. A −6 dBFS tone, Input swept 10 → 90, H2 in dBc:

| position | swing across the knob |
|---|---|
| `preInput` (shipping) | **0.0 dB** — flat at −64.0, the reference's own figure |
| `preCell` | **79.6 dB** |
| `postCell` | 36.4 dB |
| FETish | 0.0 dB |

⚠ **FETish'S TOPOLOGY IS NOT FETish'S BEHAVIOUR ONCE IT IS BOLTED TO OUR INPUT
KNOB, AND THAT IS THE WHOLE TRAP.** FETish's Input is internally compensated, so
its audio path sits at source level whatever the knob does and its shaper sees a
FIXED drive. Ours is a real gain. Putting the shaper in the same *place* hands it
the knob's entire travel with nothing regulating it — which made `preCell` the
**furthest of the three** from the reference it was taken from. `postCell` did
better only by accident: the cell pulls down what reaches the shaper as the knob
pushes it up, regulating about half.

**`preInput` puts the shaper ahead of the input attenuator**, so it sees the
source. That reproduces FETish's saturation behaviour exactly — 0.0 dB of swing,
landing on −64.0 dBc, the reference's measured value — while leaving the Input
knob a real gain and the makeup architecture completely untouched. **No
compensation adopted.**

⚠ It is not physical: the hardware's attenuator comes first. Neither is FETish's
compensation. And it is the same reasoning `inputAlign.js` already shipped for
OptoSmooth — make the character a property of the FILE, not of a knob position.
The cost is the same one FETish carries: a quiet source gets no colour, because
the colour is level-driven and always was.

- **THE ALL-BUTTONS CLAMP IS GONE, AND IT WAS WRONG.** `polyAmount` was clamped
  at 1 on the reasoning "never deeper than what was measured" — but the fitted
  range is a range of **x**, which `POLY_XMAX` already guards, and scaling the
  coefficients only makes the curve deeper, not wider. It stays monotonic at
  1.6x depth (f' bottoms out at 1.016 across [−1, 1]). What the clamp actually
  did was flatten the top of the knob in all-buttons mode from 0.625 up —
  neutering the one mode whose point is that the FET is driven harder.

- **`fetDrive` DEFAULTS TO 1 NOW, WHICH IS THE MEASURED CURVE.** Shipping 0.35
  meant shipping 35 % of the curve we had just gone and measured: 9 dB less H2
  than the reference at −6 dBFS. 0.35 was calibrated for the `tanh`, where the
  knob also moved the asymmetry bias and the whole travel was far dirtier
  (H2 −38 dBc at 0.35 against this curve's −73).

### ⚠ WHAT THE INPUT CONTRACT USED TO COST US (superseded by `preInput` above)

With the shaper before the cell and our Input still a REAL gain, the shaper is
driven by the Input knob. On a −6 dBFS tone its H2 runs **−136 dBc at Input 0,
−90 at 30, −67 at 50, −46 at 70** — so the Input that makes the curve audible is
the same Input that compresses hard. **FETish's compensation decouples those two
and ours does not.**

- Two factory presets sit at inputDrive 70-75, which puts the shaper's input past
  unity and into the linear continuation — so they distort **less** than the
  reference, not more.
- ⚠ **The null-reader self-test cannot build a probe for our own shipping
  configuration because of this**: at an Input low enough for zero gain
  reduction the shaper makes nothing measurable, and `thd.wav` has no zero-GR
  operating point that reaches it. Recorded in the script rather than worked
  around.

**The five factory presets are deliberately NOT re-voiced.** `fetDrive` scaled a
`tanh` drive and now scales a measured curve where 1 IS the reference; the stored
numbers carry across arithmetically and not in voicing. Matching the old
distortion amount would undo the change rather than preserve the preset, and
re-voicing twice is worse than once — the same reasoning that held the LA-2A
presets back through its taper re-fit.

- **Still not built:** the ballistics fitter, and the Input-compensation decision. The recovery is proved against a
  kernel whose constants are known before it is pointed at one whose constants
  are not, and that ordering is the point. Also still open: `LA2A_LEGACY_PATCH`
  has no FET counterpart, so a retune would change every existing FET Punch
  render with no way back, and the five factory presets in
  `src/audio/pluginPresets/fetPunch.js` are calibrated against today's kernel —
  the Scheps inheritance bug (which shipped 4× the intended gain reduction) is
  the precedent for what happens when that is not handled deliberately.

### ⚗⚗ THE TRANSIENT LIMB IS SETTLED, AND IT UNCOVERED A THIRD LIMB NOBODY WAS CONTROLLING FOR

`transients.wav`, four rates, both references at a matched depth with a validated
control. **Neither reference keys its release on transient density.**

| | depth dB | sustained | 2 Hz | 5 Hz | 25 Hz | 100 Hz | density spread |
|---|---|---|---|---|---|---|---|
| CLA-76 (dial 4) | 10.2–10.3 | 1149 | 1153 | 1150 | 1145 | 1143 | 0.9 % / 10 ms |
| FETish (234 ms) | 18.5–19.0 | 96 | 96 | 96 | 96 | 94 | 2.4 % / 2 ms |

Against our own tailed kernel at 10.1 % / 38 ms and 0.1 % with the tail off, on
the identical contrast. So the test resolves it and both are flat.

Combined with the burst results, that gives: **CLA-76 lengthens with exposure and
not with density. FETish does neither.**

**⚠ BUT FETish'S RELEASE IS NOT A FIXED TIME CONSTANT, AND THE PLANS WERE BUILT
SO THAT NEITHER COULD SEE IT.** Both `bursts.wav` and `transients.wav` hold depth
constant *within* a capture — deliberately, because depth confounds the
comparison they each make. Across three FETish captures at essentially the same
release knob (234–235 ms), depth was the thing that varied:

| depth | release t63 |
|---|---|
| 4.93 dB | 23 ms |
| 14.08 dB | 85 ms |
| 19.04 dB | 96 ms |

A pure exponential recovers 63 % of its reduction in τ **regardless of how deep
that reduction was**, so a depth-invariant t63 is what a fixed release predicts
and this is not it — it moves 4×. That is program dependence, keyed on the
amount of gain reduction, which is arguably the most literal reading of the
hardware description: *"during heavy, continuous compression the circuit
automatically lengthens the release."* **Heavy is depth.**

Our own kernel does not do this. Measured earlier over 2.3 → 11.4 dB, its release
t63 moves 406 → 358 ms — 12 %, and in the *opposite* direction.

⚠ THREE POINTS FROM THREE SEPARATE CAPTURES IS A SIGNAL, NOT A MEASUREMENT. The
attack knob differed across them (126 / 38 / 120 µs) and so did the Input. It
needs a controlled sweep before anything is fitted to it — which costs no new
code, because `bursts.wav` at a fixed attack and release with Input swept is
exactly that experiment, and the report already prints depth and release t63 per
capture.

⚠ ALSO NOTE FETish'S 0.55 dB DEPTH SPREAD ACROSS THE RATES, monotone with rate
(19.04 at 2 Hz to 18.48 at 100 Hz — the 5 ms on-period at 100 Hz is marginal for
a full re-attack). Given the depth sensitivity above, that spread is the likelier
cause of the 2 ms density reading than density is. The flat verdict is cleaner
than the number makes it look.

**Consequence for the fit: `TAIL_FRACTION` / `TAIL_MULT` still must not be zeroed
to match FETish.** The earlier reason was that the hardware behaviour is
documented and FETish's omission is a modelling gap. The reason now is stronger —
FETish is not a fixed-release compressor at all, so "match FETish" does not mean
"remove program dependence", it means implement the limb FETish actually has,
which is not the limb we implemented.

### ⚗⚗⚗ CONFIRMED UNDER CONTROL: FETish'S RELEASE IS SCHEDULED ON DEPTH, AND OURS IS NOT

Four `bursts.wav` captures, identical knobs (`a121_r234`), Input the only thing
moving. The signal from the three scattered captures holds:

| reduction | release t63 |
|---|---|
| 6.18 dB | 30 ms |
| 13.96 dB | 70 ms |
| 17.51 dB | 93 ms |
| 21.86 dB | 139 ms |

**The control that makes this a measurement rather than an artefact:** our own
kernel over the same plan and the same analysis, release knob fixed at dial 4.

| depth | ours, tail on | ours, TAIL_FRACTION 0 |
|---|---|---|
| 5.09 dB | 390 ms | 233 ms |
| 9.04 dB | 368 ms | 233 ms |
| 12.08 dB | 356 ms | 233 ms |
| 14.30 dB | 350 ms | 233 ms |
| 16.48 dB | 346 ms | 233 ms |

A fixed exponential reads **233 ms at every depth, to the millisecond** — which is
what the maths says it must, since recovering 63 % of a reduction takes one time
constant however deep the reduction was. The analysis does not manufacture depth
dependence. And with our tail on, t63 *falls* 11 % across the range: our program
dependence runs the OPPOSITE way to FETish's, and 40× weaker.

Shape, fitted to the four points:

| law | R² |
|---|---|
| `t63 = 16.9 * exp(0.098 * D)` | **0.995** |
| `t63 = 3.44 * D^1.17` | 0.969 |
| `t63 = -17.2 + 6.74 * D` | 0.965 |

Exponential, doubling about every 7 dB.

⚠ **DO NOT FIT τ(D) BY REGRESSING THAT CURVE.** Those are *measured t63* values.
Once the constant is scheduled on depth it changes DURING the recovery as the
reduction decays, so the recovery is not a pure exponential and measured t63 is
no longer the constant behind it. The law has to be fitted the way everything
else here was — parameterise the kernel, run it through the identical analysis,
and match the measurement. Regressing the table directly is the same class of
error as dividing out the release "bias" that turned out to be our own tail.

**Where this leaves the three limbs:**

| | exposure (`bursts`) | density (`transients`) | depth |
|---|---|---|---|
| documented 1176 | lengthens | quick after transients | "heavy compression" lengthens |
| CLA-76 | ✓ lengthens | ✗ flat | not yet measured |
| FETish | ✗ flat | ✗ flat | ✓ **4.6× over 6→22 dB** |
| our kernel | ✓ lengthens | ✓ but backwards | ✗ 11 %, backwards |

So `TAIL_FRACTION` / `TAIL_MULT` are not merely unsupported by FETish — they
implement a different limb from the one FETish has, in the wrong direction on the
one limb both touch. Fitting to FETish means a release constant scheduled on
reduction depth, which is a topology change, not a retune, and needs a legacy
patch on the `FET_LEGACY_PATCH` precedent.

⚠ **TWO OF THE FOUR CAPTURES CANNOT SUPPORT AN ATTACK COMPARISON.** At 17.51 and
21.86 dB our Input knob clipped at 16.27, so both fell back to the same table and
both reported dial 2.44 — the tool flagged it. Their *release* readings are sound
(they come from the capture alone), the dial matches are not. Second confirmation
that `IN_DRIVE_MIN_DB` / `IN_DRIVE_SPAN_DB` is short of the reference's range.

⚠ Overshoot also saturates near 14 dB — 13.28 at 13.96 dB of depth, then 13.99 at
both 17.51 and 21.86. Whatever the cause, overshoot stops discriminating above
roughly 17 dB, so the attack fit should not be run at depths beyond that until it
is understood.

### Depth-scheduled release, behind a flag — and why the fit cannot be believed yet

`releaseSchedule: 'depth'` on the FET kernel, default `'none'`, with a test that
renders both and compares sample by sample: **off is bit-identical to every FET
Punch render made before it existed.** The constant scales as
`tau = tau_knob * exp(k * (D - 10 dB))`, read from a 0.25 dB lookup table rather
than a `Math.exp` per sample, and indexed on the CURRENT reduction — so it
shortens as the cell recovers, which is the physical choice and the reason
measured t63 is no longer the constant behind it.

`scripts/fet-release-depth.mjs` fits it by simulate-and-match: every candidate is
rendered through the kernel and read by the same analysis that produced the
reference numbers. Its self-test recovers `k = 0.1198` from a synthetic table
rendered at 0.12, and confirms the schedule is inert when off.

**Three things the fit got wrong before it got them right, all worth keeping:**

⚠ **The release dial was pinned at 4 because the reference knob said 234 ms.** The
residual came out at 207 ms and looked like the model failing. FETish's release
knob reads ~2.75x longer than the constant it produces — measured twice, already
logged — so its "234 ms" is not our dial 4. The schedule sets the SHAPE and the
dial sets the LEVEL; fitting one against a label neither side shares cannot
converge. With the dial free the same fit lands at 0.48 %.

⚠ **The tail has to come off, and that is not a detail.** The two mechanisms
fight: the tail lengthens recovery with exposure, which FETish measurably does
not do, and at shallow depths it dominates the schedule outright — a synthetic
table rendered at `k = 0.12` with the tail on comes back NON-MONOTONE
(271 / 262 / 301 / 333 ms).

⚠ **The residual is in percent, not milliseconds.** The reference spans 30 to
139 ms, so an absolute residual is dominated by the deepest row and a fit can
look good while being 3x wrong at the shallow end.

**AND THE RESULT IS STILL NOT EVIDENCE.** Our Input runs out near 16.3 dB against
a reference reaching 21.9, so two of the four rows cannot be driven to at all:

| reference depth | reference t63 | ours | error |
|---|---|---|---|
| 6.18 dB | 30 ms | 29.8 | −0.6 % |
| 13.96 dB | 70 ms | 70.2 | +0.3 % |
| 17.51 dB | 93 ms | — | past our Input range |
| 21.86 dB | 139 ms | — | past our Input range |

`k = 0.1586 dB⁻¹` at release dial 6.13, rms 0.48 %. **Two reachable points against
two free parameters is an interpolation, not a fit** — k and the dial can hit any
two rows exactly, so that 0.48 % is arithmetic and says nothing about whether a
depth schedule is the right model. The tool names this rather than printing a
flattering number, and a test pins the underdetermination so that it failing is
the signal the fit has become worth believing.

The one number that does carry information: the same fit with the schedule off
and **the dial free** — the honest null hypothesis, not the shipping dial — cannot
get below **51 %**. A fixed release of any length cannot produce this shape. That
is weak evidence for the schedule and strong evidence against a fixed constant.

**Blocked on `IN_DRIVE_SPAN_DB`.** Widening our Input range is now the gate on the
release fit, not a side finding — it is the third time it has come up.

### ⚠⚠ CORRECTION: `IN_DRIVE_SPAN_DB` WAS NEVER THE BLOCKER ON THE RELEASE FIT

The previous entry called widening the Input range "the gate" on the depth fit,
and said so three times. It was wrong, and acting on it would have moved every
shipping knob position, every factory preset and every existing render in order
to unblock a **measurement**.

The detector sees `level + inputDrive` summed in dB and nothing else, and the
measurement path runs at `fetDrive: 0`, so the saturator — the one stage that
could distinguish them — is bypassed. Raising the stimulus is therefore exactly
equivalent to raising the knob, and the bench can drive as far past +16 dB as it
likes. Verified rather than assumed:

| | depth | release t63 |
|---|---|---|
| Input 100, stimulus 0 dB | 16.484 dB | 345.7 ms |
| Input 80, stimulus +6.540 dB | 16.484 dB | 345.7 ms |

6.540 dB is exactly the knob's own 80-to-100 span at `IN_TAPER` 0.8. Identical to
every digit printed.

⚠ ONE TRAP IN DOING IT THIS WAY: `traceGain` divides the capture by the reference
envelope, so the envelope has to be scaled by the same factor. Leave it at the
original amplitude and the drive itself reads as compressor gain.

**With all four rows reachable, the fit is real:**

| reference depth | reference t63 | ours | error |
|---|---|---|---|
| 6.18 dB | 30 ms | 31.3 | +4.4 % |
| 13.96 dB | 70 ms | 65.3 | −6.7 % |
| 17.51 dB | 93 ms | 92.4 | −0.6 % |
| 21.86 dB | 139 ms | 142.9 | +2.8 % |

`k = 0.1380 dB⁻¹` at release dial 6.28, tail off, **rms 4.25 % over four points
against two free parameters** — against **53.59 %** for a fixed release with the
dial free, which is the honest null. Twelve times better, and no longer an
interpolation.

⚠ THE RESIDUAL HAS STRUCTURE IN IT: +4.4 / −6.7 / −0.6 / +2.8. A pure exponential
in depth is clearly the right family and is not exactly the law. Worth trying
other forms before anything ships, and worth more than four rows.

**The product question is still open and is genuinely separate.** FETish reaches
21.9 dB where FET Punch tops out near 16.3. That is a real limit a user can hit,
and whether to widen it is a shipping decision about the plugin — with every
preset and render downstream of it — not something to change in service of a
measurement.

### The Input knob reaches the reference — added above a knee (SUPERSEDED, see below)

FET Punch topped out near 16.3 dB of reduction on a −12 dBFS source where FETish
reached 21.9. That is a limit a user can hit, so it is fixed as a product change
rather than a bench one.

⚠ **THE OBVIOUS FIX WAS THE WRONG ONE.** Raising `IN_DRIVE_SPAN_DB` from 40 to 47
moves *every* knob position, and `inputDrive` is a value presets SAVE — so it
would have silently re-voiced all five factory presets and every stored user
patch. At span 47 the knob's midpoint runs **3.4 dB hotter** than the number
beside it used to mean. The Scheps inheritance bug, which shipped 4× the intended
gain reduction because a change landed on shared defaults, is the precedent.

Instead the extra travel is added on top of the existing law, weighted by a
smoothstep that is zero at knob 80 **with zero slope there**:

```
drive = IN_DRIVE_MIN_DB + IN_DRIVE_SPAN_DB * knob^IN_TAPER
      + IN_DRIVE_EXTRA_DB * smoothstepFrom(knob, 80, 100)
```

| knob | 0 | 40 | 55 | 70 | 75 | 80 | 90 | 100 |
|---|---|---|---|---|---|---|---|---|
| before | −24.000 | −4.782 | 0.794 | 6.070 | 7.777 | 9.460 | 12.767 | 16.000 |
| after | −24.000 | −4.782 | 0.794 | 6.070 | 7.777 | 9.460 | 16.267 | **24.000** |

Below 80 it is bit-identical, which covers every factory preset (40 / 55 / 60 /
70 / 75 — the hottest is 75). Reduction at −12 dBFS, ratio 4, now runs to
**22.5 dB** against 16.3, clearing FETish's 21.86.

⚠ THE ZERO SLOPE AT THE KNEE IS LOAD-BEARING and a linear ramp will not do — it
joins the taper with a step change in slope, so the knob visibly accelerates at
one position, which a hardware attenuator does not do. Measured across the join:
0.335 → 0.385 dB per knob unit, continuous.

⚠ 7 dB OF EXTRA DRIVE LANDED 0.13 dB SHORT of the reference (21.73 against
21.86). Inside the scatter on source level, but shipping a top-of-travel that
sits just under the thing it exists to reach is not a margin; it is 8 dB.

⚠ **A USER PATCH SAVED ABOVE KNOB 80 WILL GET HOTTER.** There is no way to both
extend the top and leave the top unchanged. The knee is placed to make the
affected band as small as possible, and a test pins that no factory preset sits
in it — so if someone adds one at 90 later, the guarantee fails loudly instead of
silently.

⚠ **THIS IS NOT A SUBSTITUTE FOR INPUT ALIGNMENT, AND PARTLY OVERLAPS IT.** The
underlying complaint — a knob whose effect depends on how hot the file is — is
what `dsp/inputAlign.js` already solves properly for OptoSmooth and Scheps by
measuring gated RMS and offsetting the drive, and FET Punch is still unaligned.
More travel is the brute-force version of that. If FET Punch is aligned later,
some of these 8 dB become redundant and the knee should be revisited rather than
left stacked on top of a correction that now does the same job.

### FET Punch is input-aligned, and the Input knee is gone

Two changes that belong together, both with the owner's agreement to re-voice the
factory presets rather than preserve them.

**1. The knee is replaced by one power law.** `IN_DRIVE_SPAN_DB` 40 → 48, so the
knob runs −24 to **+24 dB** across its travel. The knee version bought preset
compatibility at the cost of a knob whose RATE OF CHANGE was not monotonic —
0.335 dB per unit below knob 80, bulging past 0.7 near 90, back to 0.384 at the
top. A hardware attenuator does not do that, and it is felt rather than seen. One
law has a slope that only ever falls (0.609 at knob 10 to 0.384 at 100), which is
what `IN_TAPER` below 1 models in the first place.

⚠ EVERY KNOB POSITION HAS MOVED — up to 8 dB at the top, ~4.6 dB at mid-travel.
All five factory presets are now mis-voiced and are to be re-cut. A test records
the size of the shift per preset so the debt is visible rather than forgotten.

**2. Alignment, the thing that was actually overdue.** FET Punch has no threshold
control either, so what a knob position DID was set by the file's level.
Measured at Input 55, ratio 4:

| source peak | unaligned | aligned |
|---|---|---|
| −6 dBFS | 13.30 dB | 8.80 dB |
| −12 dBFS | 8.80 dB | 8.80 dB |
| −18 dBFS | 4.31 dB | 8.80 dB |
| −24 dBFS | 0.85 dB | 8.80 dB |
| −30 dBFS | **0.00 dB** | 8.80 dB |

The same failure `dsp/inputAlign.js` was built for on OptoSmooth, and the same
fix: gated RMS of the whole file, `ALIGN_TARGET_DBFS`, an `Align` knob that AUTO
owns until touched, `INPUT_TRIM_MAX_DB` by hand, keyed on `docId:revision` so a
document switch re-measures and an edit does too.

⚠ **BUT IT GOES ON THE DETECTOR, NOT ON `inputLin`, AND THAT DIFFERS FROM
OPTOSMOOTH.** There the offset can ride `scDriveDb` because that is side-chain
only. Here `inputLin` gains the AUDIO as well — the hardware's input attenuator
feeds both — so folding the offset into it would raise the output level and drive
the saturator harder: precisely the "input gain that has to undo itself
downstream" that `inputAlign.js` argues against. Adding it to the detector's
`levelDb` instead leaves `inputLin` at whatever the knob says, so the REDUCTION
stops depending on the file's level while the output level still tracks the file,
which is the user's gain staging and not ours to correct.

⚠ IT HAS TO REACH THE MAKEUP SOLVE AND THE APPLY PATH, not just preview. Apply is
reachable without ever previewing, and the solve renders the kernel — a makeup
solved against a stale offset is solved for a compressor doing a different amount
of work. `refreshInputAlign()` runs before both.

⚠ IT IS SEEDED IN THE EFFECT WRAPPER. `setParam` gates on `name in params` and
the offset is deliberately absent from `FET1176_DEFAULTS` (it describes the file,
not the patch), so without the seed every push would be dropped silently and
preview would run the raw behaviour while apply ran the aligned one — the same
trap `ceilingDb` hit in `la2aCompressor.js`.

**Where this leaves the earlier caveat.** The knee entry warned that extra travel
is the brute-force version of alignment and that the two would overlap. They do,
but they are not redundant: alignment moves the DETECTOR to nominal, which fixes
the quiet-file case; the wider span is what lets the knob reach 22.5 dB of
reduction on a nominal file, which is where FETish sat. Both were needed.

### ⚗⚗⚗ THE DIAL LAWS, FITTED — our taper SHAPE is right and both endpoint pairs are wrong

17 FETish bursts captures, the Input-range work having rescued the three that
previously reported "OUR INPUT KNOB CANNOT REACH IT".

**Release — solved, and cleanly.** The `a20us` sweep varies only the release
knob, at a depth matched to 0.44 dB across all seven:

| declared | measured t63 | ratio | depth |
|---|---|---|---|
| 50 ms | 18 | 0.3600 | 12.17 |
| 86 ms | 31 | 0.3605 | 12.34 |
| 139 ms | 51 | 0.3669 | 12.45 |
| 235 ms | 86 | 0.3660 | 12.52 |
| 393 ms | 145 | 0.3690 | 12.57 |
| 657 ms | 242 | 0.3683 | 12.59 |
| 1100 ms | 407 | 0.3700 | 12.61 |

A **constant 0.366 across a 22× range of the knob.** The step ratios agree to
three decimals (declared 1.7200 / 1.6906 / 1.6723 against measured 1.7222 /
1.6863 / 1.6860), so FETish's taper is geometric with the same ladder ours uses:
**our `dialToSeconds` interpolation is correct and only the endpoints are off.**

Implied FETish range: **18.3 ms to 402 ms**, against our 50 ms to 1.1 s. Both
endpoints 2.73× too slow.

⚠ AND THE RESIDUAL DRIFT IS THE DEPTH SCHEDULE SHOWING THROUGH. The ratio creeps
1.0000 → 1.0278 across the sweep; the depth creeps 12.17 → 12.61 dB, which at
`k = 0.138` predicts 1.0626. Same direction, about half the size — an independent
corroboration of the depth limb from a capture set that was not fitted to it.

**Attack — same story, larger shift, one point excluded.** The `_r235ms` sweep:

| declared | t63 µs | t63/declared | depth | overshoot |
|---|---|---|---|---|
| 20 µs | 188 | 9.40 | 12.52 | 5.29 |
| 66 µs | 938 | 14.21 | 15.40 | 10.91 |
| 126 µs | 1813 | 14.39 | 16.30 | 14.13 |
| 235 µs | 3438 | 14.63 | 16.35 | 15.99 |
| 433 µs | 6313 | 14.58 | 15.98 | 16.10 |
| 800 µs | 11313 | 14.14 | 15.49 | 15.61 |

Five of the six sit within 0.95 dB of each other in depth and give a ratio
constant to 3 %. **The taper shape is right here too**; the endpoints are
~5.1× too fast. Bias-free version, comparing measured-to-measured: our dial 1
(800 µs) measures ~2200 µs through this analysis, FETish's 800 µs setting
measures 11313 — **5.14×**. At dial 5 it is 5.0×. Implied FETish range is roughly
**103 µs to 4.1 ms** against our 20–800 µs.

⚠ **THE 20 µs POINT IS RESOLUTION-LIMITED AND MUST BE EXCLUDED.** 188 µs is 1.5
half-periods of the 4 kHz probe, so anything faster than ~250 µs cannot be
resolved at all. Its ratio of 9.40 is the measurement's floor, not FETish's
behaviour, and depth correction moves it the wrong way. **Fitting the fast end of
attack needs a faster probe** — 10 kHz would give a 50 µs half-period.

⚠⚠ **CORRECTION: OVERSHOOT IS NOT THE SHARPER ATTACK ESTIMATOR, AND I SAID IT
WAS.** When CLA-76's two estimators disagreed I called overshoot the one to
trust. Here they disagree by 2× — overshoot's dial match says 2.2–2.75×, t63 says
5.1× — and the reason is visible in the table: overshoot **saturates near 16 dB**,
so the three slowest settings all read 15.6–16.1 and discriminate nothing. t63
does not saturate. On this reference **t63 is the trustworthy attack estimator**,
and the same explanation probably covers the CLA-76 disagreement.

⚠ **FOLLOWING FETish ON ATTACK MEANS LEAVING THE DATASHEET BY 5×.** The hardware
1176 is specified at 20–800 µs and our constants quote it. FETish's behaviour is
5× slower than its own labels, which either means its knob is calibrated in some
other quantity or it is simply not 1176-accurate there. Release is a 2.73× shift
in the other direction, so the two are not one common cause. This is a product
decision, not a measurement one.

### The FETish release voicing SHIPS — schedule on, tail off, endpoints re-scaled

`releaseSchedule: 'depth'` and `TAIL_FRACTION: 0` are now the defaults. What the
reference measurably has is a release keyed on DEPTH and no exposure or density
limb; that is what ships.

⚠ **THE TWO FITS DID NOT COMPOSE, AND SHIPPING THEM AS FITTED WAS 45 % WRONG.**
The endpoints (402 / 18.3 ms) were fitted with the schedule OFF. Turning the
schedule on makes the constant shrink as the reduction decays *during* the
recovery, so the same endpoints render every dial 45 % short. Anchoring
`RELEASE_DEPTH_REF_DB` at the sweep's own depth does NOT fix it — I tried that
first, reasoning the schedule would be a no-op there, and it is not: the anchor
sets the constant at the *initial* depth while the whole trajectory runs faster.

The schedule reads the STATE and not the clock, so scaling the base constant
scales the entire trajectory's timebase exactly — measured uniformly at 0.5516
across all seven dials. `1.8130x` puts the ladder back, giving
`RELEASE_SLOWEST_S = 0.7288`, `RELEASE_FASTEST_S = 0.03318`. **What ships is the
constant that makes the render match, not the one the measurement printed** —
the same principle as refusing to regress t63 for `k`.

Verified in the shipping configuration, tail off and schedule on, at 12.5 dB:

| dial | ours | FETish | error |
|---|---|---|---|
| 7 | 18.2 | 18 | +1.0 % |
| 6 | 30.6 | 31 | −1.4 % |
| 5 | 51.3 | 51 | +0.6 % |
| 4 | 86.2 | 86 | +0.2 % |
| 3 | 144.3 | 145 | −0.5 % |
| 2 | 241.7 | 242 | −0.1 % |
| 1 | 404.6 | 407 | −0.6 % |

The depth limb re-fits to `k = 0.1389` at release dial 4.82 — mid-travel now,
where it was 6.28 before the endpoints moved.

**Seven consequences, all fixed at the cause.**

⚠ **THE TOOLING LOST ITS POSITIVE CONTROL AND ALMOST DID SO SILENTLY.** Both the
tail test and the density test prove they can resolve program dependence by
spreading on a kernel that has it and going flat on one that does not — and the
kernel they used was ours. With `TAIL_FRACTION` at 0 they would have gone on
reporting "absent" for every reference with nothing left to show they could ever
report otherwise. `runKernel` now takes a tail override, the ballistics self-test
writes a third capture rendered WITH a tail alongside two in the shipping
configuration, and the density control builds its own.

⚠ **`scripts/fet-null.mjs` KEPT ITS OWN COPY OF THE INPUT DRIVE LAW.** It undid
the taper by re-declaring `IN_DRIVE_MIN_DB` / `IN_DRIVE_SPAN_DB` / `IN_TAPER`
locally; when the span went 40 → 48 the copy stayed at 40, so its "compensated"
reference carried a 5.3 dB real gain and flipped its own verdict about whether
Input is a real gain. The kernel exports `inputDriveDbForKnob` now. Same failure
mode as the Scheps defaults.

⚠ **THE BASE-RATE MEASUREMENT PARITY DRIFTED WITH THE WIDER KNOB.** Base-rate
aliases the saturator's harmonics where oversampled folds them out, so the gap
tracks drive: 0.0133 dB at 7.9 dB, 0.0257 at 16.2, 0.0498 at 24.0 — doubling
every ~8 dB. The extra 8 dB of travel doubled the worst case, from inside 0.05
to 0.1031. Nothing depends on it (the makeup solve renders oversampled since the
0.58 dB bug), so the top of travel carries its own stated bound rather than
everything getting a looser one.

⚠⚠ **AND FET PUNCH CAN NOW BE PRE-ROLLED, WHICH MEANS THE OLD DIAGNOSIS WAS
WRONG.** `previewApplyConvergence.test.js` asserted FET Punch *cannot* be made
exact and blamed `trkInPeak`, the makeup tracker's running maximum. Measured: the
tracker does not latch in the offline path at all — a fixture whose loudest
moment sits 8 s before the pre-roll window, at amplitudes to 0.95, converges to
exactly 0. What never converged was the TAIL, constant `releaseS * TAIL_MULT` =
4.4 s, longer than any lead-in. With it gone, a 2 s pre-roll takes the worst
difference from 1.64e-1 to 7.11e-15, and `FET1176_PREROLL_S` is wired.

⚠ It is convergent, NOT bit-exact, and all-buttons is why: it is the one mode
that kept a tail, since `ALL_TAIL_FRACTION` has no captures behind it. 5.46e-6 at
2 s, 1.04e-7 at 3 s — about −105 dBFS against 3.61e-2 cold. Claim convergence,
not exactness.

⚠ And the LIVE preview is a separate question this does not settle. `trkInPeak`
still has unbounded memory, so what the user hears can still carry a loud moment
from earlier in the session. The offline render now matches a *settled* preview;
the preview itself is not thereby reproducible.

⚠ `FET_LEGACY_PATCH` gains `releaseSchedule: 'none'` but **no longer reproduces
old renders and must not be read as doing so.** Three of the changes are
constants, not parameters: `IN_DRIVE_SPAN_DB`, the release endpoints and
`TAIL_FRACTION`. Bit-exact reproduction of pre-fit renders was already gone
before this patch was extended.

### ⚗⚗⚗ FETish'S STATIC CURVE — 16 captures, and three findings our model cannot express

`stairs.wav`, four ratio buttons × four Input positions, rms 0.002–0.004 dB per
fit. Two of the three verdicts needed a control before they could be believed;
one of them was a bug in the tool.

**1. The threshold is FIXED across the ratio button.** −15.29 / −22.09 / −33.68 /
−40.28 dB at I1–I4, identical to 0.00 dB across all four ratios at every
position. FETish's manual says the threshold moves with ratio. It does not. Our
model already holds it fixed, so nothing changes — but this was the question the
ratio sweep was added for, and it is now answered rather than assumed.

**2. The knee does NOT vary with the ratio button, and ours does.** FETish reads
5.85 / 5.85 / 5.84 / 5.84 dB across ratios 12 / 20 / 4 / 8 at I1 — one knee for
every button. `RATIO_KNEE_DB` is `{4: 10, 8: 8, 12: 6, 20: 3}`, a different knee
per button, which has no support in this data.

**3. ⚠ BUT THE KNEE WIDENS WITH DRIVE, 5.85 → 10.86 dB across I1–I4.** This is
the finding our topology cannot express at all: `RATIO_KNEE_DB` is a constant per
button, and here the knee is a function of the Input.

⚠ **AND IT IS REAL, WHICH TOOK A CONTROL TO ESTABLISH.** The obvious suspicion is
the instrument: the attack-lag bias grows with reduction depth, so a deeper
capture might just *read* as a wider knee. Our own kernel's knee is nailed to
10 dB by construction; run across the same four drive offsets and fitted the same
way it reads **10.95 / 11.13 / 11.09 / 10.91 — a 0.22 dB spread.** The instrument
does not manufacture knee growth, so FETish's 5.01 dB is FETish's. A test pins
that control, because without it the verdict is an opinion.

**4. ⚠⚠ AND THE COLLAPSE VERDICT HAD THE RATIO BUG IN IT — THE SAME ONE THE FIT
WAS REPARAMETERISED TO AVOID.** It tested the spread of `fit.ratio` across the
sweep. FETish's ratio-20 sweep spread 0.71 in ratio and was reported as the shape
moving with Input; in SLOPE the same four captures spread **0.0018**, which is
nothing. `1/(1-slope)` amplifies, so a threshold stated in ratio is meaningless at
the top of the range. Fixed, and slope and knee are now reported as the separate
claims they are: **the slope collapses** (drive and level add in dB above the
knee, as we model) while **the knee does not**.

**5. The slope is lower than ours at every button, bias-cancelled.** Reference
minus ours, same button, same analysis: −0.0247 at ratio 4, −0.0375 at 8, −0.0311
at 12, −0.0269 at 20. FETish compresses *less* than our implementation at the
same marking, and consistently. Taking our own true slopes as the anchor, that
puts FETish's real ratios near **3.6 / 6.1 / 8.8 / 13.2** against its nominal
4 / 8 / 12 / 20 — lower than the button says, and increasingly so as the button
climbs.

⚠ That last conversion leans on the absolute bias being ~3 %, which is a
self-test number and not a measurement of FETish. The −0.024 to −0.038 slope
differences are the solid part; the implied ratios are the readable version of
them, not an independent result.

**Still unmeasured:** all-buttons, which FETish does not have. `ALL_KNEE_DB`,
`ALL_THRESHOLD_DROP_DB` and the soft `ALL_RATIO_*` law have no captures behind
them from either reference and CLA-76 is the only one that can supply them.

### ⚗⚗ CLA-76'S STATIC CURVE — one strong finding, and two the instrument cannot support

20 captures, five ratio buttons including all-buttons. Much noisier than FETish:
rms 0.016–0.126 dB against 0.002–0.004, rising steeply at I4.

**1. THE THRESHOLD MOVES WITH THE RATIO BUTTON, and this one is solid.** Relative
to ratio 12, at every Input position:

| ratio | all | 4 | 8 | 12 | 20 |
|---|---|---|---|---|---|
| I1 | −3.17 | −2.63 | −0.84 | 0 | +1.32 |
| I2 | −3.23 | −2.63 | −0.90 | 0 | +1.26 |
| I3 | −3.26 | −2.67 | −0.88 | 0 | +1.29 |
| I4 | −3.29 | −2.76 | −0.95 | 0 | +1.35 |

**Monotone in ratio and reproduced to ~0.1 dB across four independent Input
positions.** A shift that survives four separate captures at four drives is not
the fit wandering. Our model holds the threshold fixed; CLA-76's ratio buttons
move it by 4.5 dB end to end.

⚠ AND THIS IS THE CLAIM FETish'S MANUAL MAKES AND FETish DOES NOT HONOUR. FETish
measured fixed to 0.00 dB. So the two references disagree about the topology, not
just the numbers, and the hardware behaviour is a question neither settles alone.

**2. ⚠⚠ THE SLOPE COMPARISON IS NOT BIAS-CANCELLED FOR CLA-76, AND THE TOOL SAID
IT WAS.** The diff column's whole justification is that both sides carry the same
attack lag. Measured on our own kernel at ratio 4, the fitted slope runs
**0.7734 / 0.7636 / 0.7581 / 0.7582 across attack dials 1–4** — 0.015 of slope,
nearly all of it between dials 1 and 2, because a slower attack lags further
behind the per-peak target and reads the law steeper. FETish's slowest attack
sits near ours, so the subtraction holds there. **CLA-76's dial 1 measures
~5688 µs against our ~2200** — beyond our slowest — so its slope is inflated by
an amount the subtraction does not remove.

The sign of the large differences survives: CLA-76's ratio 4 reads **+0.0568**
above ours where every other button reads negative, so its "4:1" really does
compress harder than 4:1 (~5.9 by the raw fit). The magnitude is an upper bound,
not a measurement.

**3. ⚠ THE KNEE READINGS ARE NOT USABLE, AND TWELVE OF TWENTY WERE ON A BOUND.**
Values came back at exactly 0.50 repeatedly, and at 0.13 and 0.17 where the
polish had walked below the grid — printed as though they were readings. They are
the search running out of room: the curve wants a corner sharper than this
parameterisation can express. The knee is also erratic rather than trending
(ratio 8: 3.60 / 0.50 / 3.94 / 0.50 across I1–I4), which is noise. The fit now
flags a bounded parameter instead of reporting it.

⚠ Contrast FETish, whose knee was orderly (5.85 → 10.86, monotone in drive) with
rms an order of magnitude lower. The knee finding there stands; there is no
comparable finding here.

**4. The taper is clean.** 0 / 4.72 / 10.11 / 15.50 dB across I1–I4, consistent
to 0.1 dB across all five ratio buttons. CLA-76 spans 15.5 dB where FETish spanned
25.0 for the same I1–I4 GR targets, which is a property of where the positions
landed rather than of the knobs.

**5. Still not answered: the all-buttons law.** CLA-76's all-buttons slope reads
0.9449 → 0.9163 across I1–I4 and its threshold sits 3.2 dB below ratio 12's. Our
`ALL_THRESHOLD_DROP_DB` is 6 and `ALL_KNEE_DB` is 16, against a measured knee
that is on the bound. The soft `ALL_RATIO_*` law has nothing behind it either.
This is the one capture set only CLA-76 can supply, and it needs the attack
confound resolved before it can be read.

### The attack A/B, wired to the bench — and a third simulate-and-match lesson

`attackRange` on the FET kernel, `'datasheet'` (ships) or `'fetish'`, exposed as
a third rocker on the bench tuning panel beside the curve and position ones. It
is a named PAIR, not two loose endpoints, on the `FET_LEGACY_PATCH` reasoning:
"the FETish attack" is one decision and a moved endpoint without its partner is a
configuration nobody measured.

| dial | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|---|
| datasheet | 800 µs | 433 | 234 | 126 | 68 | 37 | 20 |
| FETish | 7630 µs | 4079 | 2181 | 1166 | 623 | 333 | 170 |

⚠⚠ **DIVIDING THE MEASURED t63 BY A FIXED FACTOR WAS 44 % WRONG, AND THIS IS THE
THIRD TIME.** The first cut took the "measured t63 runs ~2.75x the constant"
figure and applied it to FETish's readings, giving 4114 / 103 µs — which rendered
every dial 44 % short of the reference. **That factor is not constant across the
ladder:** measured on our own kernel it is 1.64 at dial 1 (800 µs → 1313) and
2.76 at dial 5 (68 → 188), because a slower attack is resolved differently by a
rectifier that only clears threshold near the waveform peaks.

So each endpoint is solved by driving our kernel until it REPRODUCES the
reference's measured t63 at the reference's own depth. After the release
endpoints (1.8130x) and the depth-schedule slope, this is the third constant
where the number the measurement printed was not the number to install.

**Validated on a point that was not fitted.** The solve targets dial 1 (FETish's
800 µs setting, 11313 µs of t63) and dial 5 (its 66 µs, 938 µs). Dial 3 — held
out — reproduces its 3438 µs to **3.7 %**.

⚠ **THE TWO LADDERS ARE NOT PARALLEL AND EXPECTING THEM TO BE WAS WRONG.** The
datasheet spans 40x, this one 44.9x, so the ratio drifts 9.54 → 8.50 across the
dial. That is a consequence of solving against measured t63, whose factor is
itself dial-dependent — matching t63 at two points cannot preserve the span of
the constants. FETish's own labels do span 40x (its 800 and 66 µs settings gave a
t63 ratio of 12.06 against a label ratio of 12.12), which is what makes the taper
SHAPE shared even though these endpoints are not.

⚠ **THE FAST ENDPOINT IS STILL EXTRAPOLATED.** FETish's 20 µs capture read 188 µs
of t63 — 1.5 half-periods of the 4 kHz probe, which is the measurement floor and
not its behaviour. A 10 kHz probe would give a 50 µs half-period and settle it.

**What the A/B is actually deciding.** The datasheet is what the hardware claims;
FETish is what the reference does; release moved 2.73x in the OTHER direction so
the two are not one common cause. No measurement settles it, which is exactly why
it is a rocker on the bench and not a constant in a script.

### ⚠ THE BENCH'S LEGACY BUTTON WAS DROPPING A KEY AND REPORTING SUCCESS

Asked whether the attack A/B also switches the release, and checking rather than
answering from the code's intent turned up a defect one commit old.

`attackRange` touches only `attackSecondsForDial` — **both rocker positions run
the FETish release**, endpoints and schedule alike, which is what the A/B wants:
one variable moving. That part was right.

But `FET_LEGACY_PATCH` had gained `releaseSchedule: 'none'` when the depth
schedule shipped, and `setFET1176Tuning` only accepts keys present in
`FET1176_TUNING_DEFAULTS`. So the bench's LEGACY control restored the curve and
the shaper position, **silently left the depth schedule running**, and
`isFET1176TuningLegacy()` returned `true` regardless — a button claiming to
reproduce the pre-capture kernel while reproducing two thirds of it.

`releaseSchedule` is a bench key now, with its own rocker (DEPTH / FIXED), and a
test pins the coupling directly: every key in `FET_LEGACY_PATCH` must be one the
bench can actually set, and applying LEGACY must emit all of them. Adding a key
to the patch without adding it to the bench now fails loudly.

⚠ NOTE WHAT THE RELEASE ROCKER DOES *NOT* DO. It switches the SCHEDULE only. The
release endpoints (0.7288 / 0.03318 s) are fitted to FETish and ship either way —
they are constants, not parameters, so there is no way to A/B them from here and
the panel says so.

### ⚗⚗ FETish'S ATTACK IS DEPTH-SCHEDULED TOO — and in the opposite direction

Asked whether FETish's attack times are consistent across Input, which they are
not, and the answer undercuts the ladder shipped to the bench one commit earlier.

One attack setting, Input the only thing moving:

| reduction | attack t63 |
|---|---|
| 6.18 dB | 5438 µs |
| 13.96 dB | 2188 µs |
| 17.51 dB | 1563 µs |
| 21.86 dB | 1063 µs |

**A factor of 5.12.** Fitted, `t63 = 10018 · exp(−0.1047 · D)` at R² 0.995.

**The control**, which is what makes it a property of the reference rather than
of the instrument: our own kernel, attack dial fixed, over the same span reads
1563 → 1188 µs on the datasheet ladder and 12563 → 10563 on the FETish one —
`exp(−0.0194 · D)`. So the measurement contributes about −0.02/dB and **the
reference's own law is about −0.085 per dB.**

⚠ **ITS RELEASE SCHEDULE FITTED AT +0.1389 PER dB. OPPOSITE SIGN, SIMILAR SIZE.**
Both limbs are program-dependent on depth: FETish grabs faster and lets go slower
the harder it is working. That is a coherent detector, and it is a second place
where a single constant is the wrong shape.

⚠⚠ **SO THE `attackRange: 'fetish'` LADDER IS A SINGLE-DEPTH SNAPSHOT.** Its
endpoints were solved at ~15.9 dB, where they reproduce the reference exactly.
Against the law above it is **2.82× too fast at 6 dB and 0.53× too slow at
22 dB**. It is an honest A/B of the reference's attack at moderate reduction and
nothing more; the panel and the constants now say so rather than leaving it to be
found by ear. Expressing the rest needs an attack schedule of the kind
`releaseSchedule` already provides.

⚠ AND THIS IS WHY THE "SURPRISINGLY LONG" TIMES LOOK THE WAY THEY DO. 7.63 ms at
dial 1 is the ~16 dB calibration. At 22 dB the same setting behaves about half
that, and at 6 dB nearly three times it.

### ⚗⚗⚗ THE ATTACK SCHEDULE — and the mechanism was the whole story, not the constant

`attackSchedule: 'depth'`, off by default, mirroring `releaseSchedule`. Fitted
with `scripts/fet-attack-depth.mjs`.

⚠⚠ **THE FIRST VERSION INDEXED THE CONSTANT ON THE CURRENT REDUCTION, COPYING
THE RELEASE SCHEDULE, AND PRODUCED THE OPPOSITE OF THE LAW.** At the START of
every attack the reduction is 0, whatever depth it is heading for, so a constant
indexed on the instantaneous value cannot express "a deeper settled reduction
attacks faster" — the deep case merely spends longer climbing through the slow
region. Measured over the first 20 ms, the deep-to-shallow energy ratio came out
**3.24 with the schedule on against 2.54 off**: slower at depth, when the
reference is faster.

Indexing on `grTarget` — the depth the detector is heading for, known on the
first sample — is the right quantity, and it took the fit from **14.23 % rms to
1.15 %**, three of four points exact. Release keeps current-value indexing
because there the trajectory STARTS at the depth in question.

| model | rms against the four captures |
|---|---|
| datasheet ladder, no schedule (ships) | 87.69 % |
| FETish ladder alone | 36.53 % |
| schedule alone | 36.35 % |
| **FETish ladder + schedule** | **1.15 %** |

`k = −0.0926 dB⁻¹`, converging with the −0.085 estimated independently from the
raw t63 data with the measurement's own contribution subtracted.

⚠ **THE LADDER AND THE SCHEDULE ARE ONE MODEL AND WERE REFITTED TOGETHER.** The
earlier `attackRange: 'fetish'` ladder was solved WITHOUT the schedule at a
single depth; pairing that with the schedule gave 13.87 %. Two separately
correct fits that do not compose — the third instance, after the release
endpoints and the depth-schedule slope. `FETISH_ATTACK_*` is now the ladder the
joint fit asked for, and a test pins that either half alone is at least 5× worse
than the pair.

⚠ A SIDE EFFECT WORTH NOTING: the two ladders are now **exactly parallel**
(7.963× at every dial) where the old one drifted 9.54 → 8.50. Fitting against
measured t63 at two points could not preserve the span, because the factor
between a constant and its t63 is itself dial-dependent. With the schedule
carrying the depth dependence, the endpoints no longer have to absorb it.

**Two tooling defects found on the way.** The fitter ran `fit()` on import — no
entry-point guard — so a scratch script that imported `curveFor` printed a full
fit report first. And it had copied `-0.085` and `15.9` as literals instead of
importing the kernel's constants, so the same table read 4.60 % from one caller
and 1.15 % from another once the fitted slope replaced the estimate. Same failure
`fet-null.mjs` had with the input drive law.

**Both schedules still ship off.** The release one is on; this one is not, and
the A/B is now a real reproduction rather than a single-depth snapshot.

### ⚠ THE BENCH'S RELEASE "FIXED" IS A MISMATCHED HALF, AND ITS TOOLTIP DID NOT SAY SO

Asked whether the shipping default is one of the combinations the attack pair
warns against. It is not — but checking turned up one next to it.

**The shipping default is consistent.** `datasheet` + attack `FIXED` is the
COMPLETE datasheet attack model, not half of the FETish one: that ladder was
never scaled for a schedule, so the two together are internally coherent. The two
halves that must travel together are `fetish` + attack `DEPTH`.

**And the release ships as its matched pair.** Measured against the reference at
12.5 dB, the seven dials read 18 / 31 / 51 / 86 / 144 / 242 / 405 ms against
18 / 31 / 51 / 86 / 145 / 242 / 407 — **0.8 % rms**.

⚠ **BUT THE BENCH'S RELEASE `FIXED` IS EXACTLY THE FAILURE THE ATTACK PANEL
WARNS ABOUT.** The release endpoints were scaled **1.813×** so they compose WITH
the depth schedule, and they are constants rather than parameters, so the bench
cannot switch them back. Selecting FIXED leaves every dial about 1.8× long:

| | rms | dials 7→1, ms |
|---|---|---|
| shipping, release DEPTH | **0.8 %** | 18 / 31 / 51 / 86 / 144 / 242 / 405 |
| bench, release FIXED | **79.8 %** | 33 / 55 / 92 / 155 / 259 / 433 / 725 |
| reference | — | 18 / 31 / 51 / 86 / 145 / 242 / 407 |

The tooltip described this neutrally — "the release ENDPOINTS do not change with
this" — which is true and reads as reassurance. It now says the switch turns the
release 80 % wrong and is for hearing what the schedule DOES, not for matching
anything. A test pins the asymmetry, including why the attack's FIXED is fine
where the release's is not.

### ⚗⚗ THE FETish ATTACK LADDER FLATTENS THE KNOB, WHICH NO FIDELITY NUMBER SHOWED

Owner's ears after the A/B: the depth schedule is clearly preferred, the slow
FETish constants less so. Measured, that instinct is right for a reason none of
the fit statistics surfaced.

At 12 dB of reduction, how much transient escapes across the seven dials:

| | overshoot span | t63 range |
|---|---|---|
| datasheet, no schedule (ships) | **9.7 dB** | 1438 → 63 µs |
| datasheet + DEPTH schedule | **8.3 dB** | 2188 → 63 µs |
| FETish ladder + DEPTH schedule | **1.5 dB** | 15813 → 438 µs |

**The FETish ladder is accurate and barely playable.** Every position is slow
enough that overshoot sits near its ceiling, so the knob stops discriminating —
10.99 / 11.30 / 11.43 / 11.40 / 11.19 / 10.79 / 9.98 dB from dial 1 to 7. The
whole ladder maps onto datasheet 1-3 and beyond.

⚠ **NO FIT STATISTIC WOULD EVER HAVE SHOWN THIS.** The pair reproduces the
reference to 1.15 % rms across depth, which is the best number in this whole
retune — and it is the configuration in which the control does least. Fidelity
was measured at four depths on ONE dial position; the dial's usable RANGE was
never a quantity anything looked at.

**So there are three coherent attack configurations, not two:**

1. `datasheet` + `FIXED` — ships. The 1176's published span, complete.
2. `datasheet` + `DEPTH` — **a voicing, not a reproduction.** 36 % off the
   reference's absolute times, but it carries the depth behaviour on a ladder
   that keeps 8.3 dB of the knob's 9.7 dB range.
3. `fetish` + `DEPTH` — the reproduction, at 1.15 %, with a 1.5 dB knob.

The panel says which is which now, rather than presenting 3 as simply the better
one. Precedent: the Tube Saturation curve shipped on a listening decision against
a measured alternative, and is documented as such.

### ⚠⚠ THE ATTACK LADDER ONLY RELABELS THE KNOB — the "three models" were one

Asked whether `datasheet` + DEPTH and `fetish` + DEPTH differ once equalised for
attack speed. **They do not. At a matched constant they render bit-identically:
0 of 288,000 samples differ on syllabic material.**

Which follows from the structure, and I should have said so without measuring:
the two ladders are the same geometric law scaled by 7.963 (they were made
exactly parallel when the ladder was refitted with the schedule), and both use
the same `k` and the same anchor. So a dial on one whose CONSTANT matches a dial
on the other is the same compressor. FETish dial 7 is datasheet dial 3.62.

⚠ **SO THERE IS NOTHING TO AUDITION BETWEEN THEM**, and presenting them as three
configurations to compare by ear was wrong. The only real choices are whether the
schedule is on, and what range the knob spans.

⚠ **AND THE "36 % OFF THE REFERENCE" FIGURE FOR `datasheet` + DEPTH IS ABOUT THE
DIAL, NOT THE MODEL.** Every rms in that comparison was measured with the dial
pinned at 4. The fitted constant at dial 4 is 1007 us, which is slower than the
datasheet ladder's slowest (800), so that ladder cannot reach it AT ANY POSITION
— the 36 % is a statement about reach, not about behaviour.

**What the choice actually is — which constants the knob can reach:**

| | slowest | fastest |
|---|---|---|
| datasheet | 800 us | 20.0 us |
| FETish | 6370 us | 159.3 us |

They overlap from 800 down to 159 us — datasheet dials 1.00–3.62, FETish dials
4.37–7.00. Outside that, **only datasheet reaches 159 → 20 us** and **only
FETish reaches 6370 → 800 us**.

So the owner's position resolves cleanly: liking the depth schedule and
disliking the slow constants is not a preference between two models, it is a
preference for where the knob's travel sits. The FETish ladder spends its whole
range in territory where overshoot saturates (1.5 dB of spread across seven
dials at 12 dB of reduction); the datasheet ladder spends it where the control
discriminates (8.3 dB).

### ⚗ CLA-76 CORROBORATES THE ATTACK FINDING INDEPENDENTLY

Placed on our own ladder at its own depth, by t63 rather than overshoot (which
saturates):

| | nominal 20 µs setting | nominal 800 µs |
|---|---|---|
| CLA-76 (its bursts near 10 dB) | 688 µs → **our dial 2.3** | 5688 µs → past our dial 1 |
| FETish (its sweep near 16 dB) | 938 µs at its 66 µs → **our dial 1.6** | 11313 µs → past our dial 1 |

**Two independently built emulations both say their published "20 µs" behaves
like our dial 2–3, and their "800 µs" is slower than our slowest.** So the slow
reading is not a FETish quirk: our datasheet implementation is faster than either
reference across the whole range.

⚠ IT DOES NOT SAY THE HARDWARE IS SLOW. It says both emulations are, and two
plugins modelling the same circuit can share an assumption. Neither settles the
datasheet question.

**And both have narrower ranges than ours:**

| | attack span across the dial |
|---|---|
| ours (datasheet) | 25× |
| FETish | 12.1× |
| CLA-76 | 8.3× |

CLA-76 is the narrowest of the three — the same flattening that made the FETish
ladder unplayable, less extreme. Our dials 5–7 have no counterpart in either
reference, so keeping them is a deliberate choice to offer more control range
than the references do, and is arguably closer to the published 20 µs than either
emulation gets.

### `attackSchedule: 'depth'` SHIPS, on the datasheet ladder

The A/B separated two things that had been presented as one. The **depth
dependence** is what both references have and our fixed model did not, and it was
preferred by ear. The **FETish ladder** is what did not ship: it leaves 1.5 dB of
overshoot spread across seven dials at 12 dB of reduction where the datasheet
ladder leaves 8.3, so the control stops discriminating.

⚠ AND THE TWO LADDERS ARE THE SAME MODEL — matched constants render
bit-identically — so nothing sonic was given up by choosing the datasheet one.
What was given up is reach: only the FETish ladder gets to 800 µs–6.37 ms, which
is exactly the territory where the knob stops doing anything.

⚠⚠ **THE DEFAULT CHANGE BROKE SIX TESTS BY LEAKING INTO THE MEASUREMENT TOOLING,
WHICH IS THE MORE USEFUL FINDING.** `runKernel` inherited kernel defaults, so a
synthetic rendered at attack dial 2 came back as dial 4.01 — both sides had
quietly acquired a depth dependence nobody asked the tool for. A measurement
instrument that shifts when a product decision shifts cannot be compared against
its own history. The ballistics measurement mode now pins both schedules
explicitly, the way `oversample: false` already was.

⚠ AND THE FIRST FIX OVER-CORRECTED. Pinning both to 'none' moved the goalposts a
second time: three stairs tests went red because `releaseSchedule` had shipped as
'depth' BEFORE the bursts and stairs numbers were recorded, so those captures
were analysed against a kernel that had it. The pin is now `attack: 'none',
release: 'depth'` — what the record was actually taken with — and says so.

### FET Punch — the percentile makeup reference and its ceiling

**The ask:** "Our OptoSmooth compressor has a soft ceiling that allows us to
maximize our headroom by catching transient peaks. It also normalizes our input
so that our gain reduction is consistent regardless of the level on the input
file. Can we add these features to FETPunch (ideally via a shared composable or
module, if possible)?"

**Half of it was already there.** Input normalisation shipped earlier in this
same session: `inputAlignDb` on the detector's `levelDb` (not on `inputLin`,
which would gain the audio too), an `Align` knob that AUTO owns until touched,
measured per file from gated RMS and never stored in a preset. So the work was
the ceiling — and the ceiling does not travel alone.

**FET PUNCH HAD THE SAME DEFECT OPTOSMOOTH'S CEILING WAS BUILT TO FIX, and a
ceiling alone would have caught nothing.** FET Punch's makeup was
peak-referenced with a HARD ARITHMETIC guarantee — a one-render affine solve
returning the largest gain for which every sample satisfies
`|a + b·g| <= inputPeak`. Nothing can exceed the source under that solve, so
there is nothing to enforce. The guarantee is also the bug: one uncompressed
onset sets the reference for the whole file. Measured on syllabic narration with
a 1.5 ms plosive at the end of a pause — the fixture the OptoSmooth thread ended
on, and the shape that matters, because inside speech the cell is already lit
and compresses the tick along with everything else:

| Input | delivered rms, peak-referenced | percentile + ceiling |
|---|---|---|
| 50 | −20.85 dB | −17.90 dB |
| 60 | −21.75 | −17.87 |
| 70 | −22.56 | −17.89 |
| 80 | −23.32 | −17.95 |
| 90 | −24.12 | −18.08 |
| 100 | −24.37 | −18.28 |

Source rms −19.18 dB, source peak −0.45 dBFS. **Every peak-referenced setting is
quieter than the source, and the knob runs backwards over its whole travel** —
3.5 dB lost by compressing harder. Percentile-referenced the body holds to under
0.5 dB of spread, and the ceiling holds the output peak at or under −0.45 dBFS
at every setting and at Mix 0.5 as well.

So the answer to "can we add the ceiling" is: only as the pair. A percentile
reference gives up "never louder than the source" **by construction** — that is
what stops the plosive pinning the file — and the ceiling puts it back by
enforcement. `computeFET1176AutoMakeupPlan` is the only thing that issues
either, and it issues both.

**What is shared, and what deliberately is not.** `dsp/makeupReference.js` now
holds `peakOfChannels` (moved out of `la2aProcessor.js` with the whole of its
argument, since two copies of a guarantee is two guarantees),
`percentileOfChannels`, `MAKEUP_PERCENTILE`, `ceilingKneeDbFor`, `softCeiling`,
`float32AtOrBelow` and `solveMakeupPlan` — the iterative solve extracted from
`computeAutoMakeupPlan` and parameterised by a caller-supplied renderer and
latency, which is all that was ever LA-2A-specific about it. OptoSmooth now goes
through it and is **bit-identical**: the plan for six (fixture, Peak Reduction,
reference) combinations matches to the last digit of the double.

⚠ **THE SOLVE ITSELF IS NOT SHARED WITH FET PUNCH, AND MUST NOT BE.** OptoSmooth
has to iterate renders because its output valve sits AFTER the makeup amp, so
its output is not affine in the makeup. FET Punch's Output is the last multiply
on the wet path and the detector reads the input, so `out[i] = a[i] + b[i]·g`
exactly — one render answers both references. At Mix 1 the percentile answer is
closed form (every sample scales with `g`, so the quantile does too); below Mix 1
the dry sum breaks the proportionality and it bisects on `g` against the
already-rendered wet path, sixteen halvings of the knob's own travel. **Porting
the iteration would have been a regression**: the measured table from the
original affine-solve work shows three passes at Mix 0.3 landing 6.1 dB short,
and two factory presets ship below Mix 1. The knee is also better here than on
OptoSmooth — the affine form gives the un-ceilinged output peak at the shipping
makeup for one more O(n) pass, where OptoSmooth carries a stale render forward.

**The live makeup write-back had to go, exactly as OptoSmooth's did.** The
kernel's tracker is `(P − max|a|)/max|b|` over what has played — a running peak
by construction, and no pair of running extrema can express a statistic over
millions of samples. Left in, it would have driven the knob to the
peak-referenced answer between measurements and the offline solve would have
yanked it back: a 3–6 dB fight on this fixture, visible as the knob jumping on
every re-measure and audible as the level doing the same. The tracker stays,
because the bench still reads it. The cost is that Output now moves on the
measurement's cadence (~170 ms) rather than the meter's (~21 ms) — which is the
honest cadence, since it is when the answer changes.

⚠ **THIS IS THE FOURTH RE-VOICING OF FET PUNCH THIS SESSION** (Input span,
release endpoints, release schedule, attack schedule, and now the makeup
reference) and every patch, preset and previously rendered file sounds
different — louder at the same settings, and louder the further up the Input
knob. The five factory presets in `pluginPresets/fetPunch.js` are still
uncut; they were deferred until the fit was finished and this is one more
reason they need re-cutting.

**Two wiring hazards, both already load-bearing elsewhere.** First, the
measured keys must be mapped UNCONDITIONALLY. `setParam` re-maps the whole panel
object and posts it, and the kernel MERGES a partial — so an omitted key means
"unchanged", not "null", and a cleared ceiling would stay armed on the live node
against a gain the user now owns. That is the bug `withMeasuredClears` exists to
dig OptoSmooth out of, and it was preview-only, which made it worse rather than
better: a preview/apply divergence on the one control whose whole job is that the
two agree. FET Punch's `toKernelParams` uses `?? null`, so the clear already
reaches the kernel, and a test pins that rather than leaving it to a comment.
Second, that test could not be written at all until `FET1176_DEFAULTS` and
`toKernelParams` moved out of the effect wrapper into `effects/fet1176Params.js`
— the wrapper pulls in a `?worker&url` import that only Vite resolves, so
nothing that imports it is reachable from Node. Same split, for the same reason,
as `la2aParams.js` and `softClipperParams.js`.

`ceilingDb` and `ceilingKneeDb` are measured state, not knobs: absent from
`FET1176_DEFAULTS`, dropped by the preset normaliser's key whitelist, and
cleared when AUTO leaves — a preset carrying one would apply another file's peak
to this one, which is exactly why `inputAlignDb` is kept out too.

---

### The knee becomes a law — `RATIO_KNEE_DB` retired

The first half of installing FETish's static curve. The captures were taken and
analysed a while back (see "FETish'S STATIC CURVE" above) and **never reached the
kernel** — the gain computer was still carrying the hand-set originals while the
ballistics around it had been refitted four times.

**What was there:**

```js
// Tighter knees as the ratio climbs — 4:1 is a comparatively gentle curve,
// 20:1 is nearly a corner.
const RATIO_KNEE_DB = { 4: 10, 8: 8, 12: 6, 20: 3 }
```

⚠ **THOSE FOUR NUMBERS WERE INVENTED, AND THE RATIO SWEEP WAS ADDED TO THE
CAPTURE MATRIX TO TEST EXACTLY THAT.** FETish reads **5.85 / 5.85 / 5.84 / 5.84
dB across ratios 12 / 20 / 4 / 8** at one Input position — one knee for every
button, to a hundredth of a dB. Deleted.

**What replaced it** is `kneeDbForDrive(driveDb)`: one knee, moving with the
Input knob, because that is the other thing the captures say (5.85 dB at I1 to
10.86 at I4, monotone). A constant per button cannot express that at all, so this
is the first topology change of the re-tune rather than a re-fit.

#### ⚠ "Per dB of drive" is ambiguous by 24 %, and the interior points decide it

The two recorded endpoints fix the knee growth at 5.01 dB. What they do **not**
fix is what it is growth *per*:

| | I1 | I2 | I3 | I4 | slope from 5.01 dB |
|---|---|---|---|---|---|
| FETish's own drive | 0 | 6.80 | 18.39 | 24.99 | **0.2005** /dB |
| ours, at matched reduction | 0 | 5.24 | 12.52 | 20.07 | **0.2496** /dB |

FETish spends 24.99 dB of its drive going from I1 to I4; our kernel reaches the
same 2 → 18 dB of reduction in 20.07, because its slope is lower than ours at
every button (Finding 5) and it therefore needs more drive for the same work.
**And the two axes are not proportional in between**, so no single scale factor
converts one to the other — the interior points are the only thing that settles
it, and they were summarised but not kept.

`KNEE_DRIVE_SLOPE` ships at **0.2005**, the conservative end, flagged in the
source as a placeholder. The four-point simulate-and-match replaces it when the
per-capture table is re-printed. ⚠ By MATCHING, not by dividing: a fitted knee
reads about 1 dB wide (the control below), and this would be the fifth constant
in this re-tune where the number the measurement printed is not the number to
install.

#### ⚠ The knee takes the KNOB's drive, not the detector's — or it undoes input alignment

The obvious reading is that the knee should follow the drive the detector
actually sees, `inputDriveDb + inputAlignDb` — the knee lives in the gain
computer, which is detector side. That is wrong, and quietly so.

Alignment exists so a knob position delivers the same reduction on a −18 dBFS
file as on a −1 dBFS one; it does that by offsetting the detector's level so
`over` comes out identical. Widen the knee with that same offset and the two
files reach the same `over` **through different curves**, so the quiet one
compresses softer — precisely the level dependence alignment was built to
remove, reintroduced one level down.

⚠ **THE CAPTURES CANNOT SETTLE THIS AND ARE NOT BEING ASKED TO.** They varied the
Input knob against a fixed stimulus, so knob drive and detector level moved
together and nothing separates them; FETish has no alignment, so the question
never arose there. This is a design choice made where the data is silent, and a
test asserts it **on the kernel rather than through the fitter** — the claim is
exact, the instrument is not, and a +12 dB offset moves the fitted knee ~0.09 dB
on its own.

#### The control had to be rewritten, because the kernel stopped being the control

⚠ **TWO TESTS FAILED, AND BOTH WERE RIGHT TO.** The collapse verdict — "FETish's
knee widens and that is the reference, not the instrument" — is licensed by a
control: our own kernel, knee fixed by construction, read through the same
fitter, comes back flat (10.95 / 11.13 / 11.09 / 10.91, a 0.22 dB spread). That
control was written against a kernel whose knee *was* fixed. Installing the
finding removed the thing the control controlled for.

The fix is not to relax the control but to pin the knee explicitly:
`kneeAtRefDb` + `kneeDriveSlope: 0` are now kernel params, so the control sets
the fixed knee it needs and the fitter's self-test sets four distinct ones (the
old constants, now a property of the TEST and not of what ships). Those params
are also what the four-point refit will search. They are deliberately not panel
params and not preset keys: the law is a fit, not a taste control.

⚠ **AND THE COLLAPSE IS NO LONGER EXACT, which is a consequence worth stating
rather than discovering.** Above the knee drive and level still add in dB, so the
curves still shift sideways; but the knee now changes width with drive, so they
no longer lie on top of one another through the bend, and a joint fit of
(threshold, slope, knee) lets that leak into the slope estimate. Bounded at 0.05
of slope by a new test, against 0.01 with the law off.

#### What it actually changes: less than it sounds

⚠ **THE STEADY-TONE PROBE SAYS ALMOST NOTHING, AND THAT IS THE TRAP.** On the
−12 dBFS tone the GR meter is set by, the change is ≤ 0.07 dB at every button and
Input position — because at those drives the tone sits well above the knee, where
the knee does not live. Swept across level, the worst case is **0.35 dB of gain
reduction**, at ratio 20 / Input 70 / −30 dBFS: 15–30 dB below the tone. On five
seconds of narration it is 0.04 dB of rms at Input 40 and under 0.01 above it.

So the knee is **not** what will move the presets. The slope is — and that is the
half still waiting on the table.

---

### The knee law, fitted — and Finding 5 withdrawn

The per-capture table came back and the law is installed:
`KNEE_AT_REF_DB 4.7344`, `KNEE_DRIVE_SLOPE 0.21738`, fitted by simulate-and-match
in `scripts/fet-static-fit.mjs`. The readings are now kept in
`data/fet1176/fetish_stairs_fits.json` so this cannot be lost a third time.

**The interior points make the law linear**, which the two endpoints could not
say: FETish's knee against its own drive is 5.85 / 7.21 / 9.53 / 10.86 at
+0.00 / 6.80 / 18.40 / 25.00 dB — segment slopes **0.2000 / 0.2000 / 0.2015**,
straight to three-quarters of a percent over 25 dB. Held out, fitting I1 and I4
alone predicts I2 and I3 to 0.257 dB rms.

#### ⚠ Three things I said last round were wrong

**1. The "24 % ambiguity" in the slope was mine, not the data's.** I framed the
correspondence between the two kernels as matched *reduction*. Wrong question:
the knee is a width on the INPUT-LEVEL axis, and `effThresholdDb` is absolute —
dBFS against the same stimulus — so both kernels report where the bend sits in
the same units. Anchored on that the drive axes coincide by construction.

**2. ⚠⚠ FINDING 5 IS WITHDRAWN. "FETish compresses less than our implementation
at the same marking" WAS OUR WRONG KNEE READING BACK.** The recorded finding put
FETish's real ratios near 3.6 / 6.1 / 8.8 / 13.2 and it is an artefact. Against
nominal, FETish's four buttons read:

| button | nominal | FETish | dev |
|---|---|---|---|
| 4 | 0.7500 | 0.7489 | −0.15 % |
| 8 | 0.8750 | 0.8672 | −0.89 % |
| 12 | 0.9167 | 0.9157 | −0.10 % |
| 20 | 0.9500 | 0.9489 | −0.11 % |

**FETish's ratio buttons are accurate.** `RATIO_VALUES` needs no change, and
installing the fitted 3.769 / 6.552 / 9.397 / 13.417 would have put our own
measurement error into the product as a re-voicing.

**3. And my first explanation of that was also wrong.** I said our +3 % excess
was attack-lag bias and that no ballistics configuration reproduced FETish. It
was mostly **the knee**. The instrument fits (threshold, slope, knee) jointly, so
a wrong knee comes back as a wrong slope: at ratio 4 our fitted slope was 0.7734
(+3.12 %) under the old fixed 10 dB knee and is **0.7495 (−0.07 %)** under the
fitted law, against FETish's 0.7489. Installing the knee removed almost all of
the slope gap without touching a ratio.

#### What survives: a drive-dependent residual, ~2.4 %

Our fitted slope is not flat where FETish's is. Ratio 4, by Input position:
ours 0.7495 / 0.7681 / 0.7725 / 0.7708 against FETish's 0.7477 / 0.7488 /
0.7495 / 0.7496. We match at I1 and drift ~2.4 % high by I2, then hold. That is
the real residual and it is smaller and better-located than "+3 % everywhere".
The ballistics-configuration table still stands as a separate caution — at
Input 50, `datasheet`+`none` reads +2.45 %, `datasheet`+`depth` +9.27 %,
`fetish`+`none` +8.69 %, `fetish`+`depth` +29.20 % — so the diff column's bias
cancellation is still not something to lean on, it is simply not what produced
Finding 5.

#### The fit had to be run twice, and the first run was wrong

⚠ **THE FIRST RUN SEARCHED THE KNEE AND THE FOUR RATIOS TOGETHER** by coordinate
descent, returning `KNEE_AT_REF_DB 4.7148` alongside ratios 3.769 / 6.552 /
9.397 / 13.417. Since the ratios are a diagnostic we are NOT installing, that
calibrated the knee against a kernel that is not the one shipping — and our
fitted knee moves 0.32 dB across the buttons, so a ratio the product never uses
was dragging the knee with it. Re-run with ratios pinned at nominal: 4.7344 /
0.21738. Small (0.02 dB of knee) but the principle is not: **fit against what
ships.** It is also most of the fitter's runtime, so the nominal path is now the
default.

#### Known residual

⚠ The full-fit rms of 0.384 dB is a STRUCTURAL MISMATCH rather than noise, and
it has a direction: our fitted knee varies 0.32 dB across the ratio buttons
where FETish's varies 0.01, so no single law can satisfy all sixteen readings.
Worst at ratio 20 / I4, −0.84 dB. Closing it needs a knee that knows about the
button — the opposite of what the captures say — so it is left.

#### What it changes

Still small, and still near threshold. Against the ORIGINAL per-button knees,
swept across level, the worst gain-reduction change is **0.32 dB** (ratio 4,
Input 40, −15 dBFS); on narration it is 0.048 dB of rms at Input 40 and 0.000
by Input 85. The fitted law is slightly narrower than the provisional one at
every position (e.g. 5.66 → 4.53 dB at knob 40, 8.27 → 7.36 at knob 70).

**The static curve is now finished for the four normal buttons.** All-buttons
remains unmeasured — `ALL_KNEE_DB`, `ALL_THRESHOLD_DROP_DB` and the soft
`ALL_RATIO_*` law have nothing behind them, and only CLA-76 can supply it.

---

### ⚗⚗ The staircase protocol had the attack backwards

Asked to fix two tooling gaps and add a finer staircase so the all-buttons law
could be measured. The tooling gaps were real. **The finer staircase was the
wrong fix, and finding out why overturned the capture protocol.**

#### What the four CLA-76 all-buttons captures could and could not say

They came back with knees of 0.13 / 2.98 / 0.50 / 0.17 dB, three at or under the
search bound. The question was whether they were usable or needed re-bouncing.

Usable, and worth having:
- **`ALL_KNEE_DB = 16` is wrong.** Our own all-buttons kernel reads 16.0–16.8
  through this fitter, so it recovers a wide knee correctly; CLA-76 reads at the
  floor. A bound rather than a number, but a decisive one.
- **`ALL_THRESHOLD_DROP_DB = 6` is too big**, and it survives the convention
  problem. CLA-76's thresholds move with the button and ours do not, so "how far
  below" depends what you compare against — all-buttons sits 0.54 dB below its
  own ratio 4, 2.65 below the mean of the four, 3.24 below ratio 12, each
  reproducible to ~0.1 dB across the four Input positions. Every convention says
  6 is too big.
- **Our soft ratio law has the wrong sign**: ours climbs with drive (0.9381 →
  0.9560), CLA-76's falls (0.9449 → 0.9163). ⚠ Confounded — *every* CLA-76 button
  falls with drive (−0.013 to −0.022), so most of it is reference-wide. All-buttons
  falls most (−0.0286), leaving maybe −0.01 that is specific. Suggestive, not settled.

#### ⚠⚠ The finer staircase does not lift the knee floor, and the attack does

The hypothesis was that 3 dB steps cannot resolve a knee finer than ~4 dB. It is
wrong. Driven through the fitter at a true knee of 0.3 / 0.6 / 1 / 2 dB, the
coarse plan reads back **4.32 in all four cases** — and the 1 dB plan reads
**5.18**, if anything worse. The limit is not the sampling.

It is the **attack rounding the corner**. Sweeping the dial at a true knee of
0.6 dB: 4.32 / 3.76 / 3.34 / 3.01 / 2.75 / 2.49 / 2.28 across dials 1–7.

⚠ **WHICH MEANS "ATTACK SLOWEST, ALWAYS" — WHICH THE PROTOCOL HAS REQUIRED FOR
EVERY CAPTURE TAKEN SO FAR — IS THE WORST SETTING FOR THIS MEASUREMENT.**

| | attack dial 1 | attack dial 7 |
|---|---|---|
| true knee 4 / 8 / 16 dB reads | +2.15 / +1.43 / +0.44 | **+0.15 / +0.09 / +0.04** |
| sharpest knee distinguishable | 4.32 dB | **2.28 dB** |
| fitted slope (true 0.7500) | 0.7634 (+1.8 %) | **0.7512 (+0.16 %)** |
| …and its drift with the knee under it | 0.7634 → 0.7762 | **flat** |
| fit rms | 0.035 | **0.002** |

The old reasoning — a bare rectifier with no smoothing means a fast attack
tracks |sin| within the cycle and leaves no settled value to read — is about
reading a trace **by eye**. `fet-stairs.mjs` takes a robust statistic instead.

⚠ **THIS IS WHERE THE BIAS THAT HAS DRIVEN THE WHOLE STATIC FIT COMES FROM.**
The few-percent slope inflation that made the absolute numbers untrustworthy,
that motivated the diff column, and that forced the knee to be installed by
simulate-and-match, is mostly the attack. At dial 7 it is 0.16 %.

⚠ Measured on our kernel; expected but **unverified** on a reference. One bounce
settles it: `stairs.wav` at ratio 4 / I3 at the fastest attack, compared against
the dial-1 capture that already exists. If its fit rms drops the way ours does,
re-bounce the matrix and analyse with `--attack 7`.

#### ⚠ The gate bounce: the correction is OURS, not the reference's

Predicted that a reference would read better at the fast attack too, and asked
for one bounce to settle it before re-taking 20. **It does not transfer.**

| | slope | knee | eff thr | rms |
|---|---|---|---|---|
| CLA-76 r4 I3 at dial 1 | 0.8271 | 5.15 | −24.13 | 0.037 |
| CLA-76 r4 I3 at dial 7 | 0.8328 | 4.91 | −24.38 | 0.038 |
| ours, same position (true 0.7500) | 0.7710 → **0.7513** | 7.74 → **5.63** | | |

Ours moves 0.0197 of slope and 2.11 dB of knee. CLA-76 moves 0.0057 and 0.24.
Its fit rms does not improve at all (0.037 → 0.038), so the ~0.037 is not attack
rounding — it is structure in CLA-76's curve that a three-parameter law does not
describe, and a re-take will not fix it.

**The 20-capture re-bounce is therefore cancelled**, per the stopping rule the
gate was set up with.

⚠ **BUT THE INVARIANCE IS THE MORE USEFUL RESULT.** A reading that does not move
when the attack is swept end to end was never attack-biased, so CLA-76's stairs
numbers can be read at face value — which retires the "treat the magnitude as an
upper bound" caveat that has hung over every CLA-76 slope since they were taken.
Against our now-unbiased dial-7 instrument (0.7513 for a true 0.7500),
**CLA-76's "4:1" really is about 6:1.** Note this is the opposite of FETish,
whose four buttons measure nominal to within 0.9 %: the two references disagree
about their own ratio markings, as they already did about the threshold.

And the protocol rule survives with a different justification: capture at the
fastest attack not because the reference reads better, but because both sides
must share a setting for the diff to cancel and dial 7 is where OUR side is
unbiased. Existing dial-1 captures stay usable, carrying our +1.8 %.

#### The two tooling gaps

**1. ⚠ `kneeAtBound` tested the wrong bound and therefore never fired where it
mattered.** It checked the search's 0.1 dB floor. The real floor is the
instrument's — 4.32 dB at dial 1 — so CLA-76's 0.13 / 0.50 / 0.17 readings were
printed as measurements when our kernel cannot produce a reading that low for
*any* true knee. There is now a measured `KNEE_FLOOR_DB` table per plan and
attack dial, and a separate `kneeUnresolved` flag. Both are kept: `kneeAtBound`
says the search ran out of grid, `kneeUnresolved` says the measurement cannot
support the number whatever the search did.

**2. ⚠ All-buttons was filtered out of the diff column** (`r.knobs.ratio !== 'all'`),
so CLA-76's four all-buttons captures were never placed beside our own kernel —
which is exactly where `ALL_KNEE_DB = 16` shows up as wrong. `ratio: 'all'` is a
perfectly good kernel setting and there was never a reason to drop it.

#### `stairs-fine.wav` ships anyway, for the job it can actually do

97 s, thirty-four 1 dB steps from −36 to −3 dBFS. ⚠ **NOT for the knee** — the
table above is in the header so nobody re-derives it. What it buys is **34 points
inside the bend against 15**, over the span where every reference's effective
threshold lands (CLA-76's all-buttons runs −14.52 dBFS at I1 to −30.13 at I4).
That is what the all-buttons `ALL_RATIO_MIN` / `SPAN` / `HALF_DB` triple needs:
its effective ratio varies *along* the curve, and one fitted slope per capture
averages it away. Only all-buttons needs it; the four normal buttons are
single-slope laws the coarse plan measures fine.

Captures route by filename (`_stairsfine_`), because analysing a fine capture
against the coarse plan misaligns every step and returns a curve that is not so
much wrong as meaningless.

---

### The four presets, re-cut

Deferred since the start of the re-tune ("leave the presets alone until we've
completed the FET fit"). Done now for the four normal-ratio presets.

⚠ **DOING NOTHING WAS ITSELF A RE-VOICING, AND A SILENT ONE.** Left on their
stored dials, the presets had drifted by **+1.72 / +2.13 / −0.68 / +7.82 dB** of
average gain reduction on narration. Five changes moved under them, none of them
reachable from a patch: the Input span (40 → 48 dB), the release endpoints
(1.1 / 0.05 s → 0.7288 / 0.03318, every dial 1.51× faster), the release depth
schedule, the attack depth schedule, and the knee law.

**The target was what each preset DID when it was cut**, not a new voicing —
choosing new ones is a listening decision and not the fitter's to make. The
as-cut kernel is recoverable exactly, because the constants that moved are all
module-level: `git show 57e1877:src/audio/fet1176Processor.js` imports and runs
as a second module beside the current one.

| preset | Input | attack | release | avg GR as cut → now |
|---|---|---|---|---|
| vocal-punch | 55 → **46** | 4 → **5** | 5 → **3** | 4.21 → 4.15 dB |
| consonant-control | 60 → **53** | 6 | 5 → **4** | 5.46 → 5.53 |
| gentle-ride | 40 → **35** | 2 → **3** | 3 → **1** | 3.24 → 3.13 |
| parallel-thickener | 75 → **47** | 7 | 7 | 6.54 → 6.50 |

All four land within 0.10 dB of their as-cut behaviour. `output` is untouched
and must stay so — it is canonicalised to 0 while AUTO is on and solved per
file, so the percentile-makeup change needed no preset edit at all.

#### ⚠ Three things the tool got wrong before it got them right

**1. The dials were chosen at one depth and the residual printed at another.**
Solve the Input, read the depth, pick the dials, stop — but rounding the Input
moves the depth again, so the printed residual belonged to a patch that was not
the one being installed. It read as a bad dial choice when it was two questions
answered at two operating points.

**2. ⚠⚠ THEN IT LIMIT-CYCLED, AND CHASING THE FIXED POINT DOES NOT END IT.**
Moving a dial moves the depth, the depth picks the dial, and the dials are
integers — so a preset whose ideal sits on a boundary flips between two
positions forever. Two versions ended by taking whatever the last iteration
happened to hold, which is an arbitrary tie-break dressed as a solve. Ended
properly: take the small neighbourhood the loop was circling, **settle the Input
separately for each candidate**, and keep the one whose ballistics land closest
at its own operating point. Nine patches, each fully solved, winner
self-consistent by construction.

**3. The convergence flag then measured the wrong thing twice** — first
loop-to-loop stability, which a limit cycle never has even when the answer is
fine; then agreement between the joint optimum and the per-axis ideal, which
legitimately differ when the dials trade through the depth. It is now printed as
information rather than as a failure.

#### One judgement, made explicitly

⚠ **`gentle-ride`'s attack is dial 3 because of what the preset is FOR, not
because the arithmetic said so.** The combined score preferred 4. At their own
settled operating points the two straddle the old 0.433 ms almost symmetrically
— dial 3 at +36 %, dial 4 at −28 % — and dial 3 is marginally closer in log
terms **and** errs on the slow side. A preset whose whole description is "onsets
pass" should miss slow. The straddle is now printed for every preset so this
kind of call is visible rather than absorbed.

#### Where the knob runs out

⚠ Three of the eight dials sit at the END of their travel, where the old voicing
is not reachable and the residual is a **floor, not a rounding**:
`gentle-ride`'s release (dial 1, −26 %) and `parallel-thickener`'s attack and
release (dial 7, +22 % and −21 %). The release endpoints moved 1.51× faster and
the schedule moves them further, so the slowest release available is now
meaningfully faster than it was.

#### Not re-cut

`factory:all-buttons-in` keeps its original dials, deliberately. Its law has no
captures behind it from either reference, and CLA-76's four all-buttons stairs
captures already say `ALL_KNEE_DB` and `ALL_THRESHOLD_DROP_DB` are both too big.
Re-cutting against a law that is about to change would dress a guess as a fit
twice over. It has drifted like the others and is left wrong on purpose.

---

### The all-buttons tooling — and the law that cannot be fitted

Five captures were bounced and were too large to upload, so the analysis has to
run locally. Building the tooling first turned up two gaps and one finding that
changes what the captures can deliver.

#### ⚠ The bursts comparison was hardcoded to ratio 4

`fet-ballistics.mjs` matched our kernel against a reference capture at
`ratio: '4'` regardless of what the capture was — including the single
all-buttons bounce the matrix asks for, which is the **only** source for
`ALL_TAIL_FRACTION` and `ALL_TAIL_MULT`. A matched measurement against the wrong
gain computer is not matched at all. The ratio is now read off the filename.

#### ⚠⚠ THE TOOL FITTED A NUMBER IT COULD NOT MEASURE, AND THE CAPTURES CAUGHT IT

The four all-buttons fine captures came back and the fitter reported
`allThresholdDropDb = 0.750` against a shipping 6 — a big, plausible-looking
result, consistent with what the coarse matrix had hinted. **It was an
artefact.**

The kernel computes `over = level + drive - (THRESHOLD - drop)`, so **drive and
drop enter as a sum.** Raise the drive 1 dB and lower the drop 1 dB and the
curve is identical — measured at **3.65e-7 dB rms** across a 4 dB range of the
pair, against **0.797 dB** for moving either alone. A capture at an unknown
Input position constrains `drive + drop` and neither term.

So the 0.750 was whatever made up the difference against `estimateDrive`'s
guess — which is quantised to the staircase's 1 dB step and depends on the very
law being fitted. The output even showed it: the estimated drives came back
−5 / −1 / +4 / +10, suspiciously round, because they are step indices.

⚠ **AND THE REPORT'S OWN VERDICT COLUMN SAID "NOT determined" FOR THE ROW IT WAS
FITTING.** The rule compared each constant's sensitivity against three times the
fit residual, and with the residual at 0.565 dB nothing could clear it. A tool
printing a fitted value on a row it has just labelled undetermined is a tool to
stop trusting; the fit is now removed rather than the label.

**The drop is measurable, just not there.** It is defined against the normal
buttons' threshold, so it needs all-buttons and a normal button at the SAME
Input knob — which the coarse `stairs.wav` matrix already has:

| Input | vs ratio 4 | vs mean of four | vs ratio 12 |
|---|---|---|---|
| I1 | 0.54 | 2.63 | 3.17 |
| I2 | 0.61 | 2.67 | 3.24 |
| I3 | 0.58 | 2.68 | 3.25 |
| I4 | 0.53 | 2.70 | 3.29 |

Reproducible to ~0.1 dB across four independent drives, and **our 6 dB is larger
than every convention.** ⚠ The convention ambiguity is irreducible and is itself
the finding: our model holds ONE threshold for all four normal buttons and
CLA-76's moves with the button by 4.5 dB, so the three columns disagree by
2.7 dB and none is more correct than the others.

CLA-76's coarse fits are now persisted in `data/fet1176/cla76_stairs_fits.json`
beside FETish's, for the same reason: the captures cannot be committed and the
numbers were nearly lost once already.

#### ⚠⚠ The all-buttons law is not identifiable from a staircase

Built `fet-allbuttons-fit.mjs` to fit the five all-buttons constants to the
1 dB staircase by simulate-and-match on the whole curve, since the coarse
fitter's single slope averages away a ratio that varies ALONG the curve.

**The self-test planted a known law and the fit did not get it back.** It
reproduced the curve to 0.207 dB while returning a knee of 2.33 for a planted 6,
a ratio floor of 2.56 for a planted 10, and a half-point pinned to its bound. A
sensitivity probe says why — perturbing the planted law one constant at a time:

| constant | probe | curve moves |
|---|---|---|
| `allThresholdDropDb` | ±1 dB | **0.78–0.80 dB** |
| `allRatioMin` | ±4 | 0.07–0.20 |
| `allRatioSpan` | ±6 | 0.06–0.17 |
| `allKneeDb` | ±3 dB | 0.09–0.11 |
| `allRatioHalfDb` | ±6 | 0.03–0.07 |

**Only the threshold drop is determined.** The other four move the curve less
than the residual the fit settles at, so a number for any of them would be a
guess with a decimal point on it.

⚠ **THIS IS NOT THE SEARCH** — a better optimiser finds the same flat valley
faster. ⚠⚠ **BUT THE CLAIM THAT IT WAS THE STIMULUS IS WITHDRAWN.**

### What would actually move the all-buttons ratio law — measured, not guessed

Asked what stimulus would sweep overshoot independently of level. **There isn't
one, because the premise was wrong**, and the measurements say so.

**The staircase already sweeps overshoot.** At the four captured drives the fine
plan covers **−17 to +31 dB** of overshoot, most of the law's useful domain.
"Overshoot and level move together so a staircase cannot separate them" sounded
right and is not: moving the Input knob moves the threshold under the same level
ramp, which is exactly how that range gets covered.

**Sensitivity is not the blocker either.** Against capture noise alone — CLA-76
reads 0.02–0.13 dB — two of the four would be measurable:

| design | ratioMin | ratioSpan | ratioHalf | knee |
|---|---|---|---|---|
| as captured (−5..10) | 0.398 | 0.281 | 0.111 | 0.162 |
| wider drive (−5..25) | 0.395 | 0.459 | 0.137 | 0.192 |
| widest (−5..40) | 0.349 | 0.531 | 0.146 | 0.233 |

**The blocker is the residual.** The fit settles at **0.565 dB**, larger than
every sensitivity above. That is model mismatch — our law does not describe
CLA-76's all-buttons curve — and while it dominates, no parameter inside the law
can separate from the error in the law's shape.

⚠ **SO NO NEW BOUNCE FIXES IT.** Wider drive does buy real sensitivity on
`allRatioSpan` (0.28 → 0.53) and is worth having later; it does nothing for
`allRatioMin` or `allRatioHalfDb`, and nothing at all while the residual
dominates.

⚠ **AND DIFFERENCING MAKES IT WORSE**, which was the other idea and was also
checked. Reading local slope instead of accumulated reduction drops every
sensitivity by about 7× (`allRatioMin` 0.398 → 0.056): the integral accumulates
the difference across the curve, the derivative throws it away and keeps the
noise.

**The next step needs no captures.** Extract slope against overshoot
non-parametrically from the four already taken, and look at the shape the data
wants instead of asking how well a MIN/SPAN/HALF form fits it. If that form is
wrong, fitting it harder was never going to work.

So the tool fits the threshold drop, prints the sensitivity table, and refuses
to hand back the rest. The self-test now **asserts the non-identifiability**: if
a future stimulus does determine those four, it fails, which is the right way to
find that out.

#### A 13x speedup that had to be proved identical

`analyseBurst` re-traces the whole capture for every event — fine for the
4-event burst plan it was written for, quadratic on a 34-step staircase. At
6.5 s per curve, a fit that renders one curve per candidate ran for hours.
`stairDepths` traces once: **501 ms against 6520**.

⚠ It is a speed path, NOT a second analysis, and the distinction is the whole
point — both the reference and our own kernel go through `stairCurve`, so a fork
here silently puts the two sides on different instruments, which is the one
thing every measurement in this re-tune depends on not happening. A test pins it
`deepEqual` against `analyseCapture` on a real render, at ratio 4 and
all-buttons.

---

### The all-buttons tail, measured away — and an attack verdict that was an artefact

CLA-76's one `bursts.wav` bounce at ratio all (attack 4, release 4, Input I3).
The only capture of all-buttons ballistics that exists, since FETish has no such
mode.

#### ⚠⚠ `ALL_TAIL_FRACTION` 0.45 → 0. There is no tail.

The observable that argued for one is there: release t63 lengthens with hold
length, **77 / 82 / 105 / 124 ms** across the 0.05 / 0.2 / 1 / 3 s holds. That is
what a two-stage release looks like.

But reduction also deepens over those holds — 9.70 / 10.02 / 11.91 / 13.34 dB —
and `RELEASE_DEPTH_K` says a deeper release is slower. Against the shortest:

| hold | 0.2 s | 1 s | 3 s |
|---|---|---|---|
| observed | 1.065 | 1.364 | 1.610 |
| depth schedule alone | 1.045 | 1.359 | 1.658 |

Agreement at **every** hold, and **0.971× left over for a tail** end to end. A
45 % share on a 6× stage would have shown as a large extra lengthening on top of
the depth term; it is not there.

⚠ One capture, one reference, and it leans on `RELEASE_DEPTH_K`, which was
fitted to FETish at ratio 4 — so using it to explain CLA-76 at all-buttons
assumes the same law applies. The agreement IS the evidence for that, but it is
not independent of it, and no second reference can check it.

⚠ **THE TAIL TEST ITSELF NEVER RAN.** All three shorter holds were excluded for
"still settling" — correctly, since release t63 cannot be compared across
different depths. The finding came from reading the exclusion's own cause
instead: what looked like unsettled holds is the program dependence, and the two
are the same observable.

#### A caveat retired

⚠ All-buttons was the one mode still carrying a tail, which made FET Punch's
pre-roll **convergent but not bit-exact** — 5.46e-6 after 2 s, decaying and
never reaching zero, unlike OptoSmooth. With the fraction at 0 the last state
with memory longer than the pre-roll is gone and the render is **exactly** zero.
`previewApplyConvergence.test.js` now asserts equality rather than a bound, so a
tail coming back fails loudly.

#### ⚠⚠ And the attack verdict was an artefact of the wrong statistic

The report said CLA-76's all-buttons attack was **"OUTSIDE OUR RANGE — slower
than dial 1"**, flagged as a finding about `ALL_ATTACK_LAG`. It was not.

The matcher used **overshoot**, which SATURATES at the slow end of the dial —
exactly where a slow reference sits. Measured on our own all-buttons kernel at a
matched 13.4 dB: dials 1 / 2 / 3 give overshoot 12.99 / 12.74 / 12.21 dB, **0.78
dB across two dials**, while attack t63 gives 3696 / 2063 / 1066 µs, a factor of
**3.5** over the same span.

On t63, CLA-76's 1938 µs sits between our dial 2 and dial 3 — comfortably inside
the range, near dial 2, and no finding at all. The dev log had already recorded
that overshoot saturates and t63 is the trustworthy attack estimator; the tool
had not been told. It now matches on t63 and prints overshoot as the secondary
reading it is.

**`ALL_ATTACK_LAG` is unchanged** — nothing here says it is wrong.

#### What the release comparison does say

At the same dial our all-buttons release was far slower than CLA-76's: its
dial 4 behaved like our 6.43. Most of that was the tail, now gone. Worth
re-reading the capture against the current kernel before drawing anything from
it.

---

### The shape extractor — and why `allRatioMin` was never fittable

Built `fet-allbuttons-shape.mjs`: reads the all-buttons slope law off the fine
captures WITHOUT assuming the `MIN + SPAN*over/(over+HALF)` form. It asks the
question the fitter cannot: what shape does the data want?

**How it works.** The staircase gives reduction against level; its local slope is
the compression slope there, and the slope law is a function of overshoot — so
four captures are four windows onto one curve, each shifted by its own drive.
Slope is read by least-squares regression over a 5 dB window rather than by
differencing adjacent steps, which multiplies capture noise by the step size.

⚠ The x-axis origin is unrecoverable (drive and drop are degenerate), so
everything is reported against a shifted axis with the first capture pinned at
zero. The offsets BETWEEN captures are real; their common origin is not.

**Validated by planting a law**: offsets recovered as 0.00 / 5.00 / 10.00 / 15.00
against a true 0 / 5 / 10 / 15, and a collapse residual of **0.0000** — four
windows onto one function land exactly on one curve.

#### ⚠⚠ And it explains the non-identifiability, which no amount of fitting did

`allRatioMin` is the slope as overshoot goes to **zero**. With a 16 dB knee,
everything below +8 dB of overshoot is bend. The guard that keeps the bend out of
a slope reading therefore removes **the entire region that determines the ratio
floor** — the captures can only ever see the saturated end of the law. On the
planted-law self-test the recovered span is 0.9488–0.9526 against a family
spanning 0.7501–0.9500: only the top.

⚠ **SO THE KNEE AND THE RATIO LAW ARE ENTANGLED, NOT INDEPENDENT UNKNOWNS.**
Assuming a wide knee hides the evidence about the floor. CLA-76's coarse captures
already say its knee is far narrower than our 16 — and a narrower knee uncovers
more of the law. Fit the knee first and the rest comes into view; fit them
together on the assumption of a wide knee and the floor is unreachable by
construction.

#### Two self-test failures, both mine

⚠ **The offset sign.** The test expected 0 / −5 / −10 / −15 and got
0 / +5 / +10 / +15. More drive puts the same overshoot at a LOWER level, so
mapping a higher-drive capture onto the first shifts its axis UP. The extractor
had it right the whole time; the expectation was backwards.

⚠ **The knee leaked into the window.** The guard checked only the point, not its
regression window, so with a 5 dB window and a 16 dB knee a point just above the
guard still had half its window inside the bend — reporting slope 0.272 for a
family whose floor is 0.750. The whole window must clear the guard, and the guard
has to be set for the knee in question: ours reaches 8 dB above threshold, so the
law is only clean above roughly 7 dB of reduction.

---

### ⚗⚗⚗ The all-buttons law measured, and OUR MODEL HAS IT BACKWARDS

The shape extractor run on CLA-76's four all-buttons fine captures.

**First, the law is well defined.** Collapse residual **0.0041 of slope over 34
overlapping points**, against a slope variation of 0.107. Four windows onto one
curve land on one curve — so slope IS a function of overshoot alone, and the
recovered drive offsets (−5.05 / 0 / +5.75 / +10.80 dB) are consistent with the
Input positions. Nothing is refuted by the collapse; the law exists.

**Then the shape, and it is the opposite of ours.**

| shifted level | slope | implied ratio |
|---|---|---|
| −16.0 | 0.9150 | 11.76 |
| −11.0 | 0.9492 | **19.69** ← peak |
| −5.2 | 0.9416 | 17.11 |
| −2.2 | 0.9262 | 13.56 |
| +0.8 | 0.9011 | 10.11 |
| +7.8 | 0.8418 | **6.32** |

Above the peak the trend is **−0.756 of ratio per dB** of overshoot: the ratio
**falls** from ~19.7 to ~6.3. Our law is `MIN + SPAN*over/(over+HALF)` with MIN 6
and SPAN 14 — it **rises** 6 → 20. Our own kernel through the identical
extractor reads 0.9473 → 0.9521, essentially flat at ratio ~20, because with a
16 dB knee the law has already saturated everywhere it can be seen.

⚠ **THE RANGE IS NOT WHAT REFUTES IT.** Measured 0.8418–0.9494 sits neatly inside
our family's 0.8334–0.9500. It is the DIRECTION.

⚠ **AND A SIGN FLIP DOES NOT RESCUE THE FAMILY**, which was checked rather than
assumed. Fitted to the falling region with negative spans allowed, the best
member reaches 1.595 rms of ratio — about 12 % of the measured range — and wants
an asymptote of **−13.0**, which is not a ratio at all (below 1 is expansion).
Held to a legal asymptote it is worse, 2.079.

⚠ **MY SEARCH BOUNDS EXCLUDED THE CORRECT SIGN.** `allRatioSpan` was bounded
`[0, 40]`, so the fitter could only ever return the least-bad *climbing* law.
Fixed to `[-40, 40]` — the tool should not be wrong for two reasons at once,
even though the family is refuted on shape either way.

#### The literature agrees, and the owner found it

Austin Moore, *All Buttons In: An investigation into the use of the 1176 FET
compressor in popular music production* (Journal on the Art of Record
Production, 2012) — supplied by the owner; the sandbox cannot reach the domain,
so this works from the text they pasted.

- ⚠ **Shanks (UA Webzine, 2003) likens the all-buttons compression curve to a
  "plateau"**, with "lag time on initial transients". A plateau is a region of
  very high ratio; a curve that resumes rising above it has a LOWER ratio there.
  That is our measured shape — high near the knee, falling above it. **Inference
  from a qualitative description, not a measured curve**, and labelled as one.
- The UA manual puts all-buttons "somewhere between 12:1 and 20:1". Our
  measurement matches near the knee (19.7) and goes **below** it at high
  overshoot (6.3).
- Moore's own drum test in all-buttons: "the occasional hit overshooting…
  close to 0dBFS" at low RMS — what a falling ratio at high overshoot does.
- ⚠ **NOT THE SAME CLAIM**: Shanks also says "the ratio will always increase a
  bit after the transient", which is program dependence in TIME. Ours is in
  LEVEL. Different axes, and they must not be merged.
- ⚠ The paper measures HARDWARE; both our references are plugins.

#### ⚠⚠ And it settles the threshold disagreement, against us

The log has recorded FETish measuring a threshold FIXED across the ratio button
(0.00 dB) while CLA-76's moves 4.5 dB, and called it a topology disagreement
neither reference could settle. The paper quotes the UA manual directly: **"The
1176 has been designed so that selecting higher ratios also raises the threshold
level."** Moore reads the same off the Urei transfer-function diagram, and adds
that the knee hardens with ratio too.

So **CLA-76 matches the hardware documentation and FETish does not** — and our
model, which holds the threshold fixed, is wrong with FETish. That is a real
finding about all four normal buttons, not just all-buttons, and it is a
topology change rather than a refit. **Not made here**; recorded so the next
person does not re-derive the disagreement from scratch.

⚠ Note this also means FETish's *manual* was right and its *implementation* was
not — the log already recorded that FETish contradicts its own documentation on
this point.

---

### The all-buttons ratio law, reversed and installed

Owner's call: fix the direction, leave the threshold. Done.

**The old law is gone.** `ALL_RATIO_MIN` / `SPAN` / `HALF_DB` climbed 6 → 20 with
overshoot. The replacement is stated as an incremental slope falling with
overshoot, floored:

```js
ALL_INCR_AT_KNEE     = 0.949     // measured, at the knee exit
ALL_INCR_FALL_PER_DB = 0.0057    // measured
ALL_INCR_FLOOR       = 1 - 1/6   // EXTRAPOLATED — the captures never reach it
```

**Why a line.** Candidate families fitted to the measured slope (which spans
0.107): linear 0.0115 rms, exponential decay 0.0092, falling reciprocal in ratio
0.0130. The exponential's edge is illusory — at τ 59.5 dB it IS the line over the
6–25 dB the captures cover, and its floor sits where nothing was measured. The
line is the simplest thing that fits and it makes its one extrapolation explicit.

#### ⚠⚠ A factor of two the self-test caught

**The extractor measures the INCREMENTAL slope `d(gr)/d(level)`; the kernel's
`slope` is a SECANT** (`gr = slope * over`). For a law whose slope varies with
level these differ by the product rule — with `gr = s(over)*over` the incremental
is `s + over*s'`, so **a secant falling at k reads as an incremental falling at
2k**. The first cut installed the measured 0.0057 as a secant, and the shape
extractor's own self-test caught our kernel coming back falling twice as fast as
the reference it had just been fitted to.

Fixed by stating the law incrementally and making reduction its **integral**,
which removes the factor rather than leaving it in a comment to trip over. A
test pins the integral against the stated slope by numerical differentiation, and
another pins continuity where the knee meets the law.

#### Where it lands

Our kernel through the same extractor, against CLA-76, both measured from their
own peak:

| dB above peak | ours | CLA-76 | diff |
|---|---|---|---|
| 0 | 0.9422 | 0.9492 | −0.007 |
| 5.8 | 0.9084 | 0.9416 | −0.033 |
| 8.8 | 0.8903 | 0.9262 | −0.036 |
| 13.8 | 0.8605 | 0.8736 | −0.013 |
| 18.8 | 0.8365 | 0.8418 | −0.005 |

Span 0.8348–0.9422 against 0.8418–0.9492. **Endpoints match to 0.007; the middle
sags by up to 0.036** — and that sag is the "plateau" Shanks describes: CLA-76
holds near 0.94 for about 9 dB and then falls faster than a line. Against the
old law's ~0.11 of error in the wrong direction, this is about a 3× improvement
with the direction now right.

⚠ **A PLATEAU-SHAPED LAW WOULD CLOSE THE REST** and is not attempted here: it
adds a parameter to a fit that already cannot separate the knee from the law, on
one reference with no second to check it.

#### Still not touched

`ALL_THRESHOLD_DROP_DB` (6, against a measured 0.54–3.24 depending on
convention) and `ALL_KNEE_DB` (16, measured narrower) stay as they are, at the
owner's direction. ⚠ Both are coupled to this fit — the law is anchored at the
knee exit because the measurement's x-origin is unrecoverable — so **changing
either means refitting the slope law**. `factory:all-buttons-in` stays un-recut.
(Both were fitted, and the preset re-cut, in "The all-buttons law, pinned from
the captures already taken" below — this paragraph records the state at the time.)

---

### The ratio-dependent threshold — auditioned, then shipped

Wired to the bench panel as `Ratio thr` first, so the owner could hear it on the
four numbered buttons before deciding. **`MOVING` now ships**, with the anchor
left at 4:1; `FIXED` stays reachable on the rocker and in `FET_LEGACY_PATCH`.

**The law, fitted to CLA-76's 16 coarse captures.** Threshold offsets against its
own ratio 4, at each Input position:

| | r4 | r8 | r12 | r20 |
|---|---|---|---|---|
| I1 | 0 | +1.79 | +2.63 | +3.95 |
| I2 | 0 | +1.72 | +2.63 | +3.88 |
| I3 | 0 | +1.79 | +2.67 | +3.96 |
| I4 | 0 | +1.81 | +2.76 | +4.11 |
| mean | 0 | **+1.778** | **+2.673** | **+3.975** |

A line in log2(ratio) through the origin at 4:1 fits at **1.712 dB per octave**,
worst residual **0.135 dB** over all sixteen. The threshold RISES with the
button, so a higher ratio starts compressing later.

⚠ **FETish IS NOT AMBIGUOUS HERE AND `FIXED` REPRODUCES IT EXACTLY** — its
sixteen captures read −15.29 / −22.09 / −33.68 / −40.28 dBFS with **0.00 dB** of
spread across the four buttons at every position. So this is not our invention
against a reference; it is one reference against the other, with the hardware
manual siding against FETish and against us.

⚠ **THE ANCHOR AT 4:1 IS A CHOICE, NOT A MEASUREMENT.** The captures give only
the offsets between buttons; the family's absolute placement is degenerate with
the Input drive, exactly as for all-buttons. Anchoring at 4:1 leaves the
most-used button untouched, so the A/B is about the other three rather than
about everything at once.

#### What there is to hear

| preset | ratio | fixed | moving | change |
|---|---|---|---|---|
| vocal-punch | 4 | 4.15 | 4.15 | **0.00** |
| consonant-control | 8 | 5.53 | 4.68 | **−0.84** |
| gentle-ride | 4 | 3.13 | 3.13 | **0.00** |
| parallel-thickener | 12 | 6.50 | 4.83 | **−1.67** |
| all-buttons-in | all | 17.29 | 17.29 | **0.00** |

So `consonant-control` and `parallel-thickener` are the two to listen to. On a
fixed patch at Input 60 the ratio sweep moves −1.45 / −2.48 / −3.76 dB of average
reduction at 8 / 12 / 20.

⚠ **ALL-BUTTONS IS DELIBERATELY OUT OF SCOPE.** It carries its own
`ALL_THRESHOLD_DROP_DB` from the base threshold, and folding it in would change a
mode whose law is still being measured. A test pins that it does not move.

#### What shipping it cost

⚠ **IT RE-VOICED EVERY PATCH ON 8/12/20**, which is why the factory presets were
re-cut a second time: `consonant-control` Input **53 → 57**, `parallel-thickener`
**47 → 53**, each re-solved for the gain reduction its old patch delivered. The
two ratio-4 presets and all-buttons are untouched, by construction of the anchor.

The button is now closer to a character control than a level control: at Input 90
the spread of average reduction across the four buttons falls from **7.68 dB**
under `FIXED` to **3.37 dB** under `MOVING`. That is the point of the hardware
behaviour — changing ratio changes how it grabs, not how much.

⚠ **THE DEFAULT FLIP EXPOSED A REAL BUG, AND THE TEST FOR THE DEFAULT IS WHAT
CAUGHT IT.** The kernel read the mode as `p.ratioThreshold === 'moving'`, and
`setParams` merges `{ ...this.params, ...partial }` — so a patch that simply does
not mention the key arrives as `undefined` and read back as `fixed`, silently
reverting to the old behaviour for every caller that had not been updated. It now
falls back through `== null` to `FET1176_KERNEL_DEFAULTS.ratioThreshold`. **A
bench rocker whose off position was the default hid this for as long as it was
the default** — the failure only becomes visible when the default moves.

---

### The all-buttons law, pinned from the captures already taken

No new bounce — the owner called the all-buttons capture set closed, so this is
what the existing readings can still be made to say. `npm run fet:allrefit`.

**Four constants moved, and three of them were invented:**

| | shipped | fitted |
|---|---|---|
| `ALL_KNEE_DB` | 16 | **1.52** |
| `ALL_THRESHOLD_DROP_DB` | 6 | **0.969** |
| `ALL_ATTACK_LAG` | 2.5 | **1.0** |
| `ALL_INCR_AT_KNEE` / `FALL_PER_DB` / `FLOOR` | 0.949 / 0.0057 / 0.8333 | 0.9528 / 0.0055 / 0.8379 |

#### The drop was blocked by a convention, not by arithmetic

A threshold drop is measured against a numbered button. Our model used to hold
one threshold for all four while CLA-76's moved 4.5 dB across them, so "below
ratio 4" and "below the mean of four" were different answers — 0.54 / 2.65 /
3.24 — with nothing to choose between them. **Shipping the moving threshold
anchored at 4:1 settles it**: our family IS CLA-76's family, so ratio 4 is the
reference by construction. That is a consequence of the previous change rather
than a coincidence, and it is why this could not have been done first.

Measured across buttons at one Input, where the drive is common and cancels:

| Input | all | r4 | delta |
|---|---|---|---|
| I1 | −14.52 | −13.98 | −0.54 |
| I2 | −19.30 | −18.69 | −0.61 |
| I3 | −24.71 | −24.13 | −0.58 |
| I4 | −30.13 | −29.60 | −0.53 |

Mean **−0.565 dB, spread 0.032** over four positions.

⚠ **THE CANCELLATION ASSUMES THE INPUT KNOB WAS NOT RE-DIALLED PER BUTTON**, and
that is checkable rather than assumable: FETish's effective threshold reads
identically across its four buttons at every position (0.00 dB of spread). Had
the operator re-dialled for a target reduction, ratio 20 would have needed far
less drive than ratio 4 and that spread could not be zero. Same operator, same
session, same procedure for CLA-76.

⚠ **0.969 IS INSTALLED, NOT THE MEASURED 0.565** — the instrument fits
threshold, slope and knee jointly, so a threshold read under one knee is not a
threshold under another. 0.969 is what makes our kernel read 0.565 back through
the same fitter. Simulate-and-match, for the ninth time in this re-tune.

#### The attack lag was reputation, and the obvious reading of it is wrong

⚠⚠ **READING THE ALL-BUTTONS BURSTS CAPTURE ALONE GIVES THE OPPOSITE ANSWER WITH
CONFIDENCE.** Its t63 of 1938 µs at a declared attack dial 4 places it near OUR
dial 2, which looks like a late attack needing a bigger lag. It is not: CLA-76
is slower than our ladder at *every* dial on the numbered buttons too (its
nominal 20 µs reads like our dial 2.3, its 800 µs is slower than our dial 1).
**The reference's ladder offset is confounded with the lag and is the larger of
the two.**

The cancellation is the measurement: `cla76_bursts_r4_I3_a4_r4.wav` is the same
reference, the same Input and the **same attack dial** as the all-buttons
capture, so the ladder offset divides out of their ratio. All-buttons comes back
**faster**, 1938 µs against 2688 — ratio 0.721.

⚠ **THE DEPTH SCHEDULE HAS TO BE ON FOR THAT RATIO TO MEAN ANYTHING**, and
`runKernel` deliberately pins it off so the instrument cannot drift with product
decisions. With it off our cross-button ratio is exactly 1.000 at every dial when
the lag is 1, so the whole 13.34-vs-9.66 dB depth gap would have landed in the
lag. Passed explicitly, a lag of **1.000** reproduces the reference's ratio to
0.0001 and reproduces **both** its absolute figures at our dial 1.

⚠ Probed at **dial 1, not the reference's dial 4**: t63 is quantised at 125 µs
and our dial 4 t63 is 313 µs, so the ratio there moves in steps of ~0.4. The
first run returned a residual of 0.121 on a target of 0.721 — one quantum,
meaning nothing. The lag is a multiplier, so the ratio is dial-independent where
the instrument can resolve it: 2.391 / 2.385 / 2.429 at dials 1/2/3 for a lag of
2.5, and 1.800 at dial 4, which is the quantisation breaking rather than the
model.

⚠ One capture, one reference, and it is a plugin. This says CLA-76 applies no
button-specific attack multiplier; the lore about a late all-buttons attack may
well be about its distortion and its release.

#### Two defects in the fit, both caught by guards rather than by inspection

⚠⚠ **A FREE SHIFT THAT MAY DROP POINTS IS NOT A NUISANCE PARAMETER, IT IS A WAY
TO CHEAT.** The shape cost minimises over a horizontal shift because both axes
have arbitrary origins. Allowing shifts that slide the reference's falling tail
off the end of our curve let a **flat** law score 0.0121 against 0.0304 scored
honestly — a law with no fall at all looking two and a half times better than it
is. Requiring full coverage fixes it, and the self-test now plants a flat curve
and insists it scores badly.

⚠⚠ **AND THE FIRST FIX PUT THE OPTIMUM ON THE COVERAGE BOUND** — 5.00 dB of a
5.00 dB maximum, i.e. the search reporting the edge of its window rather than a
minimum. Our side is now rendered at three drives the reference never used,
which is legitimate because our law is a function of overshoot by construction:
those renders add reach, not information. The shift moved to 6.75 dB and the
residual fell 0.0315 → 0.0159.

#### The two targets disagree, so nothing is held out any more

The coarse matrix's slope column started as held-out validation. It cannot stay
that way: fitted to the shape alone the law wants a fall of 0.00453 and predicts
that column at 0.0133 of slope; giving the column a vote moves the fall to
0.0055 and the column to 0.0081 for 0.0030 of shape. The split is structural —
the fine captures weight the knee region, the coarse ones the top of the curve —
so fitting one and checking the other reports whichever tension the split
happened to produce. Both measure the same law, so both now vote, and **the
price is that there is no held-out data left for the all-buttons law.**

Worth noting the compromise lands at 0.0055, within a hair of the 0.0057 that
was there before any of this.

#### What is a bound rather than a measurement

⚠ **THE KNEE IS BOUNDED FROM ABOVE ONLY.** The residual triples walking it up to
20 dB and barely moves walking it down to 1 (0.0147 against 0.0124). The coarse
column agrees on the direction and cannot close it either — CLA-76's all-buttons
knee reads back 0.13 / 2.98 / 0.50 / 0.17 dB and **our kernel cannot read back
below about 4.2 at any true knee**, because the attack rounds the corner. So
every candidate under ~3 is equally consistent with everything we have. 1.52 is
the fit's optimum installed as the best point inside a one-sided bound.

⚠ A side effect worth knowing: at 1.52 dB the readback is 4.55 against an
instrument floor of 4.32, so `kneeUnresolved` — a plain `fitted <= floor` test —
stays FALSE for a knee that is plainly unresolvable. The flag is right about
every reading at or under the floor and must not be read as "resolved".

⚠ **THE SLOPE FLOOR IS THE SAME SHAPE OF ANSWER**, and for the same reason: the
captures stop at 0.8418, roughly where the floor is, so nothing was measured past
it. Installed at the fitted 0.8379 because the alternative is another invented
number — which is exactly what the old `1 − 1/6` was.

⚠ **`ALL_FET_BOOST` (1.6) REMAINS UNMEASURED AND THERE IS NO WAY TO REACH IT
FROM WHAT EXISTS.** It is a distortion quantity and every capture in hand is
level- or reduction-based. It needs a `thd.wav` bounce in all-buttons.

#### `factory:all-buttons-in` is re-cut at last

It was held on its original dials on purpose while its law was a guess. With the
law fitted, it takes the same target as every other preset — what it DID when it
was cut: **Input 70 → 55**, avg GR 9.77 → 9.63 dB. ⚠ Both ballistics dials sit at
the end of their travel, so their residuals (−23 % attack, +56 % release) are a
floor and not a rounding; `ALL_ATTACK_LAG` going 2.5 → 1 moved the old attack out
of reach at dial 7.

⚠ The readings themselves are now persisted in
`data/fet1176/cla76_allbuttons_shape.json`, alongside the stairs fits. Those
captures are licensed audio and are gone from the machine; the extracted curve
existed only as terminal output, one context window from being lost.

---

### FET Punch's peak restore, and the objection to it that was wrong

Reported as a regression: "after applying FET Punch I still have to normalize
the output to bring it back up to the pre-compression peak. When I run FETPunch
on the old version it comes back with peaks already at -1 dB."

**It was not a regression, and the first two diagnoses were both mine and both
wrong.**

#### What it actually was

Nothing. At the same final peak the two versions were within 0.04 dB — the old
peak-referenced makeup simply folded the normalize into the solve, so the step
was invisible. On the owner's own 35 s narration take at Input 30:

| | makeup | peak | p99.9 | rms | rms at -1 dBFS |
|---|---|---|---|---|---|
| source | — | -1.00 | -6.28 | -21.68 | — |
| peak reference (old) | +13.95 | -1.00 | — | -16.24 | **-16.24** |
| percentile (ships) + manual normalize | +12.28 | -2.73 | -6.04 | -17.91 | **-16.17** |

⚠ **THE REPRO FAILED TWICE BEFORE IT SUCCEEDED, AND THE SECOND FAILURE WAS THE
INFORMATIVE ONE.** Synthetic fixtures showed no shortfall at all, because a
sustained-tone fixture has its peak sitting on its own 99.9th percentile — match
the percentile and the peak comes with it. Real narration has short transients
that a percentile cannot see (peak 5.3 dB over p99.9 here). Then the first real
repro still missed by 0.93 dB of rms at an exactly matching p99.9, which was
**the input alignment**: the owner's panel read `align +3.5` and the repro ran
with none. With `inputAlignDb: 3.52` — which our own module computes for that
file, against the app's +3.5 — the repro matched the app's render to 0.01 dB on
all three statistics and its makeup to 0.02 dB.

#### The objection that was wrong

Asked "can't we simply add a peak normalize step after the makeup solve?", the
answer given was no: restoring the peak afterwards is arithmetically the same as
solving for the peak, so it would bring back the knob that ran backwards.

⚠⚠ **THAT IS TRUE ONLY WHILE THE CEILING IS IDLE.** The ceiling is a limiter.
Once it is catching peaks, the two paths are different operations, and the
sweep that had already been run said so:

| Input | 20 | 30 | 40 | 50 | 60 | 70 | 80 | 90 |
|---|---|---|---|---|---|---|---|---|
| restored, rms | -17.54 | -16.24 | -17.17 | -16.95 | **-16.94** | -17.09 | -17.30 | -17.61 |
| peak-referenced | -17.54 | -16.24 | -17.46 | -18.05 | **-19.21** | -19.79 | -19.52 | -20.26 |

Identical where the ceiling does nothing, up to **2.3 dB better** where it
works, and flat across the knob instead of sliding 2.7 dB. The restore is
strictly better than the reference it was accused of being.

#### What shipped

`peakRestoreTrimDb` / `restorePeakToCeiling` in `dsp/makeupReference.js`, called
from `applyFET1176Region`, which now resolves `{ buffer, trimDb }` and reports
the trim in the toast rather than adding gain silently.

⚠ **SCALING THE FINISHED RENDER IS EXACTLY ADDING THE TRIM TO BOTH
`outputGainDb` AND `ceilingDb`** — verified bit-identical to 1.2e-7 (float32
rounding) over a nine-point sweep, because the ceiling's knee is defined in dB
relative to its own threshold and is homogeneous. Scaling is preferred anyway:
no second render, and no caller can update one number and forget the other.

⚠⚠ **THE TRIM IS MEASURED ON THE WHOLE RENDERED REGION, NEVER THE SOLVE'S
WINDOW, AND THAT IS THE WHOLE SAFETY ARGUMENT.** The makeup is solved on a
capped start-anchored window; `windowPeak <= wholePeak` always, so a
window-derived trim is too generous, and applied with the ceiling raised to
match it would push a late loud passage PAST the source peak — the one guarantee
the ceiling exists to provide, and a clip on anything near 0 dBFS. On the
owner's file the two agree exactly, but only because its loudest moment happens
to fall inside the first 30 s; that is luck, not a property.

⚠ **PREVIEW AND APPLY CAN NOW DIFFER, BY UP TO ~1.9 dB AT LIGHT SETTINGS** (and
under 0.1 dB from Input 40 up, where the ceiling already holds the peak). The
preview cannot know the region's rendered peak. Everywhere else in this codebase
preview and apply are sample-identical; this is the one stage where they are
not, and it is an explicit decision by the owner, recorded here so it is not
read later as an oversight.

⚠ **IT UN-MATCHES THE A/B.** The percentile reference put the body at source
level, so a before/after comparison was hearing compression rather than level.
With the restore the body sits up to 1.9 dB above source at light settings, and
louder wins every blind comparison. Flagged before building; accepted.

⚠ **NO PRESET RE-CUT.** It is a pure output trim applied after the compression:
gain reduction and character are untouched, and `output` is canonicalised to 0
and solved per file, so nothing a preset stores moves.

Verified end to end on the owner's file: Input 30 now lands at **-1.00 dBFS,
rms -16.24**, against their manual FET-then-normalize at -1.00 / -16.18.

---

### OptoSmooth's curve, revisited — the quartic, and two of my own errors

The shipping cell and valve curves are Tube Saturation's, chosen by ear, and
CLAUDE.md is explicit that no measurement backs them. The owner's complaint came
back inverted from the one they were brought in to answer: the harmonics are
liked, the behaviour on loud peaks is not, and FET Punch's measured polynomial
sounds cleaner by comparison. So: can a polynomial fitted to the LA-2A do better?

- **⚠⚠ THE IDENTIFICATION WAS ALREADY IN THIS LOG AND I REDISCOVERED IT WITHOUT
  NOTICING — see the entry above beginning "THE LALA HAS AN OUTPUT STAGE TOO".** It
  had already recovered `x + a₃x³ + a₄x⁴` from 21 measured numbers, with
  **a₄ = 3.281e−2** and **a₃ = 1.102e−3**. Working from the same log's harmonic
  columns I re-derived **a₄ = 0.032812, a₃ = 1.1017e-3** — the same constants to four
  figures — and wrote them up as a fresh finding. They are not.
- **⚗ WHAT THE REDISCOVERY IS WORTH IS CORROBORATION, AND ONLY BECAUSE IT USED A
  DIFFERENT SUBSET.** The original recovered `a₄` from H2 and from H4 independently
  (3.281e−2 against 3.259e−2, 0.7 % apart), pinned H2:H4 at **12.00–12.10 dB** at
  every level from −30 to −1 against `cos⁴`'s 12.041, and held all constants to four
  figures across 30 dB. Mine fitted `a₄` to the **−18 dBFS H2 row alone** and then
  predicted −40, −1 and +9.2 dBFS to **0.00 dB** and H4 at −18 to 0.06. Same answer
  from a different direction — which is the only reason this bullet is worth keeping
  rather than deleting.
- **⚠ THE ORIGINAL IS THE STRONGER DERIVATION AND SHOULD BE CITED IN PREFERENCE.**
  It also records what mine did not: LALA's fundamental gain is **−0.24 dB at every
  level**, and its frequency sweep is flat to **0.3 dB** from 50 Hz to 5 kHz, which
  is what puts the stage in the memoryless class at all.
- **⚠ THE FET'S ORDERS ARE THE WRONG ONES TO PORT, WHICH WAS THE ORIGINAL
  QUESTION.** FETish is orders 4 and 5 (H2 3.00, H3 4.04); LALA is 4 and 3. Copying
  `POLY_C4`/`POLY_C5` across would put H3 at slope 4 where LALA measures 1.95 — the
  mirror image of how the `tanh` failed. The FAMILY transfers; the coefficients do not.
- **⚠ AND CHOOSING LALA IS A NARROWER CHOICE THAN "PICKING A SIDE".** The standing
  position is that the two emulations disagree by 10–77 dB and any refit picks one.
  That holds for MAGNITUDE. On SHAPE there is only one usable reference: **CLA-2A's
  H2/H3 slopes of 0.77/0.66 are not reachable by any memoryless polynomial**, since a
  genuine third-order term goes as level². CLA-2A abstains rather than disagreeing.

**⚠⚠ THE FIRST BENCH REPORTED A DEPTH CEILING AND THERE IS NO SUCH THING. ONE BUG,
THREE WRONG FINDINGS.** It printed a fold at drive 1.976, a monotonicity ceiling
8 dB below the Moore anchor, and the conclusion that the shape could not carry the
hardware's magnitude without borrowing the FET kernel's partner term. All three were
artifacts of guarding the polynomial's domain in **x** when the drive convention
evaluates it at **u = d·x**. Guarded in u the drive cancels out of the slope —
`f(x) = g(d·x)/d` so `f'(x) = g'(d·x)` — the stage presents a minimum slope of
**0.8721 at every drive from 0.25 to 40**, and the Moore median sits at drive 2.70
with peak u = 0.34, well inside the measured domain. No cap, no invented knee, no
partner term. `test/dsp/la2aQuarticCurve.test.js` now pins the property the mistake
turned on: minimum slope must be the SAME NUMBER at every drive.

⚠ The bounding behaviour that was asked for falls out of the correct guard rather
than being added: past |u| = 1 the curve continues linearly at the edge slope, and
raising drive moves that corner to |x| = 1/d — so the stage soft-clips harder as it
is driven while still tracking gain reduction.

**⚠⚠ AND A SECOND ERROR, IN THE PEAK-LEVEL SWEEP THAT WAS MEANT TO SETTLE IT.** A
linear amplitude was passed into a helper expecting dBFS, so three rows labelled
−12 / −6 / −3 dBFS were all pinned near full scale. **The tell was in the output and
went unread: H2 moved 0.1 dB across a nominal 9 dB sweep**, which no level-dependent
curve does. Every conclusion drawn from that table was withdrawn and re-measured.

- **⚗⚗ THE PREFERENCE IS THE EVEN/ODD BALANCE, NOT THE AMOUNT — AND THE MATCHED TEST
  IS WHAT SHOWS IT.** At the shipping drives the quartic is simply less (THD 0.70 %
  against 3.26 % at −6 dBFS peak, PR 60), which on its own would explain "cleaner"
  with no claim about shape. Raising Cell sat until TOTAL DISTORTION MATCHES, the
  difference survives and localises:

  | −6 dBFS peak, PR 60 | H2 | H3 | H3−H2 | THD |
  |---|---|---|---|---|
  | TubeSat (ships) | −30.9 | −36.1 | −5.2 | 3.26 % |
  | Quartic, Cell sat 3.2 | −29.9 | **−48.7** | **−18.8** | 3.26 % |
  | TubeSat (ships), −1 dBFS | −27.2 | −29.1 | −1.8 | 5.63 % |
  | Quartic, Cell sat 5.7, −1 dBFS | −25.1 | **−48.1** | **−23.0** | 5.63 % |

  At identical total distortion the quartic puts **12–19 dB less third harmonic**
  into the peaks with H2 essentially matched. ⚠ It appears only at PEAK levels — at
  −18 dBFS the relation inverts — which is exactly where the complaint lives.
- **⚗⚗ THE OWNER'S CHOSEN SETTING TAKES MORE DISTORTION, NOT LESS, WHICH IS THE
  STRONGER RESULT.** Auditioned live on the bench panel, the verdict was
  Quartic/Quartic at **Cell sat ≈ 5** — "warmer than before but still smooth and not
  edgy at the peaks". Measured against the shipping curve at PR 60:

  | peak | curve | H2 | H3 | H3−H2 | THD |
  |---|---|---|---|---|---|
  | −12 | TubeSat | −44.1 | −45.4 | −1.3 | 0.83 % |
  | −12 | Quartic 5.0 | −39.0 | −50.4 | −11.4 | **1.19 %** |
  | −6 | TubeSat | −30.9 | −36.1 | −5.2 | 3.26 % |
  | −6 | Quartic 5.0 | −26.7 | −48.8 | −22.1 | **4.66 %** |
  | −1 | TubeSat | −27.2 | −29.1 | −1.8 | 5.63 % |
  | −1 | Quartic 5.0 | −25.3 | −48.0 | −22.7 | 5.49 % |

  **More total distortion and more second harmonic — the "warmer" — with 13–19 dB
  less third.** The ear report and the measurement agree without either being told
  about the other, and it rules out "it just does less" as the explanation.
  ⚠ Crest is level with TubeSat throughout (11.68 vs 11.92 dB at −6); rms runs
  **0.4–0.9 dB hot at peaks**, which biases a blind A/B slightly and is small against
  a 13–19 dB harmonic difference, but is not zero and is not corrected for.
- **⚠ THE HIGH-ORDER "GRIT" SHARE IS A RED HERRING ON THESE CURVES, and the first
  pass at this comparison led with it.** The shipping cell curve's ladder runs past
  H8 where a degree-4 polynomial stops dead at H4, which invites "the dense ladder is
  the harshness" — but energetically that content is **0.11 %** of its distortion at
  −6 dBFS. Worse, through the FULL kernel the ladders above H4 are identical across
  all three configurations to 0.1–1 dB, so most of it is not the curve at all.
  The axis that separates them is H3.
- **⚗⚗⚗ THE ARCHITECTURE QUESTION IS SETTLED BY EAR, AGAINST THE PAPER — AND THE
  THREE VERDICTS RANK IN EXACT ORDER OF ODD-HARMONIC SHARE.** Moore's six hardware
  units are ODD-dominant under compression (H3−H2 **+16 to +44 dB**), attributed to
  the T4 cell rather than the valves. **GAIN MOD at the cell + QUARTIC at the valve**
  is the only configuration where every stage is measurement-backed, and it measures
  H3−H2 **+18.8 dB**, inside the paper's band. Auditioned, the verdict was
  "definitely worse — a lot of colour, not a neutral sound; could be useful in
  certain applications but probably not wanted for general use."

  Share of distortion energy that is ODD-order, PR 60, full kernel:

  | peak | TubeSat/TubeSat | Quartic/Quartic 5.0 | GAIN MOD/Quartic |
  |---|---|---|---|
  | −12 dBFS | 43 % | **7 %** | **100 %** |
  | −6 dBFS | 23 % | **1 %** | **99 %** |
  | −1 dBFS | 39 % | **1 %** | **98 %** |

  The three listening verdicts — preferred, previously shipped, rejected — order
  themselves **1 % → 23 % → 99 %** odd content, monotonically, across three separate
  auditions.
- **⚠⚠ AND TOTAL DISTORTION ORDERS THE OTHER WAY, WHICH IS WHAT MAKES THIS A REAL
  FINDING RATHER THAN A RESTATEMENT OF "CLEANER IS BETTER".** At −6 dBFS the THD of
  the three runs **4.66 % (preferred) / 3.26 % (previous) / 1.94 % (rejected)**. The
  REJECTED configuration is the cleanest one by total distortion, and by a factor of
  two. Whatever the ear is tracking here, it is not how much.
- **⚠ THE GAIN MODULATION'S LADDER IS WHY IT READS AS "COLOURED", and the shape is
  distinctive rather than merely large.** At −6 dBFS it returns H3 **−37.7**, H5
  **−39.1**, H7 **−43.2** with H2 at −56.5 and H4 at −63.5 — a slowly-decaying
  odd-only comb where H5 sits within 1.4 dB of H3. That is the signature of a gain
  being modulated at 2f rather than a waveform being bent: sidebands at f and 3f, and
  their own sidebands above. It is a correct model of the mechanism the paper
  measures; it is also unmistakable on voice.
- **⚠ ONE LISTENER, SIGHTED, ONE PASSAGE, THREE CONFIGURATIONS.** The ordering is
  clean and the measurements were taken after each verdict rather than before, but
  this is not a blind panel and should not be written up as one.

⚠⚠ **THE CURVE IS IDENTIFIED AT THE VALVE AND IS BEING USED AT THE CELL, AND
NOTHING MEASURES THAT.** Both sweeps behind it were captured at **Gain 0 / PR 0** —
cell idle — so they characterise the OUTPUT STAGE and say nothing about what the T4
should do. LALA's own under-compression captures are ratio, taper, ballistics and
side-chain; none of them read harmonics. So `Quartic` at the CELL is an ear choice
wearing a borrowed shape, in exactly the category the Tube Sat cell curve is in, and
the pedigree does not transfer across the stage boundary. The only cell-under-
compression harmonic data in this repo remains LAEA's ~0.06 % odd at 24.9 dB GR
(a different unit) and the Moore paper's six hardware units. ⚠ The VALVE selection is
a different matter — there the reference measured exactly the stage it is being put in.

**SHIPPED — QUARTIC AT BOTH STAGES, CELL DRIVE 5.** `LA2A_KERNEL_DEFAULTS` now
selects `quartic` at the cell and the valve and `CELL_CURVE_DRIVE_MAX` moves 1.5 to
5. The divergence that implies is deliberate and is stated wherever it ships: Moore's
hardware is odd-dominant under compression and this is not. Same class of decision as
the Tube Sat curve it replaces — an ear verdict overruling a measurement — with two
differences worth having: the SHAPE is identified from a reference rather than
invented, and the measurement-faithful alternative was built, heard and rejected
rather than argued about.

⚠ **THE DRIVE IS A DIFFERENT QUANTITY IN EACH CURVE, SO 1.5 -> 5 IS NOT A DEPTH
INCREASE.** On the split soft clipper it sets how far into the knee the cell runs; on
the quartic it scales `c4` as d³. A value from one is not a voicing in the other, the
same hazard `fetDrive` carries between the FET kernel's `tanh` and `poly`.

⚠ **`LA2A_TUBESAT_PATCH` RESTORES THE PREVIOUS VOICING BIT-IDENTICALLY** — verified
against the pre-change kernel at PR 60, worst |diff| **exactly 0**. It carries the
DRIVES and not just the curve names, which is the whole point: `CELL_CURVE_DRIVE_MAX`
moved with the curve, so selecting `vocalsat` alone gives Tube Saturation's curve at
three times the drive it was voiced at — a configuration that has never shipped and
was never auditioned. That is the silent-partial-restore bug `fet1176Curve.test.js`
documents on the other plugin, and the guard is now duplicated here.
⚠ It is NOT `LA2A_LEGACY_PATCH`, which goes back further to `tanh` + `gainmod` and
remains the baseline five test files measure against.

- **⚗ NO PRESET RE-CUT, AND THE REASON IS STRUCTURAL RATHER THAN LUCKY.** The shaper
  sits after the detector, so curve selection cannot move the gain envelope: measured
  across PR 30/45/55/60/65/75, avg and max gain reduction are **bit-identical** for
  the quartic, Tube Sat, the gain modulation and the legacy patch alike. And
  `OPTO_SMOOTH_PARAM_KEYS` stores `mode / peakReduction / gain / r37 / lookahead /
  autoMakeup` — no curve, no drives. So every factory preset delivers the reduction it
  always did and only its character moved, which is the intended change. Pinned, so
  that if it ever stops being true the presets get the `fet-recut-presets.mjs`
  treatment instead of drifting silently.
- **⚠⚠ CHANGING THE DEFAULT WAS NOT ENOUGH, AND A TEST CAUGHT WHAT WAS LEFT.** The
  kernel's unknown-name fallback is a SEPARATE statement of what ships, and after the
  default moved it still landed a typo or a stale stored param on `vocalsat` — the
  previous voicing, silently, which is precisely the failure the fallback's own note
  says it exists to prevent. Every named mode is now matched explicitly with the
  DEFAULT as the else-branch, so the next curve change breaks the list rather than the
  fallback.
- **⚠ SCHEPS IS RE-VOICED WITH IT, BY INHERITANCE, AND THAT IS THE DOCUMENTED HAZARD.**
  It passes no curve keys to the embedded kernel, so it takes the new defaults. Its
  `squash` calibration is untouched — the detector is unaffected and gain reduction is
  bit-identical — and its delivered level moved **≤0.09 dB** (squash 40: peak −3.576 →
  −3.551; squash 60: −5.616 → −5.530). Small, but not zero, and not corrected for.
- **⚠ EMPHASIS SHIPS AT 50 ON A CURVE IT WAS NOT TUNED FOR.** Its 50 was cut against
  Tube Saturation's curve. Swept 0/50/100 on a steady tone it is inert on BOTH curves
  (H2 within 0.1 dB), which is the one probe that cannot see it — its own note records
  that its effect is a burst/onset quantity and that the −1.13 dB crest figure does not
  transfer to speech. So it is carried over unexamined and is the obvious next thing to
  re-audition.


⚠ **THE PER-STAGE SPLIT WAS THE ONLY SHIPPING-PATH CHANGE.** One `vsCurve` object
served both stages — workable only because the cell reads `transferAt` and the valve
reads `transfer`/`inverse` — and two selectable curves forced them apart. Checked
rather than claimed: rendered against the pre-change kernel at PR 0/25/50/75/100 ×
gain 0/6, plus `LA2A_LEGACY_PATCH` and the gain modulation, worst |diff| is
**exactly 0**.

⚠ **THE TANH IS GONE FROM BOTH BENCH PANELS**, along with FET Punch's Legacy kernel
button and OptoSmooth's Valve drive / Valve bias sliders — the latter two are
constants OF the tanh and moved nothing once it was unselectable. The KERNEL MODES
STAY: `LA2A_LEGACY_PATCH` is the baseline five test files measure against and
`FET_LEGACY_PATCH` is pinned by `fet1176Curve.test.js`, and both tuning stores keep
their keys so those tests are untouched.

⚠ **THE MISSING-INSTALL TRAP RECURRED**, exactly as the correction above this entry
records it: a fresh container reported **13 failures** on a clean checkout. Same
cause, `node_modules` absent. Diagnosed from the error text this time rather than
from a clean-checkout comparison — the failures all read `Cannot find package 'vue'`
or `'uuid'`. With dependencies installed: **1391 tests, 1391 pass, 0 fail**, and
`npm run smoke` opens all thirteen panels clean.

---


### Emphasis on the quartic — and three tone probes that pointed the wrong way

Emphasis ships at 50, cut against Tube Saturation's curve, and was carried across
to the quartic unexamined. The question was whether it even works the same way.

- **⚠ THE FIRST PROBE WAS AT 150 Hz, BELOW THE 1800 Hz CORNER, AND READ "INERT ON
  BOTH".** That is what a pre/de-emphasis pair does below its own corner, and it
  says nothing about the band the control acts in. Recorded because the reading
  was reported as an answer before anyone noticed which side of the corner it sat
  on.
- **⛗ SWEPT ACROSS FREQUENCY, THE MECHANISM IS THE SAME ON BOTH CURVES AND THE
  MAGNITUDE IS NOT.** THD at PR 60, −6 dBFS tone, Emphasis 0 → 100:

  | probe | quartic | tube sat |
  |---|---|---|
  | 200 Hz | −0.04 dB | −0.09 dB |
  | 1 kHz | −5.33 dB | −4.44 dB |
  | 2.5 kHz | −0.78 dB | **+7.52 dB** |
  | 5 kHz | **+1.79 dB** | **+10.95 dB** |

  Below the corner it suppresses — harmonics land where the de-emphasis cuts them,
  which is "absorb rather than excite". Above it, the fundamental itself is driven
  into the nonlinearity and it excites. ⛗ The tube-sat 5 kHz row reproduces the
  ledger's own "~11 dB on bright sustained vowels" almost exactly, which is the
  probe validating itself against a known number. The quartic pays about a sixth
  of it, most likely because a +12 dB boost pushes it past `|u| = 1` into the
  LINEAR continuation, which makes no new harmonics, where the same boost drives
  Tube Sat's split soft clipper deeper into its knee.
- **⚠⚠ AND THAT WHOLE TABLE IS THE WRONG INSTRUMENT FOR THE QUESTION ACTUALLY
  ASKED.** On the strength of it the recommendation was to try Emphasis 100 on the
  quartic, since the cost that had forced 100 → 50 looked largely gone. Auditioned:
  **"fuller/softer/fatter at 100, but grinds a bit more at the peaks."** Both
  halves of that contradict the single-tone measurement, which says 100 is cleaner
  AND less warm at every level (H2 −25.8 → −30.7 dBc at 900 Hz, high-order share
  falling too).
- **⛗⛗ A MULTITONE REPRODUCES THE EAR EXACTLY, AND EXPLAINS WHY A TONE CANNOT.**
  Twelve tones on prime bins, so no sum or difference of two inputs lands on a
  third and every non-input bin is distortion. PR 60, quartic:

  | peak | emph | distortion / signal | share above 5 kHz |
  |---|---|---|---|
  | −12 dBFS | 0 / 50 / 100 | −30.62 / −30.62 / −30.62 dB | 1.5 / 1.5 / 1.5 % |
  | −6 dBFS | 0 / 50 / 100 | −25.27 / −24.98 / **−23.70** dB | 0.7 / 1.2 / **2.2 %** |
  | −3 dBFS | 0 / 50 / 100 | −22.43 / −21.98 / **−20.74** dB | 1.3 / 2.1 / **2.8 %** |
  | −1 dBFS | 0 / 50 / 100 | −20.71 / −20.43 / **−19.49** dB | 1.4 / 2.3 / **2.7 %** |

  Emphasis 100 adds **1.2–1.6 dB** of distortion and **triples** the share above
  5 kHz — and does nothing whatever at −12 dBFS. Level-dependent extra HF
  distortion is "grinds at the peaks", stated as a number. A single tone has
  nothing to intermodulate with, so the de-emphasis simply attenuates that tone's
  own harmonics and the control looks benign.
- **⚠ THE TWO DESCRIPTIONS ARE ONE MECHANISM, SO THE DEPTH KNOB CANNOT SEPARATE
  THEM.** "Fatter" and "grinds" are both the same added IMD energy at high level.
  No position of Emphasis buys one without the other, which makes the shipped 50 a
  real compromise rather than an inherited number.
- **⚠⚠ THE CORNER WAS EXPOSED ON THE BENCH TO BREAK THAT TIE, ON A PREDICTION THAT
  WAS WRONG.** The reasoning was that lowering it would fatten the low-mids while
  exciting less of the grind band. A HIGH shelf with a LOWER corner boosts MORE of
  the spectrum, not less, so it raises both together: at −6 dBFS peak, Emphasis
  100 measures **−23.70 dB / 2.2 %** at the stock 1800 Hz and **−21.97 dB / 3.7 %**
  at 600. `emphasisCornerHz` ships as a bench control anyway — it is a real axis
  and it is now measured rather than guessed at — but not as the escape hatch it
  was reached for. ⚠ The sign of this bullet is right and its FRAMING was still
  wrong: lowering the corner does make both worse, but the useful move is RAISING
  it, which the entries below measure.
- **⛗⛗ THE CORNER'S DIRECTION, SETTLED BY EAR AND CONFIRMED BY MEASUREMENT — AND IT
  IS THE ONE I HAD BACKWARDS.** Auditioned on real narration, RAISING the corner
  1800 → 2500 "virtually eliminates the high end distortion". The sweep agrees:
  added nonlinear energy over the Emphasis-0 render, on synthetic narration with
  sibilance, in 3–5 kHz, runs **0.54 / 0.34 / 0.20 / 0.06 / 0.02 dB** at corners
  **1200 / 1500 / 1800 / 2400 / 3200**. Raising the corner boosts less of the
  spectrum, so less reaches the curve, so less distortion is made. Lowering it does
  the reverse, which is what the original prediction had inverted.
- **⚠⚠ BUT THE CORNER IS ~75 % REDUNDANT WITH THE DEPTH KNOB, WHICH IS WORTH
  KNOWING BEFORE ANYONE SHIPS IT.** Nulling "Emphasis E at 1800" against "Emphasis
  100 at 2500" sample for sample, the best depth match is **E ≈ 65**, leaving a
  residual of **−40.3 dB re. output** — against the whole emphasis effect
  (0 vs 100 at 1800) measuring **−28.4 dB**. So a depth change reproduces about
  three quarters of a corner move in amplitude and a quarter of it is genuinely
  independent. The band distribution barely moves either: the 3–5 kHz to 200 Hz–1 kHz
  energy ratio sits at **1.02–1.09** across every depth AND every corner tested.
  ⚠ It is a real second axis, but a weak one — mostly a second way to set how much
  boost reaches the nonlinearity, not a way to change where the distortion lands.
- **⛗ AND THE SHIPPING DEFAULT IS ALREADY CLOSE TO THE AUDITIONED SETTING.** Emphasis
  50 at 1800 — what ships — nulls against Emphasis 100 at 2500 to **−39.2 dB**, within
  1.1 dB of the best match any depth achieves. Whether the preference survives a
  blind A/B against the stock patch is therefore an open question and the cheapest
  next test, since a difference that small may not be the corner at all.
- **⛗ CELL SAT IS THE BETTER ROUTE TO DENSITY, MODESTLY AND MEASURABLY.** At
  matched total distortion it puts less of it in the grind band: at −6 dBFS,
  Emphasis 100 at cell 5 gives −23.70 dB / **2.2 %** while cell sat 9 at Emphasis 0
  gives −23.99 dB / **1.8 %**; at −1 dBFS, −19.49 / **2.7 %** against cell 12's
  −19.53 / **2.4 %**. Same density, roughly 10–20 % less of it above 5 kHz. ⚠ A
  consistent direction rather than a dramatic win, and it does not separate the two
  either — on this curve, added density at peaks brings HF intermodulation with it.

⚠⚠ **THE PATTERN WORTH KEEPING FROM THIS ENTRY IS ABOUT THE INSTRUMENT, NOT THE
KNOB.** Three single-tone probes in a row gave confident answers that the ear
contradicted: inert (wrong side of the corner), then cleaner-and-thinner (no
intermodulation), then a corner prediction with the shelf's own direction
backwards. The ledger already warns that tone THD understates a memoryless shaper
on programme by ~11 dB; what this adds is that on a control which REDISTRIBUTES
spectrum, a single tone does not merely understate the effect, it can reverse its
sign. Reach for the multitone first on anything touching spectral balance.

**SHIPPED — EMPHASIS 85 ON A 2300 Hz CORNER**, up from 50 at 1800.

- **⛗ WHERE 1800 CAME FROM, SINCE IT WAS NEVER RE-DERIVED FOR THIS STAGE.** It is
  Tube Saturation's constant, ported wholesale with the rest of the pair, and its
  own note gives the entire derivation: *"low enough to cover the consonant and
  attack region a voice puts its edge in, high enough to leave the fundamental and
  the first formant out of it — the pair must not turn into a bass control, because
  whatever it boosts into the curve is what the curve distorts most."* **No
  measurement picked it.** Two constraints bracketed a range and 1800 sits inside
  it — unlike `EMPHASIS_MAX_DB`, whose note says plainly "12 dB because that is
  what the measurement above used".
- **⛗ 2300 SERVES THAT REASONING BETTER, so this is a re-reading rather than a
  rejection.** The stated rule leaves out the fundamental and the FIRST formant. On
  speech that is too low a bar: a voice's SECOND formant runs to roughly
  2000-2400 Hz, so an 1800 Hz corner is already inside the vowel body the pair was
  supposed to stay clear of. 2300 puts the shelf above most of F2 and leaves it on
  the consonant and sibilance edge, which is what the original sentence was
  reaching for.
- **⚠ AND THE CONSTRAINT THAT SET 50 NO LONGER BINDS.** The ~11 dB of worst-case
  distortion that forced 100 → 50 is a property of Tube Saturation's curve being
  driven into its knee by the shelf. The quartic pays about a sixth of it — THD at
  a 5 kHz probe, Emphasis 0 → 100, moves **+1.79 dB against Tube Sat's +10.95** —
  most likely because a +12 dB boost pushes the quartic past `|u| = 1` into its
  linear continuation, which makes no new harmonics.
- **⛗ SO THE NEW PAIR COSTS LESS THAN THE OLD ONE WHILE CARRYING MORE DEPTH.** Added
  nonlinear energy over the Emphasis-0 render, on narration with sibilance, in
  200 Hz-1 kHz / 1-3 kHz / 3-5 kHz:

  | setting | 200 Hz-1 kHz | 1-3 kHz | 3-5 kHz |
  |---|---|---|---|
  | 50 @ 1800 (what shipped) | 0.028 | 0.133 | 0.330 dB |
  | **85 @ 2300 (ships now)** | **0.027** | **0.116** | **0.301 dB** |
  | 100 @ 1800 | 0.093 | 0.289 | 0.452 dB |

  That is why it is a change of BOTH numbers and not of one: 85 alone at 1800 would
  cost more than the 50 it replaced, and the corner is what pays for it.
- **⚠ `EMPHASIS_CORNER_HZ` NOW DIFFERS FROM `vocalSatProcessor.js`'s CONSTANT OF THE
  SAME NAME, DELIBERATELY.** They are separate declarations because importing across
  would pull a module that calls `registerProcessor` at module scope into this
  worklet bundle — the duplicate-registration bug at the top of `dsp/satCurves.js`.
  The divergence is not drift and must not be "fixed" by wiring them together.
- **⚠ `LA2A_TUBESAT_PATCH` PINS 50 AND 1800 AS LITERALS**, for the third time in this
  entry's worth of changes and for the same reason: a patch whose job is "the
  previous voicing, exactly" must not track constants that have just moved.

---

---

### Available but Not Active in Current Presets

- **Room tone padding** (`roomTonePad`) — Stage implemented; not currently in any preset's stages array
- **Dereverberation** (`dereverb`) — Stage implemented; commented out in presets
- **VAD gate** (`vadGate`) — Stage implemented; disabled in current presets
- **Bandwidth extension** (`bandwidthExtension`) — Stage implemented; `enabled: false` in noise_eraser preset
- **Harmonic exciter**, **breath reducer**, **throat click attenuator** — Stages implemented; not in any active preset

---

## Freemium Gates

| Tier | Export | Batch | Quality |
|---|---|---|---|
| Free | MP3 128 kbps | No | In-browser preview at full quality |
| Credits ($0.50/export) | WAV / 320 kbps MP3 | No | Full quality |
| Creator ($9/mo) | WAV / MP3 / FLAC | Up to 5 files | Full quality |
| Pro ($24/mo) | Unlimited | Up to 20 files | Full quality + API |

**Critical implementation detail:** The in-browser preview must be full quality before the paywall. The user hears the cleaned result first. The export gate appears after the wow moment, not before it. Invest heavily in the before/after comparison UX — it is the primary conversion driver.

**Batch processing is the primary Creator tier gate** (not export count for audiobook narrators). Single-file stays free for the wow moment. Per-chapter ACX compliance reports bundle into batch.

---

## Input Formats

All decoding via FFmpeg server-side. All internal processing: **32-bit float PCM at 44.1 kHz**.

Accepted: WAV (16/24-bit), MP3, FLAC, AIFF, M4A/AAC. First step for every file: decode → resample to 44.1 kHz → convert to 32-bit float. Never process on integer PCM.

Narrators primarily upload WAV (16-bit, 44.1 kHz, mono). MP3 input supported for re-checking already-converted files.

---

## Output Formats by Preset and Tier

| Preset | Free | Creator (encoded) | Creator (WAV) |
|---|---|---|---|
| ACX Audiobook | MP3 128 kbps | MP3 192 kbps CBR (LAME, strict CBR — ACX requirement) | WAV 16-bit 44.1 kHz mono |
| Podcast Ready | MP3 128 kbps | MP3 320 kbps CBR | WAV 16-bit 44.1 kHz |
| General Clean | MP3 128 kbps | MP3 256 kbps CBR | WAV 16-bit 44.1 kHz |
| Noise Eraser | MP3 128 kbps | MP3 256 kbps CBR | WAV 16-bit 44.1 kHz mono |

ACX MP3 must be strict CBR. Use LAME via FFmpeg with `-b:a 192k -abr 0`.

---

## Tech Stack

**Server-side:**

| Concern | Technology |
|---|---|
| Decode / encode / resample | FFmpeg |
| Noise reduction | DeepFilterNet3 (`deepfilternet` / `libdf`), RNNoise (`pyrnnoise`), DTLN |
| Source separation (Noise Eraser) | Demucs `htdemucs_ft` (primary); ConvTasNet via `asteroid` (fallback) |
| Bandwidth extension | AP-BWE (`ap_bwe`), LavaSR — available but currently disabled in presets |
| Speech enhancement (General Clean) | ClearerVoice (`mossformer2_48k` or `frcrn_16k`) |
| Spectral analysis | Meyda.js (in-process, Node.js) |
| Enhancement EQ | FFmpeg `equalizer` filter (parametric biquad IIR) |
| Compression / dynamics | Custom DSP (JavaScript) — compression, parallel compression, vocal expander, auto leveler |
| RMS / LUFS measurement | libebur128 (node-ebur128 bindings) |
| True peak limiting | FFmpeg `loudnorm` (two-pass, 192 kHz upsample) |
| MP3 encoding | LAME via FFmpeg |
| Server framework | Express 5.1.0 (ES modules) |
| File upload | Multer 2.1.1 |

**Client-side:**

| Concern | Technology |
|---|---|
| Framework | Vue 3 (Composition API) |
| Build | Vite 8.0.1 |
| Styling | Tailwind CSS 4.2.2 |
| Waveform rendering | Canvas 2D API, peak data from server |
| Playback | Web Audio API (`AudioBufferSourceNode`) |
| Segment editing | Pure JS — no audio data touched |
| Export | Download blob from server response |

**Future commercial library evaluation (Sprint 6):** Krisp AI Voice SDK vs. DeepFilterNet3 on real narrator recordings.

---

## Processing Sprint Sequence

> ✓ = Complete and in production | ✗ = Not yet started

1. ✓ **Sprint 1** — Core pipeline (ACX Audiobook): FFmpeg decode + HPF + mono → DeepFilterNet3 → normalization + limiting → libebur128 → ACX certification → WAV/MP3 output
2. ✓ **Sprint 2** — Enhancement quality (ACX): Meyda.js EQ → silence exclusion → room tone padding → quality advisory flags (overprocessing, breath, plosive detection)
3. ✓ **Sprint 3** — De-esser + compression (ACX): F0 estimation → sibilance analysis → conditional de-esser → conditional compression
4. ✓ **Sprint 4** — Preset and output profile architecture: separate preset/output profile configs → Podcast Ready, General Clean → LUFS normalization path → output profile selector in UI → output measurements reporting for non-ACX profiles
5. ✓ **Sprint NE-1** — Noise Eraser core path: spectral subtraction → DF3 → tonal pretreatment → Demucs separation → separation validation → Stage 5–7; ConvTasNet (asteroid) added as fallback
6. ✓ **Sprint Auto-Leveler** — Auto Leveler + pipeline refactor: VAD-gated gain riding → silence analysis framework unified on frame-based measurement → pipeline becomes fully config-driven via preset `stages` array
7. ✓ **Sprint Pipeline Expansion** — Extended stage registry: clip-gain de-esser → corrective EQ → reference EQ → air boost → resonance suppressor → vocal saturation → room presence → spectral subtraction → click remover → hum detector → vocal expander → parallel compression → ClearerVoice integration (General Clean) → multi-pass crest-factor compression for all presets
8. ✗ **Sprint 5** — Batch processing (ACX): batch analysis → per-file processing → consistency pass → batch report *(Creator tier gate — primary differentiator for narrators)*
9. ✗ **Sprint 6** — Commercial library evaluation: Krisp vs. DeepFilterNet3 on real narrator recordings
10. ✗ **Sprint NE-3** — Noise Eraser benchmarking: test corpus across noise floor severity levels → validate bandwidth extension → Demucs vs. ConvTasNet comparison

---

## Launch Beachhead

**Voice actors and audiobook narrators.** Same profile, same communities, 100% audio-native workflow, acute recurring pain (ACX rejection), low competition at the simple-tool end.

**Day 90 milestone:** 10 paying customers.

**Primary community targets:** r/VoiceActing, r/audiobooks, ACX community forums, audiobook narrator Facebook groups.

**Community post formula:** Open with the pain → brief founder story → before/after audio clip → mention the tool almost as an aside → "try it free right now, no download required."

---

## SEO Priority

**Highest-priority SEO asset:** Free Audio Loudness Checker tool page (upload → report: RMS, peak, noise floor, ACX pass/fail). Drives qualified traffic, earns organic links, funnels directly into the core product.

**Tier 1 keywords (immediate fix intent):** "remove background noise from audio online," "normalize audio online free," "clean up audio online."

**Tier 2 keywords (compliance intent):** "how to pass ACX audio check," "ACX audio requirements," "podcast audio loudness standards."

---

## Positioning

> **"Upload any audio file. Get broadcast-quality sound in one click. No software to download, no learning curve, no audio engineering required."**

**One-line:** Professional results without professional complexity.

**Not a DAW. Not a video editor. Not a professional plugin host.**

**Competitive angle vs. Auphonic:** Cleaner UX, better free tier, voice-actor positioning, ACX-specific intelligence.

---

## Critical Implementation Rules

- **`outputStart` recalculation:** After any delete/trim/paste, recalculate from scratch for every segment. Do not attempt partial updates.
- **AudioContext on user gesture.** Never on page load.
- **Float32Array throughout.** Web Audio API uses [-1.0, 1.0] range.
- **Canvas pixel ratio.** Multiply canvas width/height by `devicePixelRatio` or waveforms are blurry on retina.

---

## Companion Documents

| Document | Status | Purpose |
|---|---|---|
| `docs/instant_polish_processing_spec_v3.md` | ✓ Present | Full processing chain technical specification. Authoritative source for all processing parameters, stage definitions, preset profiles, and output profile behavior. |
| `docs/instant_polish_compliance_model_v2.md` | ✓ Present | ACX certification system, quality advisory flag definitions, report JSON structure, and UI model. Authoritative source for all compliance and reporting behavior. |
| `docs/instant_polish_processing_spec_noise_eraser.md` | ✓ Present | Noise Eraser preset specification. Documents the separation-based processing stages and their parameters. Read alongside v3 spec. Note: the NE-1 through NE-7 stage numbering used in this doc is deprecated — NE is now a standard preset in the unified pipeline. |
| `docs/scheps_vocal_chain_thick_spec.md` | ✓ Present | Scheps Parallel, "Thick" character: signal chain, reference knob positions and the measured target curves. Authoritative on what the curves *are*; the biquad fit that reproduces them is `scripts/fit-pultec-curves.mjs`. Companion data: `data/pultec_curves/scheps_thick_curve_data.csv`. |
| `docs/scheps_vocal_chain_presence_spec.md` | ✓ Present | The complementary "Presence" character. Read alongside the Thick spec — the two share a signal chain and differ only in curve data. Note the post-EQ cut is anchored at 20 kHz deliberately; the Naming Note explains why the preset is not called "Airy". |
| `docs/fet1176_capture_protocol.md` | ✓ Present | FET Punch (1176) reference capture protocol: control-parity check, the four-bounce null test, the 38-bounce capture matrix and what the tooling's self-test already settled. Companion to `scripts/fet-ballistics.mjs`. |
| `docs/acx_production_workflow.md` | ✗ Not present | ACX narrator workflow reference. Context for why features exist and where Instant Polish fits in the production chain. |
| `docs/instant_polish_gtm.md` | ✗ Not present | Go-to-market strategy. Positioning, pricing, launch plan, SEO content map. |

**When in doubt about processing parameters, EQ values, noise reduction tiers, or output profile behavior: the processing spec v3 is authoritative. When in doubt about compliance reporting or advisory flags: the compliance model v2 is authoritative.**

---

### HF Softener — full entry (moved from CLAUDE.md, September 2026)

> Moved verbatim from the root `CLAUDE.md` Implementation Status list, which now carries a short current-state summary. Later fixes: HF COMP's Reso render is now its latency long before trimming (a short selection read a false top-end loss), and the Reso stage's comment no longer says the guard does not bound it.

- HF Softener — dynamic HF shelf per the "Dynamic HF Softener" spec (Modules A/B/C; v2 masking model and the input waveshaper deferred). **Monitoring** (`SoftenerScope.vue`, `SoftenerSpectrum.vue`, `hfSoftenerScope.js`): an ACTIVITY SCOPE on ClipperScope's layout (playhead centred, kernel history left, timeline lookahead right, dimmed) that draws the OUTPUT waveform with what was removed as an accent rim around it, plosive-window treatment in its own colour and a dashed line where the lisp guard stopped the cut; a REDUCTION readout splitting the total into DUCK · EQ · RESO (Reso's own `grDb`, which no meter showed before); the input's spectrum behind the curve with DETECT (dotted) and BAND (solid) marked; lamps on AIR MODE (the voicing weight in VOICED) and PLOSIVES. The kernel reports one scope point per process() call (`SCOPE_STRIDE` 4: input peak, peak after Duck and EQ before Air, dB the guard held back, burst weight), batched into the meter message. ⚠ **REDUCTION LANES HUNG FROM THE TOP EDGE WERE MOCKED UP FIRST AND REJECTED** as a second picture to relate back to the audio; painted on the waveform the rim sits on the "s" it came from, Pro-DS style. ⚠ The waveform is full band, so it is mostly a picture of the Duck: an EQ-heavy setting draws thinner rims than it sounds. ⚠ The guard line is an ESTIMATE — the held dB applied to the output peak, exact for the Duck and generous for the EQ. Panel: Duck, EQ, Detect, Air (makeup), Reso (the Reso stage's amount; 0 = out), Shape, HF COMP, AIR MODE, a header DELTA monitor (never sent to apply), and an **ADVANCED** row: **Guard** (the lisp guard's strength, 0 = off — it replaced the ON/OFF switch), **Band** (the EQ's corner) and **Plosives** (the T/K/P treatment). **Guard** maps 0–100 % onto a floor of −22 → −10 dB in a straight line, so 50 % is the −16 the switch shipped as (bit-identical) and Reso's floor moves with it, 4 dB above. Measured on the real clips: −20 and below cut the same as OFF at Duck 40 / EQ 20 (within 0.4 dB at 80 / 60), so the bottom of the knob joins OFF without a step; at −10 a strident "s" keeps −2 to −5.5 dB and its tilt turns positive. **Band** (3–6 kHz, default 4.5 = bit-identical) moves where the EQ CUTS — Detect moves where it LISTENS, and the two are deliberately independent: raising Detect for bright vowels says nothing about where a voice's "s" sits. At Duck 0 / EQ 60, 3 kHz takes David Greenberg's strident "s" −3.0 → −5.0 dB at 2.5–4.5 kHz and Messy and Bright's −5.6 → −8.4; vowels ≤ 0.2 dB at every corner, since the band only cuts during an "s". At the default EQ 20 the Duck does most of the work and Band moves ~1 dB. ⚠ **THE RETURN SHELF MOVES WITH THE CORNER ABOVE 4.5 kHz** (`bandTuningFor`): held at 11 kHz, a 7 kHz corner stopped a 24 dB cut at −20 and took 16 kHz down 4.5–10 dB, and 6 kHz already cost 16 kHz 2–5; moved in proportion the band reaches full depth at every corner and rate, and a high Band cuts higher air — only during an "s", which is what raising it asks for. Below 4.5 kHz the return stays and the band widens downward. **The chain is Duck → EQ → Air → Reso** — see Duck/EQ and Reso below. Context (50 %), Rotator (sidechain), Release (40 ms) and vowel release (on) were pinned after listening and are off the panel — Context made little audible difference; the kernel keeps them switchable, and the sidechain listen tap, for the bench and tests. ⚠ **Measured against the spec, two of its numbers do not hold**: the rotator's group delay is 0.29 ms worst case above 3 kHz, not ~0.7 ms, and it lowers detector crest factor on impulsive content (~2.4 dB on a glottal pulse train) but RAISES it ~1 dB on fricative noise, which an all-pass cannot make less peaky — so the 3–5 dB claim is unconfirmed and Module A's value is still the open question the spec flags. ⚠ The bypass trim is matched on the PEAK follower's reading (−0.5 dB), not RMS: an all-pass leaves RMS unchanged by construction. `test/dsp/hfSoftener.test.js` carries the spec's objective checks on synthetic voice; real-speech listening across the spec's five categories has not been done. **Three departures from the spec after listening**, each switchable for A/B: (1) ⚠ **the dulling was release CARRYOVER into the vowel after each "s"**, not vowels triggering the detector (vowels far from a sibilant measured 0.00 dB): the follower's release acts on the level, so recovery time scales with how hard the "s" was hit (65 ms at Amount 40 %, 116 at 80 %). **Vowel release** switches the follower to 10 ms while the low/mid band is voiced — post-"s" vowel −1.32 → −0.40 dB (−3.59 → −1.14 at 80 %) with gap chatter in an "s-t-s" run unchanged, since those gaps are unvoiced. ⚠ Two cheaper cures were measured and rejected: a shorter release fixes carryover but bounces 3.1–3.8 dB in consonant-run gaps, and moving the release onto the GAIN with a hold barely helps because it stacks on the detector's own decay. ⚠ The voicing flag decays in 5 ms, not 20: slower, it lingers from the vowel BEFORE an "s" and under-treats it by 0.5 dB. ⚠ It is a soft 6 dB crossover, not a switch — a hard threshold measured 0.35 dB apart at 96 kHz. (2) **Release** applies outside vowels; tuned as a control, now pinned at 40 ms. (3) **Band shape** (default): the 4.5 kHz shelf plus an opposite shelf at 11 kHz Q 0.8, gain ×1.2 so Amount's depth holds — 16 kHz is untouched at 44.1/48 kHz, never boosts > 0.15 dB; ~1 dB shallower at 96 kHz. **EQ (the `amount` param) is three straight lines** (`amountToThresholdDb` and friends): threshold −28 → −44 dBFS, TRUE ratio 1:1 → 6:1, max depth 0 → 24 dB; 0 % never engages; default 40 % (an owner choice: about twice the spec's 40 % cut, −6.1 vs −3.0 dB on synthetic voice). ⚠ The spec's `R` was a DIVISOR (reduction = over / R — its "3" is a true 1.5:1), and raising it cuts LESS, which a first "3:1 → 6:1" attempt did. ⚠ Two earlier maps were uneven in opposite directions — the spec's power-law threshold front-loaded the knob and a ratio linear in SLOPE back-loaded it (2, 3, then 6:1 in the last 20 %); measured per-10 % cuts ran −0.2 … −15.6 with each step bigger than the last. Linear in all three gives −1.5, −3.0 … −15.6, 1.55 dB per 10 %, breath ≤ 0.3 dB at 100 %. The band is built from TWO half-depth shelf/return pairs because one pair cannot dig past ~19 dB without cutting 16 kHz by 14 dB; responses add in dB, so two −12 dB pairs are a −24 dB band with 16 kHz at −0.6 dB. Previously 12 dB: threshold and depth rise together at a fixed 3:1, so the HF level that reaches full depth barely moved across the knob (−16 dBFS at 40 %, −17 at 100 %) and the top of the knob bought only 3 dB. The band's depth compensation is SOLVED per sample rate (`bandDepthComp`), not the ×1.2 constant it started as — the factor runs ×1.17–1.30 with depth at 44.1 kHz and to ×1.51 at 96 kHz, where the band also reaches higher (16 kHz −2.9 dB at 12 dB). **Detect** (3–8 kHz, default 4 kHz = the spec, bit-identical) moves the detector's high-pass corner, because bright vowels trip a 4 kHz detector: on David Greenberg's narration 4.9 % of vowel frames were dipped > 1 dB at Amount 40 (6.0 % at 70) against 0.3 % on Messy and Bright. ⚠ RAISING THE CORNER ALONE ALSO SHRINKS THE "s" CUT (−3.14 → −2.25 dB at 6 kHz), so the detector's gain is COMPENSATED (`detectCompDb`: what a reference "s" — noise, 5 kHz HP · 9 kHz LP — loses through the higher corner, +1.23 dB at 6 kHz): an ordinary "s" reads the same, vowel top end, which sits lower, drops out. Applied as detector gain, so threshold, lisp guard and voicing all move together. Compensated at 6 kHz: David's vowel triggering 4.9 → 0.1 %, his "s" −3.14 → −2.85, Messy and Bright's −5.37 → −5.17. **Thresholds are level-aligned**: T_base, L_ref and the voicing floor all shift dB-for-dB with the whole file's gated RMS (`regionAlignDb`, the same statistic and the same whole-file rule as OptoSmooth) against a nominal −20 dBFS, the spec's own L_ref. The detector is linear, so the gain curve is invariant to recording level to rounding; `levelOffset` is a file property, measured, never a user setting. **Lisp guard** (default on): a cut may never pull the HF detector below a held voice level (200 Hz–3 kHz, 15 ms attack / 500 ms hold) + `lispGuardFloorDb` (**−16**, was −18). ⚠ **SET AGAINST THE SERVER'S `clipGainDeEsser` CEILINGS**, measured in the server's own units (event peak over ±80 ms voiced RMS, its own scripts, two real clips): at −18 a guarded "s" stopped at −1.1 / +1.8 dB, 4–7 below the ACX ceiling (+6) and under every wet-branch ceiling (+3 to +4); −16 stops it at +0.2 / +2.9 and keeps ~60 % of Amount's travel above 40 %. Tighter flattens the knob (−13: +2.9 / +4.4, but 0.2 / 0.6 dB of travel from A40 to A100) — the server takes half the excess over a ceiling and this is a stop, so the floor is not meant to reach it. The figures below were measured at −18. **The floor is TILT-SCALED** (`lispGuardTiltWeight`, `tilt*` tuning): it relaxes by up to 20 dB with the fricative's own 5–10 kHz over 2–4 kHz tilt (4th-order bands, read on the input), full at +10 dB and above, fully relaxed at +3 and below, and voiced samples always keep the full floor. ⚠ A FLOOR SET FOR /s/ BLOCKS AN /f/ OUTRIGHT: a hot "F" in "Fix" after speech got 0.0 dB of cut at −16 (unguarded −2.5 / −10.9 at Amount 40 / 100); tilt-scaled it gets −2.5 / −6.0, and real non-strident events −3.6 → −7.0 (DG) / −2.8 → −5.0 (M&B) at Amount 100. ⚠ THE THRESHOLDS ARE A TRADE, NOT A CLASS BOUNDARY: David Greenberg's /s/ and both clips' /ʃ/ peak at 3–5 kHz and read +2 to +9, among the "F"s — 5/15 gave the "F" its whole cut back but took David's strident events −3.3 → −8.5 (the guard gone for him); 3/10 costs them −3.3 → −4.4 and M&B's −6.9 → −7.3. A /ʃ/ gets a partly relaxed guard; neither this cue nor the server's classifier (which called that "F" strident) can tell it from an /f/. ⚠⚠ **A FIXED 6 dB DEPTH CAP ON PEAKED FRICATIVES (and before it a threshold hold that made Reso inert on sibilance) SHIPPED AND WAS DROPPED** with the move after the cut — a raw cap took the same 6 dB from every "s", where the voice-relative floor takes only what is left above a normal one. ⚠⚠ **THE LISP GUARD SWITCH NEVER TURNED RESO'S GUARD OFF** until the Duck/EQ work: the kernel MERGES params, and the guard-off params omitted the keys, so the old floor stayed live — they are now explicit nulls, pinned by a test. ⚠ In detector units a normal "s" sits ~12 dB BELOW the voice level, so a floor at or above 0 blocks every cut — the first prototype did. It only ever shrinks a cut, so it cannot dull, and it removes most carryover by construction (the vowel's energy lifts the voice level past the "s"): post-"s" vowel at 100 % on hot sibilants −13.0 → −6.5 dB. ⚠ It deliberately FLATTENS THE TOP OF AMOUNT on well-behaved material — normal sibilants on the synthetic voice reach −4.7 dB and stop AT THE DEFAULT 40 % (−6.7 from ~50 % at −18; unguarded −5.8 at 40 %, −15.3 at 100 %), +12 dB-hot ones still reach −16.6. ⚠ At −18 the default was untouched on the peak; at −16 it is not — on real narration the default's "s" cut moved −3.3 → −2.6 / −5.6 → −5.4 dB. So the evenness of the Amount map holds with the guard off only. Pre-roll raised 1 → 2 s for the 500 ms hold. **Duck → EQ: two serial stages, two knobs** (they replaced Amount + Split; defaults Duck 40 / EQ 20). **Duck** turns the whole "s" down, shape and tone intact — the wideband de-esser, like the server's clip-gain de-esser — on its own macro (`duckTo*`: the EQ's threshold line, 1:1 → 4:1, 0 → 12 dB; 1 ms smoothing; 0 does not run). **EQ** is the band cut, and its detector HEARS THE DUCKED "s": it reads the input detector level plus the duck's gain in dB, so it takes only what the duck left and backs off as Duck comes up. ⚠ **SPLITTING ONE TARGET INTO TWO SERIAL GAINS WOULD HAVE CHANGED NOTHING** — a gain and a filter commute — which is why Amount + Split (one target, a share each, a constant total) was retired: with the EQ hearing the duck there is no constant total for Split to divide. ⚠ **THE EQ'S DETECTOR IS NOT A SECOND FOLLOWER ON THE DUCKED SIGNAL** — that was built first, and its 40 ms release lagged a deepening duck, so the EQ read the "s" as hotter than it was and the guard let the two stages reach −9.8 dB where it holds ~−5. The lisp guard caps each stage against the same held voice, the EQ's on the post-duck level, so it caps the TOTAL. EQ-only (Duck 0) is bit-identical to the old Amount/Split 0. **Plosive bursts (T, K, P releases) are caught and cut harder, with the lisp guard lifted** (`burst*` tuning): a closure — the whole band ≥ 15 dB under the held voice for 15–200 ms (a stop's silence, not a pause) — then within 10 ms the top-band detector rising ≥ 12 dB in 5 ms opens a 40 ms window (last 10 ms a fade) in which both stages' thresholds drop 6 dB and depths grow 6 dB. On the Hot Tees clip at Duck 40 / EQ 20 the five T's went −1.7…−6.1 → −5.3…−10.8 dB, S's unchanged; the guard had held "in To" at −7.4 at EQ 100 (−14.6 unguarded). ⚠ TIMING, NOT SPECTRUM: a T burst is peaked like an "s" (tilt +11), so the tilt cue cannot separate them. ⚠ THE WINDOW IS NOT CUT SHORT BY VOICING — the voicing weight reads a broadband burst as voiced, and a cutoff there closed it ~10 ms in, before the burst's peak (~15 ms after onset). ⚠ Fires ~0.6–0.8 /s on narration; k/t-into-s clusters give the "s" onset the treatment (real clips' S's +0.2–0.4 dB, shape no worse). ⚠ An "s" starting ABRUPTLY after 15–200 ms of silence is a false positive — the synthetic voice's isolated "s" is one, so tests of other features pass `burstsEnabled: false`; real "s" onsets (20–40 ms) are pinned as not caught. ⚠⚠ **THE WINDOW CLOSES WHERE THE VOICE LEADS** (`burstVoiceGate`, `voiceLed*`: the fast low/mid band over the fast top band, weight 0 at +4 dB and 1 at +10): most windows on real narration were VOWEL ONSETS after a pause or a voiced stop (voice band 16–33 dB over the top band; real T's −5 to +7, "s" cores under +3 at the 99th percentile), and the lowered threshold and lifted guard ducked those vowels 2–4 dB — the voice audible in Delta. Hot Tees' T's are unchanged to 0.1 dB. **The Duck also has its own vowel release** (`duckVowelReleaseMs` 3, on that same cue): the voicing weight's vowel release waits on the SLOW detector, so the Duck held −2.4 dB 10 ms into the vowel after an "s" — harmless on the EQ, whose tail is top band only, but on a broadband stage it is the vowel's own onset. Together they took the voice band out of the Duck's Delta by 2.7–7.2 dB on four real clips with the top band it removes moved ≤ 0.04 dB and the "s" cuts identical. Measured, default Duck 40 / EQ 20 against the old default (Amount 40): Messy and Bright's "s" −5.4 → −5.9 dB of 4.5–12 kHz with its 5–10 k / 2–4 k tilt changing −3.0 → −1.3; David's −2.8 → −3.0, tilt −1.4 → +0.3; the "s" in "fix slide" −6.9 → −7.5, tilt −5.6 → −2.9. Duck alone moves tilt ≤ 0.6 dB. Vowels away from any "s" are untouched; the vowel just after one dips ≤ 0.4 dB with Duck up. ⚠ The duck's smoothing is 1 ms, not the 3 first guessed: on a 150 Hz tone under ducked sibilants it only changes splatter above 4 kHz, while costing reduction. **Air** (0–6 dB, default 0) is an Air Boost lift AFTER the cut — the same curve by construction, shared from `dsp/airBandCurve.js` (moved out of `airBandProcessor.js`, which registers its own worklet and so cannot be imported into another), and in STATIC mode sample-identical to Air Boost with the cut idle. 0 does not run the stage. ⚠ **AN AUTO AIR AMOUNT WAS CONSIDERED AND NOT BUILT, BECAUSE THE CUT DOES NOT DULL THE VOWELS**: on two real narration clips the softener alone takes ≤ 0.16 dB off vowel top end (≤ 0.8 right after an "s"), so "restore what the cut took" sets Air ≈ 0. What drops is the FILE's top end, 2–7 dB above 5 kHz, because the "s" carries most of it — and matching that hands the cut back (David Greenberg's "s" −3.1 → ~−0.6). **HF COMP (default on) ADDS compensation to the Air knob — never replaces it; the knob is the user's alone — following the chain's measured top-end loss, as HALF of it** (`hfSoftenerAutoAir.js`, worker `hfSoftenerAutoAir`, over the selection's capped window, softener + Reso with Air forced 0, debounced on every control that moves the cut): 10·log10(E_out/E_in) above 5 kHz × 0.5, capped at 6 — David Greenberg +1.0 dB at Amount 40 / +1.3 at 70 / +2.6 with Reso 100, Messy and Bright +2.5 / +3.4 / +4.8. Half, not all: it answers the first impression of dullness, not a restoration of sibilance that is supposed to be gone — and in VOICED mode it lands on the vowels. ⚠ It was first built as an AUTO that OWNED the Air knob (OptoSmooth's contract) and was changed to an additive switch: kernel Air = knob + comp, clamped at `AIR_TOTAL_MAX_DB` (12). Apply re-measures first so it never renders a stale debounced value. **AIR MODE = VOICED** (default) addresses that trade instead: the lift is blended in by the vowel-release voicing weight (`out + w·(lifted − out)`, linear so a partial weight is a partial lift; 1 ms down, 5 ms up), so vowels keep 98 % of STATIC's lift while the "s" gets back 0.3 dB at Air 4 against STATIC's 2.9–3.1, and pauses 0.06 dB against 3.4–4.2 (room noise). ⚠ An "s" pressed between loud vowels still gets about half the lift on the synthetic voice — the voicing weight does not fully let go inside it; not retuned, since it also drives vowel release and SAT MODE. It is never in Delta: the kernel's delta is taken before it, and with HF RESO in the wrapper's delta reads the `preair` listen mode. **The input waveshaper (Drive, SAT CURVE, EMPH, SAT BAND, SAT MODE) was built here, auditioned, and MOVED OUT** to its own layered plugin, Saturation Bench (branch `claude/saturation-bench`): two combinations earned their keep — odd curve + REV + HF + VOICED as a vowel exciter, Quartic + OPTO + FULL + FULL for warmth — and both are saturation jobs, not sibilance ones. The softener is zero-latency again. **Reso** (knob 0 = out of the chain, no latency, bit-identical; default 0 — there is no separate on/off) inserts a band-limited ResoTame (frame 512, 5–12 kHz zone only, max cut 24, `hfSoftenerResoStage.js`) AFTER the softener — last in the chain — with **Reso** on the panel as an AMOUNT MACRO (0–100 %, default 20) over ResoTame's threshold, depth and max cut together — a knot table, `HF_RESO_KNOTS`. ⚠ **IT WAS ResoTame's THRESHOLD AND THAT WAS A SWITCH**: at depth 1 anything clearing the threshold is removed entirely (∞:1), so the knob decided WHETHER to cut, not how much. ⚠⚠ **AND IT RAN ON ResoTame's 200/500 ms BALLISTICS, WHICH MADE IT A SLOW EQ**: an "s" is 30–40 ms, so an isolated one reached −1.6 dB at 100 %, and the "s" cut it showed in speech was reduction BUILT ON THE VOWELS and carried in by the release — "s" cut and vowel cost were one quantity. On David Greenberg's narration (vowels plateau to 10 kHz, then roll off steeply — the peak reference reads that bend as a resonance) it cost 6.8 dB of vowel 8–12 kHz at 100 %. Now **15/25 ms** — the slow default exists to keep gain movement off low harmonics, and nothing that low reaches this zone; 80 → 25 ms release took the vowel just after an "s" from −3.8 / −3.4 to −2.0 / −1.2 dB at 100 %, cost the "s" ≤ 0.2 dB and REDUCED vowel gain flutter — so an "s" is cut by its own frames (isolated −4.3), and **voiced frames hold the macro's 0 % threshold** (`voicedSelectivityFloorDb` = 21, a ResoTame kernel param that is off for ResoTame itself: frame low/mid vs 4.5–12 kHz, crossfaded over 6 dB). On vowels the knob moves only depth and max cut — rings; the falling threshold reaches only unvoiced frames. The knots are the old law WARPED so the "s" comes down evenly on REAL narration (two clips averaged): at 100 % DG vowels −1.8 / "s" −5.7, Messy and Bright −0.1 / −7.1 at the 25 ms release (were −6.8 / −4.5 and −4.3 / −5.3), 0.5–0.8 dB of "s" per 10 %. ⚠⚠ **RESO NOW RUNS AFTER THE CUT, AND IT RAN FIRST BEFORE THAT**: a resonance suppressor removes PEAKS, and an /s/ whose peak is taken sounds flatter, not just quieter — the lisp. Turning the "s" down first (Duck) keeps its shape, and Reso's voice-relative guard then reads an "s" that is already near a normal level. Run first, Reso 40 took the "s" in "fix slide" −6.9 → −9.8 dB and flattened its peak 3.5 dB on top of the old default; run after Duck 40 / EQ 20, it takes −7.5 → −8.5, peak 1.1 flatter, and Reso 100 only −8.7. Messy and Bright's strident events −5.9 → −6.6 / −7.1 at Reso 40 / 100, David's −3.0 → −3.9 / −4.6; rings on vowels unchanged. ⚠ What the floor gives up is FAINT rings inside vowels (synthetic, 100 %: −15.1 → −7.7) — one frame cannot tell a ring at the level of the vowel's own top end from a spectrum bending there; strong rings are still taken in full. ⚠ Two reference shapes were tried first and rejected: a max-of-sides mean stops catching faint rings AND the "s", and a local linear fit costs David's vowels MORE at matched ring catch — the bias that cut his vowels is the same one that caught faint rings. **The Lisp Guard covers Reso too, as a NORMAL-"s" floor** (`lispGuardFloorDb` = `HF_RESO_LISP_GUARD_FLOOR_DB` −12, a ResoTame kernel param off for ResoTame itself, set by the softener's Lisp Guard switch): per frame, no cut may take the 4.5–12 kHz band below the HELD voice level (200 Hz–3 kHz, 15 ms / 500 ms — the softener's own) − 12 dB, so Reso takes only what Duck and EQ left above a normal "s". ⚠ −17.5 (the softener's LISP floor, carried over from when Reso ran first) let Reso 40 take a Duck 40 / EQ 20 "s" −7.6 → −11.3 and flatten its peak 3.3 dB; −12 gives −8.5 and 1.0; −10 leaves ~0.2–0.5 dB. The floor is TILT-SCALED like the softener's (`lispGuardTiltDb` / `lispGuardTiltRelaxDb` = [3, 10] / 20, pinned to the softener's by a test). ⚠ **ONLY ON UNVOICED FRAMES** (cap + voicing weight × 96 dB): on a vowel the rule forbids any cut — its top end sits far below its low/mid — which killed ring removal on vowels; voiced frames already hold the ring-only threshold and cannot lisp. ⚠ Like the softener's, it flattens the top of the Reso knob: Reso 100 alone takes DG's "s" −3.6 rather than −5.7. Apply chains it through `applyWorkletRegion`'s `postStages` (added for it) with its 512 samples in the latency trim; HF COMP's measurement renders the same order. Delta with it on is built in the wrapper (delayed input − output, from the softener's pre-air output) so it covers both stages. With it on, preview and apply are close rather than sample-identical — ResoTame's STFT frame phase, as in ResoTame itself. v2's masking model was considered for the dulling and not built: it changes WHICH frequencies are cut, not how long, and its 21 ms frames and 50 ms per-band release are slower than v1

---

## HF Limiter — EL7 Fatso Warmth analysis (September 2026)

Two bounces supplied by the owner: `2_FATSO_EL7x_-_Input_2.wav` (raw) and
`11_FATSO_EL7x_-_Input_2_Warmth_7.wav` (Warmth 7, the maximum). Both 96 kHz,
32-bit float stereo, 8.35 s, sample-aligned, identical peak (−5.94 dBFS). The
material is music (energy peaks at 50–100 Hz), not voice.

**Capture defect.** At ~6.7 s the processed file jumps 13 samples EARLY
(integer-lag cross-correlation: 0 before, −13 after) — the bounce dropped
samples. Everything below uses 0–6.6 s. Before this was found the residual of
every model sat at −12 dB and the analysis was chasing the glitch.

**What Warmth does — a dynamic one-pole shelf.**
- Static: +0.7 dB flat.
- Dynamic: grouping frames by depth and fitting `|g + (1−g)·H(f)|` with one H
  for all groups: H = one-pole LP at 2251 Hz fits to **0.34 dB rms**; a
  2nd-order LP 0.56; a raised-cosine split 0.49 (and it wanted 4 octaves, the
  grid's edge). Depths up to −10.8 dB.
- Confirmed independently by timing: the effective delay between the files is
  ~0.3 samples at rest and up to 4.7 samples while cutting, which is the
  blend's low-frequency group delay `(1−g)/(2π·fc)` at g ≈ −9 dB.
- A time-varying version of that model (2 ms gain track) takes the residual
  from −15.9 dB (static gain only) to **−28.0 dB**.

**Ballistics.** Attack under 2 ms. Release reads as two stages in dB (−14 → −6
in ~25 ms, then to −1 over 100–150 ms) — ⚠ BUT IT IS ONE STAGE. Fitted against
the 2 ms gain trajectory through our kernel, a single 36 ms release scores 1.16
dB rms and the best two-stage point 1.17; free descent drives the charge time
to 315 ms, where the slow stage never engages. A one-pole release in LINEAR gain
is itself fast-then-slow in dB. The Tail control was built anyway (requested)
and ships off.

**Level law.** Behaves as a limiter: treble in at −27/−30/−33/−36 dBFS comes
out at ~−41/−37/−36.5/−37 (2 ms RMS of the one-pole band). Stereo mostly
unlinked (L/R gain correlation 0.79; with L 6 dB hotter, L −6.7 vs R −2.9 dB —
only 8 frames); linking costs 0.05 dB of fit.

**Harmonics: none measurable at this setting.** Residual at the bass notes'
harmonics sits 28–31 dB under the source's own harmonic at every order H1–H7,
following the source's spectrum (linear mismatch — LF phase ~1°), no order
standing out. 26–44 kHz output is at or BELOW input at every cut depth, so the
treble is not saturated into harmonics. During cuts a frame-wise 1/6-octave
linear model leaves −18 dB at 4–16 kHz (quiet frames −34 to −40): the gain
moving inside 10 ms, i.e. modulation, not a harmonic series. ⚠ A "0.28-sample
latency offset" explanation of the HF residual was tried and WITHDRAWN: adding
the delay made the fit worse (−28.0 → −27.6 dB).

**Match on our kernel** (metric: per-10.7 ms frame, per-band out/in energy in
0.5–1/1–2/2–4/4–8/8–16 kHz vs the Fatso's, dB rms; gain-only baseline 1.97):
TIGHT best 0.83 (2.05 kHz, Range 6, Release 45) — it cannot reach below the
corner or cut deep without over-cutting 3–5 kHz; WARM 0.69–0.75 (2.3–2.5 kHz,
Range 16, Release 24–36, threshold −24 dBFS = knob −1 against this file's
−22.9 dBFS gated RMS). Scripts were scratch and are not in the repo.

---

## HF Limiter — Transient: acceleration limiter retired, onset softener built (September 2026)

**Owner report:** "When engaged it only adds loud, scratchy distortion, and is
unusable for narration."

**The retired design.** A Limen-style acceleration limiter: 4x oversample, take
the velocity `v = x[n] − x[n−1]`, slew-limit it (`w` moves at most `A` per
sample, `A` = a sine at Freq and the threshold), integrate the error with a
leak, `e = (1 − k)·e + (w − v)`, output `x + e`, resampling only `e`.

**Measured on synthetic narration** (glottal pulses through formants, "s" noise
bursts, −20 dBFS gated RMS, shelf off): the change on an "s" was LOUDER than
the "s" at every setting (+2.7 dB at Transient 1), the file peak ROSE (−2.6 →
−0.2 dBFS), and at Transient 100 every vowel was distorted (−17.5 dB, ~13 %).
Correction spectrum over the "s": +44 dB more energy than the "s" at
200–1000 Hz, +20 dB at 1–2.5 kHz.

**Root cause — a false claim in the design note.** It said the leak made the
correction high-passed. A leaky integrator is `1/(s + k)`, a LOWPASS: the
clamping error is integrated and piles up at and below the leak corner
(~1.25 kHz), in the voice band. Second, noise-like top end — sibilance and
breath, most of narration's HF — changes direction nearly every sample, so any
threshold that touches it clamps nearly every sample and rewrites the waveform.
Third, the stage's purpose (a backstop for transients too fast for a gain) was
void: the shelf's 1 ms lookahead already catches every edge with no overshoot.
The tests missed it because they used steady sines and a noise test that only
checked the output stayed bounded, never that it stayed smaller than the input.
Checked afterwards against the old kernel: with the shelf off it raised the
peak 4.5–6.9 dB and the band under ~350 Hz 7–9 dB at Transient 1/50/100 — the
new "never adds energy or raises the peak" test covers exactly that case.

**The replacement — an onset softener on the shelf's own gain.** No filter of
its own, no oversampling (a gain makes no harmonics to alias), no extra latency.
- `f` = peak follower of the band (attack 0.1 ms, release 20 ms); `s` = slow
  follower OF `f` (attack 10 ms, release 20 ms); rise = 20·log10(f/s).
- ⚠ First cut had `s` follow the raw band: a vowel's top end pulses at the pitch
  rate, `s` charged only during each pulse, and steady vowels read a CONSTANT
  22 dB of rise. Following the peak-held `f`, steady vowels and steady "s" read
  ~0 (99th percentile ≤ 1.8 dB).
- cut = 0.5·(rise − 3 dB), capped by the knob (0–12 dB), gated 24 dB below the
  threshold with a 6 dB fade, through its own lookahead min + triangle so it
  leads the onset by up to 1 ms and lets go within ms.
- Stacks multiplicatively with the shelf; Range caps only the shelf. Owner
  decision: a few-ms dip cannot make an S lisp, so Range should not cap it.
- A rise out of room tone is steep in dB for ANY sound (a natural "s" read
  21 dB of max rise), so max rise cannot tell a click from an "s". What does is
  energy removed over the sound — measured at Transient 12, shelf off: loud
  click −11.6 dB, t-burst −3.6 (edge, not body), vowel −0.12, natural "s"
  −0.09, abrupt "s" −0.18 (its first ms dips ~11 dB — the known false trigger).
  With the shelf engaged a loud click goes −10.7 → −18.3 dB (peak −21 dB for
  ~1 ms) and a natural "s" −6.51 → −6.72.
- Latency 3 ms (was 3 ms + 50 samples). Worklet chunk 11.3 → 9.0 kB.

---

## EL7 Fatso — harmonic generation across Input and Warmth (October 2026)

Owner supplied the true source (`1_SOUTHERN_SUNRISE.wav`) and a third render
(`18_FATSO_EL7x_-_Input_6.wav`). ⚠ **CORRECTION TO THE WARMTH ENTRY ABOVE:**
the file it called "raw" (`2_FATSO_EL7x_-_Input_2.wav`) is the Fatso at Input 2
with Warmth off, not the source. Its Warmth findings stand — they isolate what
Warmth adds on top of Input 2 — but "no harmonics" there meant "Warmth adds
none", not "the Fatso adds none".

**Capture timing.** No render is sample-locked to the source: all drift at
11.5 ppm (Input 2: 1.4 → 10.5 samples over 8.2 s), i.e. a real-time capture
against a different clock; Input 6 also drops ~12.7 samples at 1.6 s (Warmth 7's
13 at 6.7 s is the same defect). Every comparison below removes a per-frame
(85 ms) fractional delay first; Input 6 is analysed from 1.75 s.

**Method.** Per frame, delay removed, then per bin a least-squares Hammerstein
fit `Y = H1·X + H2·FFT(x²) + H3·FFT(x³)` pooled over ~300–390 frames (2 ch).
The energy x² / x³ explain beyond the linear fit is even / odd distortion, in dB
re output. Control: the same fit with x², x³ from mismatched frames (chance
level). Compression test: `x·env²` (5 ms smoothed x²) — gain riding — against
the instantaneous x³, which only waveshaping (harmonics) produces.

| vs source | even (x²) | odd (x³) | chance | odd beyond `x·env²` |
|---|---|---|---|---|
| Input 2, 150 Hz–6 kHz | −55 to −63 (≈ chance; −57 vs −66 below 400 Hz) | −45 to −51 | −60 to −66 | −46 to −53 |
| Input 6, 150 Hz–15 kHz | −39 to −49 | **−25 to −30** | −47 to −52 | **−25 to −32** |

- **Input 2:** a faint, real odd-order trace (~0.3–0.5 %), ~10 dB over chance.
- **Input 6:** odd-order saturation explains almost the whole non-linear
  residual (≈3–5 %), even-order 14–18 dB below it. It is WAVESHAPING, not a
  compressor: the instantaneous cubic out-explains gain riding in every band.
  Odd share rises 4.4–7.6 dB for a 2.9 dB louder half (≈1.5–2.6 dB/dB; a cubic
  predicts 2). Peak −5.70 → −8.25 dBFS at unchanged RMS. Below 150 Hz there is
  also a level-dependent gain component.
- **Warmth 7 over Input 2:** almost everything it adds is explained by `x·env²`
  — the dynamic shelf. The cubic beyond that sits 1–5 dB over chance, within
  what the shelf's fast gain movement can produce: no convincing harmonics.
- ⚠ The steady-bass-note harmonic series does NOT move (≤ 0.7 dB at H2–H7)
  even at Input 6 — the source's own harmonics (−6 to −25 dBc) swamp ~−28 dB of
  added distortion. That instrument is insensitive on this material; the fit is
  the sensitive one.

**For a Fatso-style stage ahead of the HF Limiter:** the harmonics come from
INPUT drive and are odd-dominant (third-order growth, even ~15 dB down) — a
symmetric soft clipper, not the even-leaning quartic OptoSmooth uses. Warmth is
the dynamic shelf alone. One music clip; the Fatso's compressor state at Input 6
is unknown.

---

## HF Limiter — Drive: a Fatso-style odd-order saturator ahead of the shelf (October 2026)

Built from the harmonic analysis above (Input 6: odd −25 to −30 dB re output,
even 14–18 dB under, third-order growth). `dsp/oddSat.js`, first in the
kernel's chain.

- **Curve:** `f(u) = tanh(k±·u)/k±`, `k± = 1 ± SAT_ASYMMETRY` by the sign of u.
  Symmetric tanh gives the odd series and a cubic onset; the asymmetry gives
  the even series. ⚠ An added `x²` term was the obvious way to get even
  harmonics and was not used: it pushes one half past the input at every
  level. Each half here is `tanh(k·u)/k`, which never exceeds |u|, so the stage
  cannot make a sample louder. Its DC goes through a 5 Hz blocker on the
  correction.
- **Asymmetry 0.045**, calibrated on a sine: even 15.0 / 15.5 / 16.6 dB under
  odd where H3 is −43 / −31 / −24 dBc, and both grow at the same third-order
  rate (0.1 → −8 to −12 dB; 0.035 → −17 to −21).
- **Level:** pre-gain `SAT_REF_DB + Drive − voiceLevelDb` (−30 dB reference),
  output ÷ pre-gain: unity small-signal gain, file-relative like Threshold.
- **Oversampling:** 4x (`COMPRESSOR_OVERSAMPLE`), correction only; dry path a
  50-sample delay. Drive 0 = that delay alone (bit-exact, constant latency).
- **Calibration against the Fatso Input 6 render** (true source, shelf out,
  per-bin linear fit over frames, residual dB re output, 150–400 / 400–1k /
  1–2.5k / 2.5–6k / 6–15k Hz):
  Fatso −28.5 / −29.9 / −27.6 / −24.3 / −23.7, peak −2.55 dB, RMS 0.0;
  Drive 12 −34.1 / −35.3 / −32.9 / −30.0 / −29.8, peak −1.89;
  **Drive 15 −28.6 / −29.8 / −27.5 / −24.6 / −24.5, peak −3.30, RMS −0.32**;
  Drive 18 −23.4 / −24.7 / −22.3 / −19.5 / −19.5, peak −5.33.
  ~2 dB of residual per dB of Drive — the third-order law. The RMS difference
  (Fatso 0.0) is probably its output makeup.
- ⚠ A test first read the third harmonic flat at −63 dBc for Drive 3–9: the
  measurement's unwindowed, non-integer-cycle span leaked the fundamental there.
  Hann-weighted, H3 grows 1.8–2.2 dB per dB as the curve says.

## HF Limiter — Warmth and Odd/Even replace Drive (October 2026)

The Fatso-style Drive (`dsp/oddSat.js`) is removed. In its place, the low-end warmth combination voiced on the Saturation Bench runs as two fixed layers on the bench's own kernel, moved to `dsp/saturationLayers.js` so a second worklet can run it without registering the bench processor twice in one AudioWorkletGlobalScope (which throws). Voicing: quartic drive 60, 1–400 Hz, bell 350 Hz Q 0.5 +24; then tanh drive 50, 1–300 Hz, bell 250 Hz Q 0.7 +24; both FULL. Warmth sets the layers' Amount at 3 dB a step with +6 at 10; Odd/Even is an equal-power crossfade, the quartic offset +17.4 dB so 50 is equal added rms (Southern Sunrise: quartic −42.58, tanh −25.19 dBFS added rms at Amount 0).

Measured on Southern Sunrise, shelf out, output vs input per band (20–60 / 60–120 / 120–250 / 250–400 Hz; nothing above moves):

| Setting | 20–60 | 60–120 | 120–250 | 250–400 | peak dBFS |
|---|---|---|---|---|---|
| Warmth 3, O/E 50 | −0.6 | −0.3 | +0.7 | −0.2 | −5.6 |
| Warmth 5, O/E 50 | −0.9 | −0.4 | +1.5 | −0.4 | −5.8 |
| Warmth 8, O/E 9 (the bench voicing) | −2.8 | +1.7 | +4.9 | −1.5 | −4.1 |
| Warmth 8, O/E 50 | −1.2 | +0.3 | +4.0 | −0.9 | −3.3 |
| Warmth 10, O/E 0 | +2.9 | +6.0 | +8.2 | −2.3 | −1.6 |
| Warmth 10, O/E 50 | +4.2 | +3.5 | +7.5 | −1.3 | −1.0 |
| Warmth 10, O/E 100 | +10.3 | +0.5 | +2.0 | +1.2 | +2.4 |

⚠ It is not harmonics alone: at these drives the layers saturate even quiet low-band content, and what a layer "adds" includes the band's own reshaped level (a quiet 150 Hz tone moved +5.2 dB at Warmth 10). The first test written for this claimed quiet material passes at its own level and failed; it now asserts only that material above the bands is untouched. ⚠ The +6 dB top overshoots and clips at full Even.

## HF Limiter — Odd and Even replace Warmth + Odd/Even (October 2026)

Warmth (level) + Odd/Even (equal-power crossfade, 50 = equal loudness) assumed the useful balance spanned the whole knob. On narration it did not: the preferred setting was O/E 9, close to full Odd, because the quartic is the layer that boosts sub (Even 10 alone: +9.7 dB at 20–60 Hz). The pair is replaced by two independent 0–10 knobs, **Odd** (tanh) and **Even** (quartic), each setting its own layer's Amount by the old law (3 dB a step, +6 at 10, quartic offset +17.4 dB so equal numbers add equal rms on Southern Sunrise). There is no loudness guarantee between them any more; the readout is how the sum is judged.

Equivalences, measured on Southern Sunrise (SUB / LOW / BODY / LO-MID dB, peak change, peak dBFS):

| Setting | Bands | Peak Δ | Peak |
|---|---|---|---|
| Odd 2 / Even 2 (old W3, O/E 50) | −0.6 −0.3 +0.7 −0.2 | −0.4 | −6.1 |
| Odd 8 / Even 2.3 (old W8, O/E 9) | −2.6 +1.8 +4.9 −1.5 | +1.6 | −4.1 |
| Odd 8 / Even 0 | −2.7 +2.0 +4.8 −1.5 | +1.8 | −3.9 |
| Odd 8 / Even 6 | −1.9 +1.6 +5.0 −1.5 | +2.1 | −3.6 |
| Odd 10 / Even 0 | +3.0 +6.1 +8.1 −2.5 | +4.1 | −1.6 |
| Odd 0 / Even 10 (old W10, O/E 100) | +9.7 +0.6 +2.1 +1.1 | +8.1 | +2.4 |
| Odd 10 / Even 10 | +11.2 +6.9 +10.3 −1.3 | +9.6 | +3.9 |

Saved settings carrying `warmth`/`oddEven` are not migrated (the keys are ignored and the layers start off): the HF Limiter has no factory or user presets yet.

## HF Limiter — AUTO makeup for the Warmth stage (October 2026)

A MAKEUP OFF/AUTO switch beside Odd/Even. AUTO applies `−loudnessDeltaDb`, the Warmth stage's change in K-weighted integrated loudness over the selection's analysis window (measured in the readout's bands pass, which already renders the stage), as a gain between the stage and the shelf — before the shelf so the file-relative Threshold sees a level-matched signal. The kernel glides it (one-pole, 20 ms) and jumps on an immediate set, so an offline render from rest starts at the makeup. Apply re-measures if the stored makeup belongs to another Odd/Even, region or revision. The readout's bands and peak include the makeup.

Southern Sunrise (bands / peak change, then with AUTO):

| Setting | Loudness | OFF bands, peak Δ | AUTO bands, peak Δ |
|---|---|---|---|
| Odd 8 / Even 2.3 | +1.5 LU | −2.6 +1.8 +4.9 −1.5, +1.6 | −4.1 +0.4 +3.4 −3.0, +0.1 |
| Odd 10 / Even 0 | +4.0 LU | +3.0 +6.1 +8.1 −2.5, +4.1 | −1.0 +2.1 +4.1 −6.5, +0.1 |
| Odd 0 / Even 10 | +0.9 LU | +9.7 +0.6 +2.1 +1.1, +8.1 | +8.8 −0.3 +1.2 +0.1, +7.1 |
| Odd 10 / Even 10 | +5.4 LU | +11.2 +6.9 +10.3 −1.3, +9.6 | +5.8 +1.5 +4.9 −6.7, +4.2 |

⚠ It matches loudness, not peak: K-weighting barely counts the sub Even adds, so AUTO leaves an Even-heavy setting's peak well up. Matching sample peak or unweighted rms instead would let the sub boost pull the whole voice down, which is the opposite of a level-matched A/B.

## HF Limiter — PEAK makeup mode (October 2026)

Pure Even read about −1 dB of peak change at modest settings with no makeup under AUTO. Measured on Southern Sunrise, it is not compression: the file's peak is negative-going (−5.70 dBFS against +8.48 dB lower on the positive side), and the quartic lifts both half-waves, so the negative peak falls as the positive one rises — Even 1/3/5: −0.47/−0.97/−1.62 dB on the negative side, +0.51/+0.99/+1.88 on the positive, loudness −0.02/−0.04/−0.05 LU, bands flat. Past ~Even 5 the positive side becomes the peak and the change turns upward. Loudness-matched makeup therefore correctly applies ~0.

The switch is now OFF / LOUD / PEAK (`warmthMakeup`, a three-detent rotary; LOUD is the former AUTO). PEAK applies `inputPeakDb − peakDb` from the readout's whole-selection peak pass, so the output peak lands on the source's:

| Setting | PEAK makeup | Loudness vs source | LOUD would apply |
|---|---|---|---|
| Even 1 | +0.47 dB | +0.45 LU | +0.02 |
| Even 3 | +0.97 dB | +0.93 LU | +0.04 |
| Even 5 | +0.90 dB | +0.85 LU | +0.05 |
| Odd 8 / Even 2.3 | −1.58 dB | −0.13 LU | −1.46 |
| Odd 10 | −4.12 dB | −0.10 LU | −4.02 |

Every case lands the peak at 0.00 dB change. On Odd-led settings the two modes nearly agree; on Even-led ones PEAK turns the headroom into level. Apply waits for the peak pass in PEAK mode (`peakMeasuredFor`) and for the bands pass in LOUD mode (`loudMeasuredFor`).

## HF Limiter — Warmth peak guard (October 2026)

The Warmth layers sit on the low band, so what they add peaks with the bass peaks and the sum overshoots the source ("doubling up"). Asked whether an internal compressor was the principled fix: no — the overshoot is the added signal lining up in time with the source's peaks, not an excess of energy, so a compressor would thin the warmth over whole syllables and still guarantee nothing about the peak, and compressing the shaper's input only moves the drive, which at these drives barely moves what is added.

Built instead: a lookahead limiter on the ADDED signal only (`dsp/warmthGuard.js`, GUARD switch). `a = y − x`; per sample the largest `gReq ∈ [0,1]` with `|x + g·a| ≤ C`, `C = max(selection peak, |x|)` (the `|x|` term keeps preview of louder material outside the selection, and apply's pre-roll, from zeroing the warmth). The gain is `lookaheadLimiter.js`'s centred running min + triangular smoother (L = 1.5 ms) followed by a 60 ms one-pole that only lags upward, so `g ≤ gReq` everywhere; since `|x + g·a|` is convex in g, every such g is safe. Linked across channels. Placed after the Warmth stage and before makeup, 2L of constant latency (a pure delay when off; tested bit-exact with no ceiling and with a ceiling nothing reaches). The readout renders it (same class on the aligned pair), so LOUD/PEAK makeup and the peak figure include it.

Offline prototype first, then the kernel, on Southern Sunrise (ceiling = source peak, shelf out):

| Setting | Off: peak / loud | Guard: peak / loud | Guard bands (SUB LOW BODY LO-MID) |
|---|---|---|---|
| Odd 8 / Even 2.3 | +1.58 / +1.46 | 0.00 / +1.44 | −2.67 +1.79 +4.81 −1.53 |
| Odd 10 | +4.12 / +4.02 | 0.00 / +3.73 | +2.61 +5.81 +7.61 −2.34 |
| Even 6 | +0.04 / −0.04 | 0.00 / −0.04 | unchanged |
| Odd 10 / Even 10 | +9.56 / +5.40 | 0.00 / +4.02 | +7.98 +5.24 +8.66 −1.38 |

The prototype ducked the added signal 3.4 % of the time at the bench voicing (−0.13 dB of its energy), 24 % at Odd 10 and 60 % at 10/10. PEAK makeup reaches the same peak at the bench voicing only by spending the whole +1.5 LU. Ballistics are reasoned, not auditioned. The Transient test's "cut lands within 2 ms of the click" now measures from where the shelf hears the click (behind Warmth and the guard).

## HF Limiter — PEAK makeup removed (October 2026)

With GUARD holding the peak at the source's by turning down only the added warmth, PEAK makeup had no job left: it held the same peak by cutting the whole selection (spending the warmth's entire loudness gain at the bench voicing), and on pure Even it turned the headroom the quartic frees into level. Removed; MAKEUP is back to a two-way OFF / LOUD rocker. LOUD stays because it answers a different question — level-matching the A/B — that GUARD does not: with GUARD on, Odd 8 / Even 2.3 is still +1.44 LU louder than the source, so an un-matched comparison favours the processed side on loudness alone. A saved `'peak'` reads as OFF (tested).

## HF Limiter — Warmth + Odd/Even restored (October 2026)

The independent Odd and Even knobs were reverted at the owner's request: Warmth (0–10, level) and Odd/Even (0–100, equal-power, 50 = equal added rms) are back, exactly the law they had (`warmthLayers(warmth, oddEven, refs)`). Everything built on top of the independent knobs carries over unchanged — the readout, LOUD makeup and the peak guard all read the two layers' kernel params, not the knobs. The guard re-measured on Southern Sunrise with reachable settings (peak change off → on, loudness with guard):

| Setting | Off peak | Guard peak | Guard loudness | Guard bands (SUB LOW BODY LO-MID) |
|---|---|---|---|---|
| Warmth 8 / O/E 9 | +1.56 | 0.00 | +1.42 LU | −2.70 +1.74 +4.77 −1.51 |
| Warmth 10 / O/E 0 | +4.12 | 0.00 | +3.73 | +2.61 +5.81 +7.61 −2.34 |
| Warmth 10 / O/E 50 | +4.28 | 0.00 | +2.58 | +3.20 +3.13 +6.91 −1.41 |
| Warmth 10 / O/E 100 | +8.06 | 0.00 | +0.58 | +7.40 +0.20 +1.73 +0.86 |

Where the Odd/Even scale should run is still the owner's open question.

## HF Limiter — Odd/Even narrowed to its useful range (October 2026)

By ear the useful part of the Odd/Even knob was 0–20/25; past it the quartic mostly adds sub. The knob's 0–100 travel now spans that first quarter of the equal-power crossfade (`ODD_EVEN_SPAN` = 0.25, so new = old × 4): 0 is still pure tanh, 100 is where the old scale read 25 (tanh −0.7 dB, quartic −8.3 dB of crossfade gain before its +17.4 match), and full Even is no longer reachable. The bench voicing moves from 9 to 36; the default stays 50 (old 12.5). The readout shows the band levels barely move across the new travel on Southern Sunrise (Warmth 8):

| O/E | SUB | LOW | BODY | LO-MID | Peak Δ | Loudness |
|---|---|---|---|---|---|---|
| 0 | −2.7 | +2.0 | +4.8 | −1.5 | +1.8 | +1.5 |
| 36 | −2.7 | +1.8 | +4.8 | −1.5 | +1.6 | +1.4 |
| 100 | −2.4 | +1.3 | +4.6 | −1.4 | +1.5 | +1.3 |

So what the knob moves within this range is harmonic character (second against third), not band level.

## HF Limiter — guard pinned on, makeup removed (October 2026)

The owner's requirement, stated plainly: Warmth must never raise the selection's peak level (no clipping, no lost headroom); added RMS/density is acceptable. The guard alone guarantees exactly that, so it is now pinned on whenever Warmth is up (`warmthGuard.on = warmthActive(p)`, no user param) and the MAKEUP switch is gone, kernel gain and all (`warmthMakeup`, `warmthMakeupDb`, the readout's integrated-loudness measurement and apply's re-measure-before-render). Removing LOUD also closes the hole found just before: LOUD sat after the guard, so on a setting where Warmth measured slightly quieter (−0.05 LU toward Even on Southern Sunrise) it would have turned the level up and put the peak ~0.05 dB over the guard's ceiling.

What remains true and is not guaranteed: the Output trim comes after the guard and can raise the peak by exactly its own setting (the readout includes it); and the ceiling is the SELECTION's peak, so material louder than it (preview outside the selection, apply's pre-roll) is only held at its own level, never pushed higher.

## HF Limiter — Warmth knob made linear in amplitude (October 2026)

By ear the Warmth knob came in slowly and then very fast near the top. Measured: the knob was 3 dB a step on the layers' Amount, i.e. even dB steps on the ADDED signal, and at the bottom that signal sits 20+ dB under the voice so it barely moves the sum. Southern Sunrise, Odd/Even 36, body 120–250 Hz by Warmth 1…10: +0.51 +0.71 +1.00 +1.39 +1.93 +2.65 +3.60 +4.82 +6.32 +8.13 dB — each step ~1.35× the last; loudness +0.03 → +3.89 LU the same way.

Now `Amount = WARMTH_TOP_DB + 20·log10(Warmth/10)` (`warmthLevelDb`): the added amplitude is proportional to the knob, with the same +6 dB top. Body by Warmth 1…10: +1.12 +2.15 +3.11 +3.99 +4.81 +5.57 +6.27 +6.93 +7.55 +8.13 (steps 1.1 → 0.6, gently easing); loudness +0.10 → +3.89 LU in ~0.5 LU steps. The bench voicing (Amount 0) moves from Warmth 8 to 5; the owner asked not to keep the old Warmth 8.

Merged with the owner's re-voicing (`50c5136`): layers quartic (drive 50, 1–250 Hz, bell 280 Q 0.5 +14) + CUBIC (drive 50, 1–220 Hz, bell 240 Q 0.5 +10), defaults WARM / 12 kHz / Warmth 5. Notes: (1) that default was chosen under the old 3 dB-a-step law, where Warmth 5 was Amount −9 dB; under the linear law Warmth 5 is Amount 0 (the old law's 8), and the old 5 is now ~1.8. (2) On Southern Sunrise at Amount 0 the new quartic adds −46.57 dBFS rms and the cubic −25.74: a 20.8 dB gap against `WARMTH_EVEN_MATCH_DB` 17.4, which was measured on the first pair. (3) The shelf tests read their base from the defaults and broke when Warmth defaulted on; they now pin TIGHT / 5 kHz / Warmth 0.

## PHAT*SS — the Warmth circuit moves out of the HF Limiter (October 2026)

The owner asked for the Warmth circuit to leave the HF Limiter and become a tape
simulation plugin, **PHAT*SS** (Psycho Harmonic Analog Tape * Saturation
Simulator): the current Warmth controls, plus a version of the HF Limiter's shelf
with Release, Tail and Transient pinned and one or two macro knobs over Freq,
Threshold and Range. In/out meters only — no GR meter, no EQ display.

**What moved.** `WARMTH_*`, `ODD_EVEN_SPAN`, `warmthLayers`, `warmthActive` and the
guard wiring went from `hfLimiterParams.js` / `hfLimiterProcessor.js` to
`phatassParams.js` / `phatassProcessor.js` unchanged — the user's re-voiced layers,
the linear Warmth law, the pinned guard, the readout. `hfLimiterWarmthReadout.js`
became `phatassWarmthReadout.js` (worker op `phatassWarmthReadout`). The warmth and
guard tests moved to `test/dsp/phatass.test.js` verbatim apart from the plugin they
run through. The HF Limiter is the shelf alone again: latency back to 3 ms, no
`immediate` flag on `setParams`, no guard meter.

**The macro.** Two knobs, because Freq is a different question from how hard:
- **Tame** 0–10: Threshold `2 − 2·Tame` dB re the voice level and Range `2.4·Tame`
  dB, together — more Tame acts earlier AND may go deeper. 0 takes the shelf out.
- **Tone** 0–10: corner `2000·6^(Tone/10)` Hz, 2–12 kHz on a log scale.

Tame 5 / Tone 10 is exactly the HF Limiter's default shelf (−8 dB, Range 12,
12 kHz); with Warmth 0 a PHAT*SS render matches the HF Limiter at those settings
to < 1e-6 (tested). Pinned: WARM shape, 35 ms release, Tail off, Transient off —
the setting that matched the Fatso Warmth 7 bounce. ⚠ The Tame slopes (2 dB and
2.4 dB a step) are reasoned to land the default on the HF Limiter's, not auditioned.

**Soften — not included.** Asked whether Tube Saturation's Soften belongs here.
Its slew limiter (`dsp/tapeCharacter.js`) is documented to need a clean,
broadband, oversampled signal just ahead of ONE broadband nonlinearity, with its
allowance referenced to that nonlinearity's knee — after a nonlinearity or on a
band-split signal it reverses sign and becomes a distortion generator. PHAT*SS's
nonlinearities are two parallel layers on a band below ~250 Hz; there is no
broadband curve for Soften to protect. What Soften audibly does is a broad HF
shelf, and the tape shelf already does that job linearly, program-dependently and
with a no-overshoot proof. And the HF Limiter's own history (the Limen-style
acceleration limiter) is the measured case against waveform-domain limiting on
narration. If a fixed tape HF loss is ever wanted, Tube Saturation's HF Loss shelf
is the closer idea — but the dynamic shelf already covers it.

## Saturation Bench — a hysteresis (tape magnetisation) curve (October 2026)

Asked for while scoping PHAT*SS: what the owner wanted from Tube Saturation's
Soften was a HYSTERESIS effect — transient softening and mild compression — not
the HF rolloff Soften actually is (a slew limiter with one sample of memory). So
a real loop was built: a Jiles-Atherton model (`dsp/hysteresis.js`, from the
published equations — Jiles & Atherton 1986, Chowdhury DAFx 2019 — not from any
plugin's code), offered on the Saturation Bench as the curve `hysteresis`, the
kernel's first STATEFUL curve (one state per channel, stepped once per
oversampled sample; the kernel otherwise unchanged).

**Voicing, and why not the textbook one.** Normalised units (h = H/a, m = M/Ms),
three shape constants c, K, A.
- Chowdhury's tape values (c 0.17) EXPAND: the fundamental's gain rises +9.9 dB
  before saturating — unbiased tape's S-curve. Rejected.
- Sine sweep for the widest loop that never expands: c 0.6, K 5 (+0.03 dB max,
  7° of lag at 4× calibration).
- **Then speech biases itself.** Small fast reversals pull J-A toward the
  anhysteretic curve (what AC bias does), steeper than the settled loop, so a
  voice's own harmonics raise its bass: Southern Sunrise full band +6 at c 0.6,
  20–250 Hz +1.50 dB, whole file +0.99 dB rms. A 120 Hz tone with a 3 kHz
  ripple at a fifth of its level gains +0.54 dB. Shipped **c 0.8** (1.2° lag,
  self-bias +0.34 / +0.12 dB at +6 / +12); a test bounds the ripple lift.
- Output is normalised to the steady-state small-signal gain at the
  fundamental, not f'(0) (demagnetised, the origin slope is only the reversible
  part). Drive calibration (1 % THD at the band's reference peak) is measured in
  steady state on its own sine.

**The three bands** (`node scripts/hysteresis-bands.mjs <wav> [outDir] [drives] [c=…]`),
Southern Sunrise, one layer, FULL, no emphasis, drive +12, c 0.8. Onset crest is the
first 20 ms's peak against the 40–150 ms level, change vs dry, 16 onsets;
compression is the quiet-quartile change minus the loud-quartile change (voiced
50 ms frames); bands 20–250 / 250–1k / 1–4k / 4–10k / 10k+.

| | peak | onset crest | compression | bands |
|---|---|---|---|---|
| low 1–250 Hz | +0.23 | −0.10 | −0.17 (expands) | +0.06 / 0 / 0 / 0 / 0 |
| 20 Hz–4 kHz | +0.15 | −0.21 | +0.15 | +0.44 / −0.69 / +0.37 / −0.02 / 0 |
| full band | −4.88 | −2.56 | +0.63 | +0.12 / −0.85 / −0.95 / −1.06 / −0.94 |
| tanh, full band | −6.87 | −2.59 | +0.89 | −0.92 / −0.98 / −1.01 / −1.10 / −0.97 |
| hysteresis c 0.6, full | −2.93 | −2.78 | +0.29 | +1.83 / −0.52 / −0.79 / −0.94 / −0.83 |

- **Low band does nothing for transients**, as predicted: speech's onsets are not
  there, and it slightly expands and raises the peak.
- **20 Hz–4 kHz barely softens onsets** and tilts the mids (250–1k down, 1–4k up:
  odd harmonics of the low/mid band land in 1–4 kHz and the 4 kHz edge keeps them).
- **Full band is the only one that softens transients and compresses** — and it
  does so like a tanh at the same calibration (onset crest −2.56 vs −2.59). The
  softening is the SATURATION, not the memory. tanh runs ~30× realtime here,
  hysteresis ~11×.
- **What the loop does add: low-level residual that does not go away.** Residual
  after the best gain, re the signal, full band +12: tanh −21.7 / −57.2 / −86.7 dB
  at 0 / −20 / −40 dB of level; hysteresis c 0.8 −17.8 / −30.7 / −49.2. Soft
  syllables carry ~3 % of residual against a tanh's 0.1 % — the grain of
  unbiased tape. On white/pink noise it is level-independent (~−21 dB).

Renders for audition (8 s, 32-bit float, latency trimmed): dry, the three bands,
tanh full band, and c 0.6 full band. Nothing is wired into PHAT*SS yet.

## PHAT*SS — Soften, a whole-signal onset softener (October 2026)

After the hysteresis renders the owner decided against adding more distortion
to PHAT*SS for transient softening, and asked for the HF Limiter's Transient
mechanism on the whole signal instead, as a knob. Built as `dsp/onsetSoftener.js`,
placed after the Warmth guard and before the tape shelf: a linked broadband
gain, so it adds nothing and can only lower a peak.

**Detector, re-derived for the whole signal.**
- Band 80 Hz–4 kHz, so rumble and sibilance do not trigger it.
- The fast follower's release is 40 ms, not 20: on the whole signal it rides the
  voice's fundamental and 20 ms ripples (rise p90 / p99 / p99.9 on narration
  1.12 / 3.62 / 8.26 dB at 20 ms; 0.67 / 3.27 / 7.32 at 40).
- The slow follower's attack is 30 ms, not 10: a syllable rises over 10–30 ms
  and a 10 ms follower keeps up with it. Full Soften on Southern Sunrise
  (16 onsets; "steady" = 269 loud 10 ms frames within 1.5 dB of their neighbours):

  | slow attack | onset crest | first 30 ms | steady | rms |
  |---|---|---|---|---|
  | 10 ms | −0.68 | −0.29 | −0.01 | −0.07 |
  | 20 ms | −1.18 | −0.68 | −0.01 | −0.13 |
  | **30 ms** | **−1.47** | **−0.97** | **−0.01** | **−0.18** |
  | 50 ms | −1.73 | −1.35 | −0.03 | −0.25 |

  An 80 ms release instead of 40 weakened every row by about a third.

**The knob law had to change.** Copied from Transient — a fixed 0.5 dB per dB
of rise above 3 dB, with the knob as a cap at 1.2 dB a step — most syllable
onsets never reached even Soften 2's cap, and Soften 2 through 10 measured
IDENTICAL (peak −2.17 dB everywhere). Now the knob is the share of each onset's
rise removed: `cut = (soften/10)·(rise − 3)`, 18 dB safety cap. Measured at 30 ms:
onset crest −0.22 / −0.42 / −0.53 / −0.62 / −0.68 at 2 / 4 / 6 / 8 / 10 under the
old 10 ms attack — monotone — and −1.47 at 10 under the shipped 30 ms.

Gated 18 dB under the voice level (fading in over 6 dB) so a cough in room tone
never pumps; 1.5 ms lookahead (3 ms of constant latency); default 0, a pure
delay, so the plugin's existing sound is unchanged until the knob is turned.
⚠ Subtle by design and not auditioned when built: at 10 an onset comes down
~1.5 dB against the rest of its syllable. If it is too little, the levers are the
slow attack (longer shaves more and longer) and letting the knob go past 1.

### Soften bench fields (October 2026)

The owner found Soften very subtle and asked for its internals on the panel to
audition. Added as a SOFTEN BENCH row of DeviceFields under the knobs, live in
the worklet (`OnsetSoftener.setParams` now takes `floorDb` and `slowAttackMs`;
`amount` may reach 3): **Floor** 0–6 dB (shipped 3), **Attack** 5–100 ms (30),
**Scale** 0–3 (1) — Scale multiplies the knob, so it is what Soften 10 means; above
1 an onset is cut by more than it rose and dips below its settled level. RESET
returns all three. Measured on Southern Sunrise at Soften 10 (onset crest / first
30 ms / steady / whole-file rms, dB):

| attack | floor | scale | onset crest | first 30 ms | steady | rms |
|---|---|---|---|---|---|---|
| 30 | 3 | 1 (shipped) | −1.47 | −0.97 | −0.01 | −0.18 |
| 30 | 1.5 | 1 | −2.14 | −1.59 | −0.07 | −0.34 |
| 30 | 1 | 1 | −2.37 | −1.85 | −0.14 | −0.44 |
| 50 | 3 | 1 | −1.73 | −1.35 | −0.03 | −0.25 |
| 30 | 3 | 2 | −2.43 | −1.78 | −0.02 | −0.26 |
| 50 | 1.5 | 2 | −4.40 | −3.83 | −0.26 | −0.72 |
| 80 | 1 | 3 | −5.96 | −6.48 | −0.98 | −1.45 |

Scale moves onsets without touching steady speech; Floor is the one that starts
to move the steady parts (−0.14 dB at 1 dB). The fields are a bench, not a
settled design — once the owner picks values they should be pinned back off the
panel or kept as named, deliberate controls.

### Soften judged against the syllable's own body (October 2026)

The owner heard that a phrase start after silence was cut harder than other
syllables, and it is intrinsic to measuring rise against the PAST: after a pause
the slow follower has decayed to room tone, so the first syllable reads as a
20–40 dB rise. Southern Sunrise at Soften 10, deepest cut per onset: the onset
after the clip's quietest gap −7.8 dB against ~−2 for the rest; at floor 1.5 /
scale 2 / attack 50 it hit the 18 dB cap against ~−5.

Rebuilt so the reading is the SMALLER of two: the rise over the past (unchanged —
it keeps syllable ENDS untouched, where the level ahead falls away and an
overshoot-only reading would cut the tail of every word) and the overshoot over
the syllable's own BODY — the mean of the fast follower 30–80 ms after the sample,
read through 80 ms of lookahead. A start after silence is then judged like any
other syllable, and a syllable that steps up with no overshoot is left alone.

Body window and floor, at Soften 10 (onset crest / first 30 ms / steady, dB):

| body | floor 3 | floor 1.5 | floor 0.5 |
|---|---|---|---|
| 10–40 ms | −0.00 / −0.04 / −0.00 | −0.07 / −0.31 / −0.03 | −0.23 / −0.68 / −0.16 |
| 20–60 ms | −0.03 / −0.20 / −0.01 | −0.41 / −0.65 / −0.03 | −0.73 / −1.11 / −0.16 |
| **30–80 ms** | −0.29 / −0.37 / −0.01 | **−0.71 / −0.87 / −0.04** | −1.09 / −1.38 / −0.17 |
| 40–100 ms | −0.40 / −0.46 / −0.01 | −0.88 / −1.01 / −0.04 | −1.31 / −1.52 / −0.17 |

10–40 ms overlaps the attack itself, so it reads almost no overshoot. Shipped
30–80 ms and floor 1.5 (down from 3: an overshoot over the body is smaller than a
rise over room tone). The after-pause onset now takes −3.9 dB, inside the
−1.1…−5.2 of the others. Scale 2 / 3: crest −1.32 / −1.73, steady −0.07 / −0.10.
Cost: 80 ms more constant latency (trimmed on apply; preview runs behind bypass).
The Attack field keeps its meaning (the past follower) but now only limits the
cut: shorter catches up sooner and cuts less.

### Soften rebuilt as the shelf's Transient on its own band (October 2026)

The owner auditioned the body-referenced broadband Soften and found it not worth
its 83 ms of latency: the HF Limiter's Transient knob did the job about as well,
with less tuning and no latency. Asked for that instead — deeper, with its own
cutoff that moves independently of (or below) the main shelf.

`dsp/onsetSoftener.js` is removed (recoverable at `4d5fac3`, measurements above).
`ShelfLimiterStage` gains three optional params:
- `transientCornerHz` — the Transient detector reads, and its cut acts on, its OWN
  one-pole split at this corner (computed on the same centred sample as the shelf's
  band, so no new latency). The cut is applied as a second dynamic shelf CASCADED
  on the shelf's output, `y + (gt − 1)·(y − LP1(y))`, so the two gains multiply and
  can never over-subtract (summing two cuts on overlapping bands can drive the top
  end negative). null keeps the shared band — the HF Limiter is bit-identical
  (its 20 tests pass unchanged).
- `transientSlope` — dB of cut per dB of rise (HF Limiter's 0.5 by default).
- `transientGateLin` — an absolute gate instead of "24 dB under the shelf
  threshold", so PHAT*SS's gate does not move with Tame.

PHAT*SS: **Soften** 0–10 sets the ceiling 2.4 dB a step (24 at 10) and the slope
0.5 → 1 across the knob; **Soft Freq** 1–12 kHz (default 3 kHz) is its corner;
gate 32 dB under the voice level (the HF Limiter's default works out to the same).
On a 2 ms click over a 150 Hz voice: deepest cut 12 dB at Soften 5, 24 at 10; at
Soften 10 / 3 kHz it removes more of the click than the HF Limiter's Transient 12 at
the same corner; 1.5 kHz takes more of a broadband burst than 8 kHz; the steady
voice and a held 6 kHz tone do not move. PHAT*SS latency is back to Warmth + guard
+ shelf. The SOFTEN BENCH fields are gone with the stage they tuned.

Soften's ceiling raised to **36 dB at 10** (`SOFTEN_DB_PER_STEP` 2.4 → 3.6), owner's
choice. The slope law (0.5 → 1 dB/dB) and the gate are unchanged, so the knob's
lower travel cuts deeper too (Soften 5 now allows 18 dB).

Soft Freq now reaches down to **500 Hz** (`SOFTEN_FREQ_MIN_HZ` 1000 → 500), owner's
request; the readout prints Hz below 1 kHz. At Soften 10 on Southern Sunrise, steady
speech moves −0.01 dB at 500 / 1000 / 3000 Hz alike (whole file −0.05 / −0.04 /
−0.02 dB): the rise detector still ignores sustained sound with the corner down in
the voice's body.

### Soften folded into Tame (October 2026)

The owner found Soften hard to use live: its effect depended on four knobs — its
own Soften and Soft Freq plus the shelf's Tame and Tone. Now Soften is an ON/OFF
toggle (a lamp pill with a caption naming the current depth, default OFF), its
corner PINNED at 500 Hz, and its depth riding TAME (`softenLaw`): 3.6 dB of ceiling
per Tame step (36 at 10) and a slope of 0.5 → 1 dB of cut per dB of rise across
Tame's travel, so the top end and the attacks turn down together and Tame 0 takes
both out (a pure delay, tested). The Soften and Soft Freq knobs are gone.

### PHAT*SS — Tame's Range widened (2.4 → 3.6 dB a step)

Owner: "increase the range of the Tame cut". `TAME_RANGE_PER_STEP_DB` 2.4 → 3.6, so
Range runs 0 → 36 dB across Tame (18 at the default 5, was 12; 36 at 10, was 24) —
the same top Soften already rides Tame to, so one knob reads "up to 36 dB" for both.
Threshold is unchanged (`2 − 2·Tame`), so the shelf starts acting at the same
place and only its floor goes deeper. Tame 5 / Tone 10 is no longer the HF
Limiter's default shelf (Range 12); it is the HF Limiter at −8 dB / Range 18 /
12 kHz, and the Warmth-0 equivalence test now compares against that. The kernel
has no Range clamp (`floorLin = dbToLin(−rangeDb)`), so 36 needs no other change;
the HF Limiter's own knob still stops at 24. Not auditioned.

---

## PHAT*SS — Tame/Tone against the EL7 Fatso's Warmth 2/5/6/7 (October 2026)

Owner supplied four more bounces over `2_FATSO_EL7x_-_Input_2.wav` (Warmth off):
Warmth 2, 5, 6 and the Warmth 7 already analysed above. Same clip (music,
96 kHz float stereo, 8.35 s, gated RMS −23.0 dBFS). Question: which Tame/Tone
reproduces each Warmth level?

**Capture.** The same ~13-sample drop as before, now in three files: Warmth 2 at
~0.9 s, Warmth 6 at ~3.4 s, Warmth 7 at ~6.7 s, plus ±1 sample of drift. Each
85 ms block is realigned by integer cross-correlation and blocks next to a jump
are dropped.

**Metric** (the HF Limiter match's, extended down): per 10.7 ms frame, per band
out/in energy (dB) in 100–500 / 0.5–1 / 1–2 / 2–4 / 4–8 / 8–16 kHz, ours minus
the Fatso's, rms over frames and bands after solving the mean as Output. PHAT*SS
at Warmth 0, Soften off (Warmth adds no harmonics — see above), voice level
measured from the file as the app does. Gain-only baselines: 0.002 / 0.210 /
0.556 / 1.357 dB.

**What the Fatso's Warmth does here — strongly non-linear in the knob.**
- **Warmth 2: nothing** — within 0.04 dB of Input 2 in every band, every frame.
- Warmth 5: a cut over 1 dB on ~1 % of frames, at most ~3.6 dB.
- Warmth 6: ~8 % of frames, worst 3–8 dB above 2 kHz.
- Warmth 7: a third of frames, worst ~10 dB at 8–16 kHz.
- Its one-pole corner, fitted per file with a free per-frame depth, is ~2 kHz at
  Warmth 7 and ~1.5 kHz at Warmth 6 (Warmth 5 too weak to say): it does NOT move
  up with the knob. What moves is the threshold.

**Best Tame/Tone (0.25 grid, then refined):**

| Fatso | Tame / Tone / Output | rms (baseline) |
|---|---|---|
| Warmth 2 | Tame 0 | 0.002 (0.002) |
| Warmth 5 | 1 / 9 / +0.1 | 0.178 (0.210) |
| Warmth 6 | 1 / 5 / +0.2 | 0.401 (0.556) |
| Warmth 7 | 2 / 2.5 / +0.4 | 0.633 (1.357) |

The valley runs along a Tame↔Tone diagonal (Warmth 7: Tame 1.75 / Tone 2 is
0.633 too). ⚠ **TONE IS STANDING IN FOR THRESHOLD.** The fit pulls the corner up
(10 / 4.9 / 3.1 kHz) though the Fatso's sits near 2 kHz, because Tame cannot put
the threshold where the Fatso's is: a higher corner feeds the detector less of
the spectrum, which acts like a higher threshold.

**With the corner pinned at 2 kHz (= Tone 0) and Threshold / Range free**, all
three fit better, with the threshold doing the work:

| Fatso | Threshold re voice | Range | rms |
|---|---|---|---|
| Warmth 5 | +10 dB | any ≥ 3 (never reached) | 0.165 |
| Warmth 6 | +4 dB | **3** (6 → 0.412, ≥ 9 → 0.438) | 0.345 |
| Warmth 7 | 0 dB | ≥ 9 (3 → 0.826) | 0.574 |

So ~6 / 4 dB of threshold per Warmth step at the top, and a Range that opens
with it. Tame cannot reach these: its threshold tops out at +2 dB (and Tame 0
has Range 0), and at a given threshold it gives more Range than the Fatso
(Tame law: Range = 1.8·(2 − thr); the Fatso, from two points: ≈ 9 − 1.5·thr).
Shifting Tame's threshold law to `12 − 2·Tame` (Range unchanged) reaches
Warmth 5 at Tame 1 (0.165) and Warmth 7 at Tame 6 (0.579), but Warmth 6 only
0.396, because the coupled Range is too deep there.

**Ruled out:**
- **A steeper-than-limiter law.** The per-frame depth against the 2 kHz band
  level LOOKS steeper than ours (Warmth 7: −0.5 / −1.5 / −2.2 / −5.2 / −7.4 dB at
  −33 … −27 dBFS, about 1.3 dB per dB, against our ~0.8). But a scratch kernel
  with `req = (T/m)^k` scores worse at every k > 1 (Warmth 7: k 1.5 0.594,
  k 2 0.612, k 3 0.651). The limiter law (k = 1) is right.
- **Release.** 20 ms is marginally better than the pinned 35 (Warmth 7 0.565 vs
  0.574, Warmth 6 0.328 vs 0.345); 50 ms and up is worse. Not worth unpinning.
- **The macro's coupling as such.** A free four-parameter fit (corner,
  threshold, Range, release) reaches about what the 2 kHz fit does. What
  matters is where the threshold sits and how Range relates to it, not that two
  parameters share one knob.

**The floor no shelf setting removes** (~0.57 dB at Warmth 7): a static tilt, with
lows +0.57 dB and highs −0.2 in the median frame, which a flat Output cannot
copy. Also the Fatso cuts reaching down to 1 kHz on its deepest frames.

⚠ **THE FATSO'S THRESHOLD IS ABSOLUTE and ours is relative to the file's level.**
"+10 / +4 / 0 dB re voice" holds for this clip's −23.0 dBFS. A hotter take
through a Fatso cuts more at the same Warmth, and PHAT*SS would not. One music
clip, not voice. Nothing changed in the code. The scripts were scratch and are
not in the repo.

### PHAT*SS — FATSO mode (October 2026)

Owner: "add it as a switchable Fatso mode". `fatso` (default false) in
`PHATASS_DEFAULTS`; `tapeShelf(tame, tone, fatso)` returns the fitted law when on:
corner pinned at `FATSO_CORNER_HZ` (2000, Tone ignored and greyed in the panel),
threshold `12 − 2·Tame` dB re the voice, Range `max(3, 3·Tame − 9)` (0 at Tame 0,
so Tame 0 is still a pure delay — tested). Built through the three fitted points,
and checked end to end through the real Tame path against the bounces: Warmth 5 /
6 / 7 are best at Tame 1 / 4 / 6, scoring 0.165 / 0.345 / 0.574 (identical to the
free fit) with Output +0.06 / +0.23 / +0.59. The travel between and past those
points is interpolation, and above Tame 6 it is extrapolation (Tame 10: −8 dB,
Range 21). Soften still rides Tame and is not affected by the switch. Panel: a FATSO lamp pill beside
Output, caption `2k · ≤N dB` (the current Range). Not auditioned.

### PHAT*SS — VOICE curve, original Tame/Tone deprecated, DETECT 2K/4K (October 2026)

Owner, after auditioning FATSO: it sounds "more taming than just duller", but the
bottom of the knob is subtle and the top wants more depth. Then: deprecate the
original curve, keep FATSO and the candidate, put the detector on a toggle.

**Why FATSO's bottom is subtle on narration.** The detector compares each sample
of the band above 2 kHz (`x − LP1`) against a threshold set from the WHOLE
file's broadband gated RMS. On narration that band's 10 ms peaks sit far lower
against the RMS than on the Fatso's music clip: median −7.4 / −8.5 dB (bright /
dull narration, owner-supplied `Messy_and_Bright` and `art_test_clip_orig`)
against +0.7, 99th percentile +7.4 / +6.9 against +10.4. FATSO's +10 / +8 / +6
at Tame 1–3 are crossed in 0–2 % of windows. At the top, by Tame 8–10 the
threshold is under nearly every peak, so depth is set by how far peaks rise over
it and turning further mostly adds cuts that are already happening.

**Measured, current FATSO** (energy change, sibilant frames 4–16 kHz / voiced
frames 2–4 kHz; a frame is sibilant when 4–16 kHz outweighs 100–1000 Hz):
bright Tame 1 −0.5 / 0, Tame 6 −4.4 / −0.7, Tame 10 −8.9 / −2.7; dull Tame 6
−0.1 / −1.1, Tame 10 −2.3 / −3.1. On the dull clip the loudest treble is
VOWELS at 2–4 kHz, so it trims those first and leaves the few sibilants alone.

**VOICE curve** (`curve: 'voice'`, the default): threshold `6 − 2·Tame`, Range
`max(3, 3·Tame − 3)`. Bright: Tame 1 −1.6 / −0.2, Tame 6 −7.9 / −2.2, Tame 10
−10.6 / −3.9. Dull: Tame 6 −1.4 / −2.7, Tame 10 −5.6 / −3.9. It no longer matches
the Fatso bounces (on music Tame 1 would act like Fatso Warmth 6); FATSO stays
selectable for that.

**Original Tame/Tone deprecated.** Off the panel with the Tone knob (both
remaining curves pin the corner at 2 kHz, so Tone had nothing to do); still
reachable as `curve: 'original'`, and still the curve the HF Limiter
equivalence test runs on. An unknown curve falls back to VOICE, not to it.

**DETECT 2K / 4K.** `ShelfLimiterStage` takes `detectCornerHz`: the detector
reads its own one-pole split while the cut stays on the shelf's corner. The
4 kHz band reads 2–5 dB under the 2 kHz one at p90–p99 of 10 ms peaks (bright
3.8 / 1.9, dull 4.8 / 5.0, music 2.5 / 2.5), so 4K lowers the threshold by
`DETECT_4K_COMP_DB` = 3 to keep the overall cut about equal and change WHAT
triggers it. Measured (VOICE, sibilant / vowel): bright Tame 5 −6.7 / −1.6 →
−7.5 / −1.4, dull Tame 5 −0.8 / −2.1 → −1.1 / −1.7, overall >2 kHz within
0.3 dB. A modest shift, since the cut is still a 2 kHz shelf over the whole
treble once triggered. ⚠ With a separate detector the shelf's no-overshoot
proof no longer applies (it bounds the band being cut) — a tamer, not a
ceiling. Applies to the 2 kHz curves only; `null` is bit-identical to before
(the HF Limiter suite is unchanged). Not auditioned.

### PHAT*SS — curves paired with detectors (October 2026)

Owner, after auditioning: VOICE pairs well with 4K on narration, FATSO with 2K
on music. `CURVE_DETECT = { voice: '4k', fatso: '2k' }`; the default detect is
now 4K (VOICE's pair), and choosing a CURVE on the panel moves DETECT to its
pair. DETECT stays on the panel and can be set against the pair afterwards —
kept rather than folded into one four-way switch so the off-pair combinations
remain auditionable.

## PHAT*SS — TAPE: peak reduction from a Studer A800 match (October 2026)

**Owner:** other tape emulations have "more of a compressive, peak reduction
effect" than PHAT*SS. Supplied an acoustic guitar dry vs through a Studer A800
emulation (`AllTape_AcousticGuitar_dry_v1.m4a`, `StuderA800_…_wet_v1.m4a`;
48 kHz stereo AAC 256 kb/s — so the floor of every residual below is codec
noise, ~−27 dB).

**What the Studer does.**
- Peak −0.86 → −2.24 dBFS, RMS +1.6 dB, crest 18.4 → 15.4 dB.
- Delay 1.37 samples, constant through the clip: no wow/flutter.
- Linear part (cross-spectral, coherence ≥ 0.95 from 80 Hz): head bump +3–5 dB
  at 63–100 Hz, ~+1 dB mids, top end RISING +2 dB at 4 kHz to +7.7 at 16 kHz.
  Through that EQ alone the dry would have peaked at +1.6 dBFS, so the
  nonlinearity takes 3.8 dB off the top.
- Per sample against the linear prediction: flat to ~9 dB under the peak, then
  −1.1 / −2.2 / −5.3 dB at −6 / −3 / 0 dB. Per 10 ms window it barely moves
  (−0.8 dB in the loudest). **A WAVESHAPER, NOT A COMPRESSOR**: inside the
  loudest windows samples 14–20 dB under the peak keep the baseline gain
  (+0.35 dB) while those within 3 dB lose 2.4. Nearly symmetric (negative half
  0.2–0.4 dB more): odd, a trace of even.
- Bench curves fitted to that gain curve (free drive): **cubic 0.09 dB rms**,
  tanh 0.17, algebraic 0.19, atan 0.20, asym 0.35, quartic 0.84. Cubic and tanh
  take the residual past the linear model from −20.9 to −27.4 / −27.2 dB, about
  80 % of it explained; the rest is consistent with the codec.

**Why this was not already there.** The hysteresis study found full-band
saturation is the only thing that softens transients and compresses, and that
the loop did it no better than tanh; the owner then chose gain-based softening
(Soften) over more distortion. The Studer is the same mechanism.

**Built: TAPE**, owner's choice of cubic and a peak-reduction knob.
- One Saturation Bench layer (`curve: 'cubic'`, band open at both ends, Amount
  0, FULL, no emphasis), its own one-slot `SaturationBenchKernel` between the
  Warmth guard and the tape shelf. 4x oversampled, 50 samples, on or off.
- The knob is dB of peak reduction, solved in closed form: for f(g·x)/g the
  gain at the selection's peak P is f(u)/u at u = g·P, and the cubic inverts
  (`tapePeakU`: u = √(3(1 − r)) up to 3.52 dB, 2/(3r) past it). Drive is set
  against `refPeakDb` = `warmthCeilingDb` (already measured for the guard;
  fallback voice level + 18 dB).
- Measured (Warmth and Tame off; peak / rms / added re signal):
  guitar 1 → −1.00 / −0.12 / −33.5, 2 → −2.00 / −0.23 / −27.9,
  3.5 → −3.46 / −0.37 / −23.8, 6 → −5.84 / −0.65 / −18.9;
  bright narration 1 → −0.77, 2 → −1.50, 3.5 → −2.56, 6 → −4.55 (added the same);
  dull narration 1 → −0.97, 2 → −1.93, 3.5 → −3.36, 6 → −5.62.
- ⚠ **A SIBILANT PEAK LOSES LESS THAN THE KNOB SAYS**: the bright clip's peak
  is centred ~8.9 kHz, so the cubic's third harmonic lands above Nyquist and the
  oversampler's filter removes it, giving part of the peak back. Accepted: it
  costs the sibilance less distortion.
- ⚠ Past 3.52 dB the top is on the cubic's flat — a hard clip — and its
  band-limited ringing gives ~0.3 dB back at 6 (the test allows 0.5 there).
- At low level flat to 18 kHz (≤ 0.01 dB); −0.19 dB at 20 kHz and −2.3 at
  21 kHz, the 4x oversampler's band edge, shared with every bench layer. A
  one-sample impulse reads 2.4 % low through it, so the latency test allows 3 %
  with TAPE on.
- The Studer's linear EQ (head bump, rising top) is NOT copied: the bump overlaps
  Warmth and the rising top works against Tame. Not auditioned.

### PHAT*SS — TAPE makeup, automatic and peak-restoring (October 2026)

Owner asked for makeup on TAPE and chose, of three offered, AUTO PEAK-RESTORING
(over a manual makeup knob, and over an RMS-matched trim for A/B): give back
what TAPE took off the peak, so the peak returns to the source's and the
reduction becomes level.

- ⚠ **MEASURED, NOT THE KNOB.** A sibilant peak loses ~75 % of the knob (its
  harmonics land above Nyquist and the oversampler filters them), so a makeup
  of the knob's number would lift that peak past the source.
  `measureTapeMakeup` (`phatassTapeMakeup.js`) renders the WHOLE selection
  through Warmth, guard and TAPE (shelf, Soften, Output and any old makeup
  out — they come after it and only lower the peak) and returns source peak −
  rendered peak. It runs on its own worker that a newer call terminates (the
  Warmth peak pass's pattern), is debounced 250 ms after TAPE, Warmth, Odd/Even
  or the selection move, and is re-run before apply so a debounced or interim
  value never renders.
- The gain sits right after TAPE, before the shelf, so Tame judges the level
  that will come out; the shelf only lowers peaks.
- While a measurement is in flight the makeup is held at min(previous, knob):
  turning TAPE down never gives back more than the knob now asks for.
- Measured (Warmth and Tame off): peak lands back on the source to 0.00 dB on
  all three clips. Makeup / gated-RMS change at TAPE 1 / 2 / 3.5 / 6: bright
  narration +0.77/+0.62, +1.50/+1.24, +2.56/+2.15, +4.55/+3.83; dull narration
  +0.97/+0.74, +1.93/+1.52, +3.36/+2.69, +5.62/+4.45; guitar +1.00/+0.88,
  +2.00/+1.74, +3.46/+3.06, +5.84/+5.13. ~0.8 s to measure 46 s of audio
  (node), so a whole chapter takes on the order of a minute; preview keeps the
  interim value meanwhile.
- Panel: a MAKEUP +x.x caption under the Tape knob ("…" while measuring).
- ⚠ **Caught only by driving the real panel**: the first build posted the
  panel's params to the worker as `{ ...phParams }`, which still carries Vue's
  reactive proxy for `warmthRefPeaksDb`, and `postMessage` threw
  `DataCloneError` — the makeup stayed +0.0 with TAPE at −4. The unit tests
  call `measureTapeMakeup` directly and `npm run smoke` never turns TAPE up, so
  neither could see it. Fixed with a plain JSON copy; in the browser the dull
  clip at TAPE 4 (Warmth 5) now measures +3.8. The caption shows "…" from the
  moment a measurement is scheduled, not the interim value.

### PHAT*SS — Warmth takes up to four layers (October 2026)

Owner: refactor so WARMTH_LAYERS can hold up to four, the extra ones fixed to
start. Before this the kernel slot count, latency, calibration and readout
already followed the list, but `warmthLayers` hard-coded the crossfade as two
arrays (`gains = [sin, cos]`, `offsets = [17.4, 0]`), so a third layer read
`undefined`, got a NaN Amount and came back silently OFF.

- Each layer now carries a `blend` role: `even` / `odd` are the crossfade's
  two sides (the even side still `WARMTH_EVEN_MATCH_DB` up), `fixed` (the
  default when omitted) follows Warmth's level only, at its own
  `levelOffsetDb`. The role keys are stripped before the layer reaches the
  kernel.
- `WARMTH_MAX_LAYERS` = the bench kernel's 4 slots; `checkWarmthLayers` runs at
  module load and throws on more than four, none, or an unknown role.
- **The shipping pair is bit-identical**: a test writes the old two-layer law
  out by hand and compares `on` / `amountDb` / `refPeakDb` exactly over a grid
  of Warmth, Odd/Even and calibrations.
- Checked live with two fixed layers temporarily added (tanh −6 dB, asym
  −12 dB): latency 414 → 514 samples and `phatassLatencySamples` agrees, the
  guard still holds the peak on its ceiling, the readout renders all four, and
  the whole PHAT*SS suite passes. Four voicing tests had assumed exactly two
  layers (indexing `[1]`, `slots: 2`, deep-equal on `[false, true]`) and now
  read the pair by role, so adding a fixed layer no longer breaks them.
- Each added layer costs 50 samples of latency and runs its own 4x oversampler.
  No layers were added; WARMTH_LAYERS shows a commented example.

### PHAT*SS — `amountOffsetDb`, and Warmth is FULL only (October 2026)

- The Warmth layer field `levelOffsetDb` is renamed **`amountOffsetDb`**: the
  bench kernel already has a `levelOffsetDb` (its voicing detector's level
  offset), and the two would be confused when copying a layer across. For a
  fixed layer Amount = `warmthLevelDb(Warmth) + amountOffsetDb`, so a bench
  Amount A goes in as `amountOffsetDb: A` — within 0.02 dB at Warmth 5, since
  `warmthLevelDb(5)` = 6 + 20·log10 ½ = −0.0206 (the top is 6 dB, not 6.02;
  an earlier reply said "exactly 0", which was wrong).
- **No VOICED mode in PHAT*SS** (owner): its Warmth kernel never received the
  file's level for the voicing detector, so VOICED layers would have gated on a
  −20 dBFS assumption. Rather than wiring the level through, `warmthLayers`
  forces `mode: 'full'` (the bench default is VOICED) and `checkWarmthLayers`
  rejects a layer declaring 'voiced'. The shipped layers' explicit
  `mode: 'full'` is dropped as redundant; renders are bit-identical.

### PHAT*SS — Warmth's low layers at the base rate (October 2026)

- Owner asked whether four Warmth layers plus TAPE (five 4x oversamplers)
  could collapse into two shared ones, since layers 1–2 and 3–4 have similar
  bands and emphasis. Not exactly: the layers run in SERIES (layer 2 shapes
  layer 1's output) and each pair's filters differ, so sharing an upsampler
  means a parallel topology with the filters moved to 4x — a sound change for
  a modest saving.
- The better question was which layers need oversampling at all. Each layer
  band-passes what it ADDS again, so aliases only matter where they land in
  its own band. 1x against 4x, mismatch re what the layer adds:
  1–250 Hz quartic +50: −85.5 / −84.5 dB (bright / dull narration), −109.5
  (music); 1–220 Hz cubic +50: −85.7 / −90.6 / −121.8; full-band quartic 0
  (−10 dB shelf): −34.0 / — / −50.5; 3–20 kHz tanh +27: −17.5 / — / −26.8.
- So the kernel takes a per-slot `oversample` flag, FIXED AT CONSTRUCTION so
  latency never moves; a base-rate slot runs the curve on the base-rate
  samples and has no latency. The voicing history reads each slot's lag as
  the running sum of slot latencies. The Saturation Bench itself is
  unchanged (all slots oversampled).
- PHAT*SS marks the even/odd pair `oversample: false`; `checkWarmthLayers`
  allows that only for `hiHz ≤ WARMTH_BASE_RATE_MAX_HZ` (500 — a reasoned
  margin over the measured 250, not a measurement).
- Cost: each oversampled layer is ~6 s per 10 min of audio offline. Full
  render (Warmth 5, TAPE 3, 10 min): 39.2 → 29.5 s; latency 514 → 414
  samples at 44.1 kHz. The user's two `emphDb: 0` duplicates (dead — the later
  key won) were removed; renders unchanged.
- Test "latency … constant": its impulse tolerance now covers Warmth's
  full-band layers, which shave a one-sample impulse at the oversampler's band
  edge the way TAPE does (this failed already on the four-layer commit).

### PHAT*SS — TAPE moved ahead of Warmth; fast makeup (October 2026)

- Owner: TAPE's peak reduction should come BEFORE Warmth, so Warmth works on
  a smoother signal; and the makeup was too slow in preview on long files to
  be useful. There was no strong reason for the old order (TAPE was appended
  after the Warmth guard when it was built).
- New chain: TAPE → makeup → Warmth → guard → tape shelf → Output. The guard
  now reads Warmth's input from a copy of TAPE's output (it used to read the
  plugin input). The guarantee is unchanged: makeup puts the voice peak back
  on the selection's own peak, which is the guard's ceiling.
- Why the makeup was slow: it rendered Warmth (four oversampled layers) +
  guard + TAPE over the whole region on every knob move — 40.5 s per 10 min.
  With TAPE first its input is the source, so the measurement is TAPE alone
  (~6 s per 10 min, exact; apply uses this) and Warmth/Odd-Even no longer
  trigger a re-measure.
- Preview uses a fast bounded search (`measureTapeMakeup(..., { exact: false })`):
  1024-sample blocks, bound = input peak over the block ±64 samples, sorted;
  render loudest first with 512 samples of pre-roll; stop when bound ×
  0.5 dB (ringing) × 0.1 dB (short-pre-roll error) ≤ best. A first version
  without the second pass read 0.0006–0.008 dB high on narration and 0.037 dB
  off on a synthetic take with 5 Hz syllable envelopes — TAPE's 5 Hz DC
  blocker outlives a 512 pre-roll (128 read 0.027 off; 8192 closed it but cost
  as much as the exact render). So blocks within 0.2 dB of the best re-render
  with 8192 of pre-roll. Measured (10 min tiled narration, fast vs exact):
  bright 0.32 / 0.50 / 1.4 s at TAPE 0.5 / 2 / 6, dull 1.2 / 2.3 / 3.6 s,
  exact ~6 s; makeup equal to 0.0001 dB in every case.
- Asked whether the Warmth guard could carry the peak guarantee instead of a
  measured makeup: no — it only limits what Warmth ADDS and never the voice,
  so a knob-sized makeup would let sibilant peaks (which lose ~75 % of the
  knob) pass the source by up to ~4.5 dB at TAPE 6.
- Side effects, not compensated: Warmth sees the body lifted by the makeup
  (+1.2–1.7 dB at TAPE 2), so it runs that much hotter with TAPE up; the
  Warmth readout still renders Warmth on the source (bands close, peak still
  an upper bound). Neither was auditioned.

### PHAT*SS — TAPE curve: CUBIC or TANH (October 2026)

- Owner asked for tanh as a TAPE option after the curve comparison (Studer fit:
  cubic 0.09 dB rms, tanh 0.17, algebraic 0.19, atan 0.20, asym 0.35,
  quartic 0.84). Reasoning given for offering it: the cubic is a hard clip past
  3.52 dB and tanh never goes flat, so the top of the knob "should" be gentler.
- `tapeCurve` ('cubic' default | 'tanh'), a rocker beside CURVE/DETECT
  (disabled while TAPE is 0). `tapePeakU(dB, curve)`: cubic closed form as
  before; tanh(u)/u falls monotonically from 1, so it is bisected (60 steps,
  tested to 1e-9 dB across the knob). The makeup is measured, so it needed no
  change; switching the curve re-measures, holding min(previous, knob).
- ⚠ THE PREDICTION DID NOT HOLD. 110 Hz sine at −4.4 dBFS (H3+H5 / H7–H41,
  dBc), cubic vs tanh:
  TAPE 1 −30.6 / −116.4 vs −30.9 / −89.3; 2 −24.3 / −110.2 vs −24.9 / −71.0;
  3.5 −19.1 / −105.0 vs −20.1 / −56.2; 5 −15.7 / −45.8 vs −17.2 / −46.9;
  6 −14.2 / −42.7 vs −15.7 / −42.1. Where the cubic clips the high orders are
  EQUAL; below that tanh has 35–50 dB more of them (every odd order from the
  start, where the cubic has the third alone). Low orders 0.3–1.5 dB lower on
  tanh. Bright narration, added re signal: TAPE 2 −28.0 (cubic) / −26.6
  (tanh), TAPE 6 −18.9 / −16.2 — tanh bends earlier and shapes more samples.
- What tanh does better: peak accuracy (110 Hz: −5.93 vs −5.75 dB at TAPE 6,
  −4.96 vs −4.83 at 5) and sibilant peaks lose closer to the knob (bright
  narration makeup at TAPE 6: 4.84 vs 4.55 dB). Neither curve auditioned.

### PHAT*SS — TAPE curve: ALGEBRAIC added (October 2026)

- Owner asked for algebraic (u/√(1 + u²), Studer fit 0.19 dB rms) as a third
  TAPE curve. Knob solve in closed form: 1/√(1 + u²) = r → u = √(1/r² − 1).
- Three options no longer fit the two-position `DeviceChoiceRocker`, so the
  TAPE control is now a `DeviceDetentRotary` (as the Saturation Bench picks its
  curves), with its caption printed under it.
- Measured (same instruments as the tanh entry), algebraic vs tanh: H3+H5
  −30.9 / −25.1 / −20.4 / −17.5 / −16.1 dBc at TAPE 1 / 2 / 3.5 / 5 / 6 (0.0–0.4
  under tanh); H7–H41 −84.8 / −66.9 / −52.8 / −44.0 / −39.7 (3–4.5 dB more than
  tanh, and above the cubic even at 5–6); peak −1.00 / −1.99 / −3.48 / −4.96 /
  −5.94 dB (as tanh). Bright narration: makeup 1.58 / 4.93 dB at TAPE 2 / 6,
  added −26.3 / −15.5 dB re signal — the most of the three. Not auditioned.

### PHAT*SS — SATURATION meter (October 2026)

- Owner, after Waves BB Tubes / Soundtoys Decapitator screenshots: what should
  drive a saturation meter's needle? Three readings offered (drive into the
  curve, energy of what is added, peak reduction); owner chose the second.
- Kernel (`PhatassKernel.enableMeter` / `takeMeter`, off for offline renders):
  per block, added = (Warmth guard's output) − makeup × input delayed by TAPE +
  Warmth + guard latency, clean = that delayed, makeup-scaled input; energy
  sums and a sample count. The shelf and Output are gains, not saturation, and
  are left out. The worklet posts the sums every 8 quanta (~23 ms).
- UI (`dsp/saturationMeter.js`): two one-pole energy followers (150 ms),
  reading = 10·log10(added / clean), resting below −60 dBFS of clean power; a
  second-order needle spring (2.1 Hz, damping 0.8: 99 % of a step in ~0.3 s,
  1–2 % overshoot) stepped per animation frame. The face is `ClassicVuMeter`
  with `face: 'saturation'` (linear 0–100, red from the scale constant, needle
  set directly so the VU damping does not slow it twice); the VU face for
  OptoSmooth / FET Punch is unchanged.
- Measured on two narration clips (whole-clip ratio; 23 ms posts p10/p50/p90):
  TAPE 1 / 3 / 6 alone −33.5 / −24.9 / −18.9 dB bright, −29.8 / −21.2 / −15.3
  dull (posts p50 −42 to −28); Warmth 2 / 5 / 10 alone −18.2 / −10.4 / −4.1
  bright, −21.1 / −13.5 / −7.7 dull (posts up to +2.3); Warmth 5 + TAPE 3 reads
  as Warmth 5 (−10.1 / −13.2). ⚠ WARMTH DOMINATES: at +50 dB of drive its low
  layers reshape the whole low band, which counts as added energy. That is
  honest, not a bug; the scale (−40 → 0, 0 dB → 100, red from −6) was chosen so
  TAPE still moves the needle in the lower third and Warmth 5 sits near 70.
- Browser check: dull narration at the defaults (Warmth 5) settles at ~65 in
  ~0.5 s of playback. Scale, smoothing and spring are reasoned, not auditioned.

### PHAT*SS — TAPE order selectable (October 2026)

- Owner had moved TAPE first without A/B'ing it. Rendered first, at Warmth 5 /
  Odd/Even 50 / TAPE 3 (cubic) / Tame 5, current (TAPE first) against the
  pre-reorder processor (`fd48a70^`, same four Warmth layers, makeup measured
  the old way through Warmth): makeup 2.22 / 2.21, 2.89 / 2.86, 3.00 / 2.97 dB
  (bright narration / dull narration / guitar); loudness within 0.1 LU; old −
  current −34.3 / −30.6 / −21.5 dB re the output. Narration's difference is
  spread 500 Hz–16 kHz (−25 to −30 per band); the guitar's sits under 1 kHz
  (−21.7 at 100–500 Hz) — TAPE shaving the peaks Warmth's low end creates.
- Then made selectable to audition live: `tapeOrder` 'first' (default) |
  'last'. One kernel, the TAPE + makeup step runs before or after Warmth and
  its guard; latency is the same either way; the saturation meter's reference
  is unchanged (it reads pre-shelf output against the delayed, makeup-scaled
  input, valid for both). LAST renders bit-identically to the pre-reorder
  processor (max |diff| 0 on 10 s of narration).
- LAST's makeup cannot use the fast search (TAPE hears Warmth): both preview
  and apply render the chain to the makeup over the whole region, and Warmth /
  Odd/Even re-measure it. Switching the order re-measures, holding
  min(previous, knob) meanwhile. Not auditioned.

### PHAT*SS — TAPE curve and order moved to a bench (October 2026)

- Owner: comfortable with FIRST as the default; TAPE order (FIRST/LAST) and
  TAPE curve (CUBIC/TANH/ALGEBRAIC) move off the panel to a bench hidden from
  users in production.
- `PhatassBenchPanel.vue` (plain controls, like the FET Punch and OptoSmooth
  benches, so it never reads as a feature), at the bottom of the panel behind
  `isPhatassBenchVisible()` (`effects/phatassBench.js`): on under `vite dev`,
  or on a deployed build with `localStorage['wavely:phatass-bench'] = '1'`.
  The two stay ordinary PHAT*SS params, so preview and apply read them and the
  makeup re-measures on a change; MODIFIED / ↺ / Reset as on the FET bench.
- Production: the controls are gone, so the params sit at CUBIC / FIRST. The
  TAPE knob's tooltip and the help drop the curve/order text.

### PHAT*SS — Soften gets its own knob (October 2026)

- Owner asked to disentangle Soften's depth from Tame. Soften had had its own
  SOFTEN + SOFT FREQ knobs once and lost them because what it did depended on
  four controls; folding its depth into Tame fixed that at the cost of coupling.
  Now: one 0–10 knob, the frequency still pinned at 500 Hz and the gate still
  relative to the voice level, so it depends on nothing else.
- `softenLaw(amount)` is the old `softenLaw(on, tame)` with the amount in
  Tame's place: 3.6 dB of ceiling per step (36 at 10), slope 0.5 → 1 across the
  travel — Soften s renders exactly what Soften ON did at Tame s. `softenAmount`
  reads a legacy boolean (`true` → the Tame value, `false` → 0). Default 0 = off,
  as the toggle's default was OFF.
- Panel: the lamp toggle became a Soften knob in Warmth's row, with an
  "UP TO −N dB" caption; Tame's tooltip and help no longer mention Soften.
- Checked (test): Soften works with Tame 0 — the shelf's Range caps only the
  shelf, so the Transient cut runs with the shelf out; Soften 0 with Tame 0 is
  still a pure delay; Tame no longer moves Soften's depth.

### PHAT*SS — automatic output trim on the bench (October 2026)

**Background.** A Studer A800 emulation's dry/wet pairs (acoustic guitar, drums) turned out to be level-matched by hand, not by a makeup formula:
- RMS change was +1.63 / −0.41 dB and LUFS +1.66 / −0.63, so there was no RMS or loudness target.
- The share of the peak loss given back was ~0.5 / ~0.7, so there was no fixed fraction.
- Quiet-passage gain was flat across level, so there was no running AGC.
- The two renders also carry different EQ and alignment, so the settings changed between them.

At loudness-matched A/B with TAPE set to the Studer's crest change (guitar TAPE 3.4, drums 1.0), the peaks land within 0.25 dB of each other.

**First attempt, reverted: an RMS mode on TAPE's own makeup.** It predicted the RMS loss from a histogram of sample levels binned on the float's bits, with no render, within 0.02 dB of the render. The owner caught that it level-matched only the pre-Warmth TAPE stage, so TAPE's internal makeup stays peak-restoring always.

**Built: an automatic trim at the plugin's output.** It is a signed gain after the shelf, on top of Output. Modes are OFF (ships) / PEAK / RMS.

| | Mode | Trim |
|---|---|---|
| Bright narration | PEAK | +1.5 to +1.7 dB (what the shelf took off a sibilant peak) |
| Bright narration | RMS | −0.6 to −1.9 dB |
| Drums ×3 | RMS | −2.6 / −4.1 dB |
| Narration (24 s clip) | RMS | −1.8 / −3.5 dB |

**Measurement** (`phatassOutputMakeup.js`): it renders the chain with Output and the trim at 0, because Warmth, the guard, the shelf and Soften have no render-free shortcut.
- Whole region on apply (after TAPE's exact makeup) and in preview up to 30 s.
- Longer selections in preview render 40 × 0.5 s blocks with 0.25 s run-in (~1.9 s).
  - RMS takes one block per stratum at a golden-ratio offset. Evenly spaced blocks aliased against a patterned 30 s test track (0.36 dB off). A longer run-in (1–4 s) changed nothing, so the error was sampling.
  - PEAK takes the loudest-input blocks. That is a lower bound, since the guard lets a quiet block rise to the selection peak, so the preview trim can only run hot.

Against the whole render:

| Material | RMS error | PEAK error |
|---|---|---|
| Narration 24 s | 0.00 dB | ≤ 0.02 dB |
| Narration 46 s | 0.04–0.07 dB | ≤ 0.02 dB |
| Drums ×3, 53 s | 0.08–0.11 dB | ≤ 0.02 dB |
| 103 s mix of narration, guitar and drums | 0.17–0.18 dB | ≤ 0.02 dB |

The composable re-measures on every knob except Output, and waits for TAPE's makeup, which it renders with.

### PHAT*SS — TAPE low push on the bench (October 2026)

Owner: "The Studer has a very different saturation effect on the kick drums than ours." The analysis used two dry/wet pairs from a Studer A800 emulation: the earlier drums, and a new drum machine.

**Method.** For each pair I fitted the Studer's linear path on quiet frames (frames peaking ≥ 15 dB under the top), then compared every kick's < 120 Hz peak against that linear prediction.

Fitted low lift:

| Pair | 30 Hz | 50 Hz | Flat |
|---|---|---|---|
| Drums | +5.3 dB | +3.8 dB | +2.5 dB |
| Drum machine | +8.7 dB | +4.9 dB | +4.2–4.5 dB |

The settings changed between the renders again.

**What the Studer does to the kicks.**

| Pair | Kicks | Loud half | Softer half |
|---|---|---|---|
| Drums | 19 | −7.2 dB | −6.2 dB |
| Drum machine | 12 | −7.3 dB | −4.7 dB |

- The kick tail 80–250 ms on is unchanged: it recovers within the kick, so this is not a compressor with a release.
- Against the dry signal, the drums' kick lows end 2.2–3.3 dB down despite the linear low lift.
- Flat TAPE cannot reach this at any setting.

**Built: `tapeLowPush` 0/6/12/18 dB.** A low shelf at 150 Hz, Q 0.7, before TAPE's curve with the exact inverse after (the Saturation Bench layer's emphasis pair), so the lows saturate first and the clean path stays flat (a quiet signal passes to < 1e-4).

Kick low end against the Studer's targets (drum machine −7.3 / −4.7, drums −7.2 / −6.2):

| Setting | Drum machine (loud / soft) | Drums (loud / soft) |
|---|---|---|
| Flat TAPE 1 | −0.6 / −0.2 | −0.4 / −0.3 |
| Flat TAPE 6 | −3.2 / −1.2 | −2.7 / −1.9 |
| TAPE 1 / +12 | −6.3 / −2.7 | −6.0 / −4.9 |
| TAPE 2 / +12 | −8.7 / −4.7 | −8.3 / −7.2 |
| TAPE 6 / +6 | −7.7 / −4.0 | −7.1 / −6.1 |

Push and drive trade, so no single number is the Studer's. The corner moves it less: TAPE 1 / +12 on the drum machine's loud kicks reads −4.2 at 100 Hz, −6.3 at 150 and −6.7 at 250.

**Knob meaning (owner chose option 1).** The knob stays the no-push drive. Re-solving it through the shelf would keep "dB off the peak" honest, but it would cut the drive whenever the peak is a kick, which is the effect we want. So a kick-led peak can lose more than the knob.

**Bugs found on the way.**
- **Makeup cap.** The makeup was clamped at `TAPE_MAX_DB` (6), and a bare kick at TAPE 3 / +6 needs 6.9, which left the peak 0.44 dB short. It is now `TAPE_MAKEUP_MAX_DB` = 24.
- **Fast-search margin.** The fast search's short-pre-roll margin (0.1 dB) misread a bare kick at +18 by 0.4 dB, so it is 1 dB with a push.

Fast against exact on narration, drums and guitar (TAPE 1/3/6 × push 6/12/18): every reading within 0.005 dB. On 10 min:

| Material | Push 0 | Push 12 | Exact |
|---|---|---|---|
| Drums | 1.1 s | 3.9 s | ~7 s |
| Narration | 0.5 s | 2.3 s | ~7 s |

With a push the measured makeup is often below the knob on voice and guitar (e.g. narration TAPE 3 / +18 gives 1.41): the peak there is not the lows.

### PHAT*SS — TAPE knob widened to 12 dB (October 2026)

**Owner feedback.** TAPE 6 + push 6 sounded closest to the Studer on the drum machine, "but lacks the density and crest reduction of the Studer, particularly apparent on the snares."

**Alignment fix first.** The broadband cross-correlation had aligned the pairs wrongly: −345 samples on the drum machine and −37 on the drums. Low frequencies dominate it, and the Studer's EQ shifts their phase. A high-frequency-weighted correlation (second difference) gives +2 samples on both, positive polarity.

The kick numbers survive the fix: they are measured against the fitted linear path, whose H carries the offset. Re-checked at +2:

| Pair | Studer kick lows, loud / soft |
|---|---|
| Drum machine | −7.13 / −4.54 |
| Drums | −7.23 / −6.17 |

**Snares.** 13 snare-led hits per pair, shape measured against the linear path so the figures are gain-free. Peak−body is the 2 ms peak against the 2–30 ms body; tail−body is the 30–150 ms tail against that body.

| Setting | Snare peak−body | Snare tail−body | Kick lows (loud / soft) |
|---|---|---|---|
| **Drum machine: Studer** | **−6.30** | **+2.09** | **−7.1 / −4.5** |
| TAPE 6 | −2.87 | +0.28 | — |
| TAPE 6 + push 6 | −2.07 | +0.28 | — |
| TAPE 6 + 6 dB drive, cubic | −6.51 | +1.01 | −7.8 / −4.2 |
| TAPE 6 + 6 dB drive, tanh | −6.33 | +1.31 | −7.9 / −4.8 |
| **Drums: Studer** | **−1.65** | **+1.51** | **−7.2 / −6.2** |
| TAPE 6 + push 6 | −1.52 | +0.89 | −7.1 / −6.1 |
| TAPE 6 + 6 dB drive | −4.57 | +2.14 | −7.21 / −6.15 |
| TAPE 6 + 3 dB drive + push 3 | −2.57 | +1.45 | −7.14 / −6.09 |

On the drum machine, crest goes 21.15 dry → 16.32 Studer → 14.21 with TAPE 6 + 6 dB drive.

**What it means.** The drum-machine render was driven harder into the Studer than the drums render, and its density is mostly drive. The tail lift stays short of the Studer (+1.0–1.3 against +2.1) at a matched peak: a memoryless curve does not hold the tail up that much. A slower, compression-like part of tape is possible and unmeasured.

**Built.** `TAPE_MAX_DB` 6 → 12, on the panel knob as well as the bench. 6 dB more drive past TAPE 6 is ≈ TAPE 12 on the cubic, where u at the peak is 2.66. From 6 to 12 the cubic's flat is driven harder.

Peak loss and added distortion (re the signal):

| Material | TAPE 6, cubic | TAPE 12, cubic | TAPE 12, tanh |
|---|---|---|---|
| Bright narration | −4.55 dB, added −22.0 | −10.08, added −14.7 | −10.21, added −15.4 |
| Dull narration | −5.62, added −19.0 | −10.83, added −13.5 | −11.06, added −14.5 |
| Guitar | −5.29, added −21.5 | −10.14, added −14.1 | −10.43, added −14.6 |
| Drums | −5.41, added −17.7 | −9.94, added −12.3 | −10.19, added −13.1 |

The fast makeup search equals the exact one (≤ 0.01 dB) up to 12. The makeup cap (24) already covers it. The knob's inversion tests sweep to `TAPE_MAX_DB`, so they now cover the full range.

### PHAT*SS — TAPE head bump on the bench (October 2026)

Owner: with TAPE 12 "the Studer kicks are considerably louder than the snares while ours are more level — is this the Studer's post-saturation EQ?"

**Measurement.** Kick minus snare loudness: the energy of the first 100 ms of each hit, kick hits against snare hits. The "ours" rows are TAPE 6 plus 6 dB of drive, which is TAPE 12.

| Kick − snare (dB) | Drum machine | Drums |
|---|---|---|
| Dry | 11.00 | 0.28 |
| Studer | 11.64 | −1.86 |
| Studer linear path alone | 13.31 | 0.99 |
| Ours, TAPE 12 | 10.09 | −1.90 |
| Ours, TAPE 12, Studer EQ after | 12.66 | −1.20 |
| Ours, TAPE 12, Studer EQ before (peak re-matched) | 11.94 | −1.14 |

So it is the Studer's low EQ, and it belongs AHEAD of the curve, where the clipper takes part of the lift back off the kick.

**Fitting the shape.** A finer read of the linear paths (|H| re 1 kHz):

| Pair | 15–40 Hz | 45 | 50 | 60 | 80 |
|---|---|---|---|---|---|
| Drum machine | +3.2 to +3.7 | +2.2 | +1.4 | +1.1 | +0.5 |
| Drums | +4.1 at 15–20, falling to +1.4 at 40 | | +1.2 | +0.5 | −0.1 |

That is a low shelf of ~+3.5–4 dB under ~40 Hz. The earlier "+4 to +9 dB at 30–50 Hz" figure included the Studer's flat gain and the coarse FFT, and is withdrawn.

Shelf sweep ahead of TAPE 12 on the drum machine:

| Shelf | +3 | +4.5 | +6 |
|---|---|---|---|
| 40 Hz | 10.89 | 11.29 | **11.67** |
| 60 Hz | 11.22 | 11.69 | 12.11 |

40 Hz follows the fitted shape, so 40 Hz it is.

**Built: `tapeHeadBump` 0/3/6/9 dB**, a low shelf at 40 Hz, Q 0.7.
- **Placement:** a `BiquadCascade` ahead of TAPE inside `tapeAndMakeup`, so it moves with TAPE in LAST order. It is active only while TAPE is up (`headBumpDb` is 0 with TAPE 0), so TAPE 0 stays a pure delay. Coefficient changes keep the filter state.
- **Plugin path:** TAPE 12 with bump 0 / 3 / 6 / 9 reads 10.09 / 10.89 / 11.67 / 12.34.
- **Makeup:** `measureTapeMakeup` shelves the region once up front and measures TAPE on that against the SOURCE's peak; fast equals exact (bare kick, +3/+6/+9). The peak lands on the source to 0.05 dB.
- **Saturation meter:** its clean reference runs through its own copy of the shelf. A quiet tone pair under +9 reads below −40 dB.
- **Not covered:** the drums render (dry 0.28, Studer −1.86, TAPE 12 alone −1.90, +6 −1.32) wants none. The two renders were made at different settings.

### PHAT*SS — HYSTERESIS as a TAPE curve (October 2026)

**Owner's report.** On drums, the Saturation Bench's hysteresis layer (full range, no pre-emphasis, drive 13) gives "more of the tape character the Studer shows — the thwap on the kick and the tighter peak attenuation without brickwall limiting".

This followed a per-hit analysis of both Studer A800 drum pairs, measured against each one's linear path. Its findings:
- **Per hit type,** within 16 dB of the loudest hit:

  | Hit type | Pair | Studer peak | TAPE 12 cubic peak | Studer tail − attack | TAPE 12 cubic tail − attack |
  |---|---|---|---|---|---|
  | Kick-led | drum machine | −5.6 dB | −8.4 dB | +5.2 dB | +3.6 dB |
  | Kick-led | drums | −4.9 dB | −8.4 dB | +4.5 dB | +4.2 dB |
  | Snare/hat-led | drums | −2.3 dB | −5.0 dB | | |

- **Gain trajectory on loud kicks:** the Studer's gain against its linear path is SMOOTH, −7 to −10 dB held for ~40 ms and recovering over 60–100 ms, like a fast compressor. Ours is spiky cycle by cycle (it cuts only where crests cross the curve), which is the "limiter look".
- **Curve shape does not fix it:** the best memoryless fits are cubic / tanh / algebraic / atan at 1.19 / 1.13 / 1.16 / 1.23 dB per-hit rms on the drum machine and 0.90 / 0.84 / 0.80 / 0.78 on drums.
- **Not built:** a fast low-weighted "tape compression" stage was proposed and set aside by the owner.

**The hysteresis layer through the same tests** (bench, full band, no emphasis):
- Drum machine, drive 13: per-hit error 1.40 dB. Kick −5.9 / tail − attack +2.3; snare −3.2 / +0.6.
- Drums, drive 10: per-hit error **0.93** dB, the best of anything tried. Kick −4.3 / +1.9; snare −2.7 / +0.1.
- It squashes kicks ~2× harder than snares with no low push.
- Its gain is still cycle-wise, not smooth, so the Studer's sustain is not reproduced: tail − attack on kicks is about half.

**Built: `tapeCurve: 'hysteresis'`.**
- **Knob calibration:** `tapePeakU` bisects, in log u, the loop's steady-state peak out / peak in on a sine, with the layer's scale of 1 / small-signal gain. The loss rises monotonically: −0.41 / −1.64 / −4.46 / −8.57 / −13.42 / −18.98 / −24.84 dB at u 1 / 2 / 4 / 8 / 16 / 32 / 64, the same at N 256 and 1024 because the model is rate-independent. N 128, 24 iterations, memoised per knob value and loop shape; about 2 ms per new position.
- **Real peaks** (makeup, exact):

  | Material | TAPE 1 | TAPE 3 | TAPE 6 | TAPE 9 | TAPE 12 |
  |---|---|---|---|---|---|
  | Bright narration | 0.83 | 2.41 | 4.97 | 7.75 | 10.71 |
  | Dull narration | 0.93 | 2.77 | 5.50 | 8.40 | 11.23 |
  | Guitar | 0.79 | 2.51 | 5.32 | 8.39 | 10.95 |
  | Drums | 0.29 | 1.83 | 4.61 | 7.49 | 10.09 |

  The drums' light-setting shortfall is a hit's first cycle meeting the loop from rest. A steady 110 Hz sine lands within 0.3 dB up to TAPE 6 and −11.4 at 12, where the oversampler band-limits what the loop adds.
- **Fast makeup search:** equals exact to ≤ 0.01 dB on all four files at TAPE 1–12, and to 0.001 dB on 10 min.
- **Cost:** ~3.5× cubic. Per 10 min of drums or narration: fast 3.6–5 s (13.6–15 s with low push +12), exact ~21 s.
- **Knob equivalents** (plugin path, against the Studer): TAPE 8 ≈ bench drive 13 (drum machine kick −5.7 / snare −3.1; drums −5.2 / −3.3). Drums' bench drive 10 is ≈ TAPE 6.5–7.

### PHAT*SS — tape compression on the bench (October 2026)

The owner sent short clips of the Studer A800 and PHAT*SS on the drums render and
suspected the Studer clips the tops of the kicks. Measured, it is the other way
round: per kick, gain against each output's own linear path across the kick's
biggest half-cycle, binned by |linear| / that half-cycle's peak —

| kick @ 0.04 s | 20–40 % | 60–80 % | 95–100 % | samples ≥ −0.25 dB (out / lin) |
|---|---|---|---|---|
| Studer | −3.3 | −5.6 | −6.4 | 12 / 10 |
| owner's PHAT*SS clip | +0.4 | −3.8 | −5.8 | 83 / 5 |
| hysteresis TAPE 8 | +0.3 | −2.7 | −4.3 | 63 / 3 |
| cubic TAPE 12 | −0.5 | −4.9 | −7.4 | 65 / 3 |

The Studer lowers the WHOLE cycle — even its quiet part — while material between
the hits passes untouched, and the cycle stays pointed (the first 1–2 ms of the
rise follow the dry kick, then the gain drops). Ours passes the bottom of the
cycle and plateaus at the top: a clip. That is an envelope-timescale gain, which
no curve can make, so the owner asked for the tape-compression prototype that
was set aside after the per-hit study.

**Stage** (`dsp/tapeComp.js`, `TapeCompressor`): feed-forward, linked, zero
latency; detector = input through a high-shelf cut (lows drive it), PEAK or RMS
(sqrt(2·ms), so a steady sine reads its peak in both); soft-knee dB gain computer;
one full-band gain. Between the head bump and TAPE's curve, inside
`tapeAndMakeup`, only while TAPE is up.

**Fit** (scratch harness: per hit within 24 dB of the loudest, gain against the
Studer's linear path at the peak, 0–10, 10–50 and 50–200 ms; ours rendered with
makeup 0, so its quiet gain is 1; cost = rms over hits of the four, averaged):
coordinate descent on threshold-as-COMP, ratio, knee, attack, release, detector,
tilt depth, tilt corner and TAPE.

- Drums free fit: 0.522 (ratio ~25, knee 8, 1 ms / 16.5 ms, RMS, tilt 5 dB at
  237 Hz, TAPE 6). Drum machine free fit: 0.843, but its attack ran to the floor
  (0.07 ms) and its release to 5 ms — waveform following.
- With the drums timing pinned the drum machine lands 0.859, and ONE shape
  (ratio 6, knee 7, tilt 4.5 dB at 160 Hz) fits both with only COMP and TAPE
  free: drums 0.521, drum machine 0.865 (ratio 12: 0.523 / 0.872). Against TAPE
  alone: cubic 12 1.55 / 1.15, hysteresis 8 1.38 / 1.57.
- Timing is well determined (drums / drum machine): attack 0.3 → 0.61 / 0.94,
  1 → 0.52 / 0.87, 3 → 0.72 / 0.90; release 8 → 0.59 / 0.88, 16.5 → 0.52 / 0.87,
  35 → 0.69 / 0.94, 70 → 0.97 / 1.20; PEAK 1.09 / 1.07; tilt 0 → 0.82 / 1.11,
  9 → 0.67 / 0.92.
- COMP alone (TAPE 0): drums 0.71, drum machine 1.77 — TAPE is still needed.
- Hysteresis after the compressor: drums 0.57 (TAPE 4.4), drum machine 0.93
  (TAPE 9.25) — slightly worse than cubic.
- Per class at the drums fit: kick peak −5.00 vs Studer −4.94, 0–10 ms −6.45 vs
  −6.60, 10–50 −3.39 vs −3.37; snare −2.11 vs −2.34, −1.87 vs −1.76.

**Calibration.** The number is the fundamental loss of a steady 55 Hz tone at
the selection's peak. The static-curve formula (over = r / (1 − 1/ratio)) read
COMP 3 as 4.8 dB on the tone: with a 1 ms attack an RMS detector rides the
tone's own 110 Hz ripple and reads above its RMS. So `tapeCompThresholdDb`
simulates the stage on the tone and bisects (scale-invariant, so one offset per
knob value, memoised; ~40 ms the first time). The fitted settings come out at
COMP 8.5 (drums) and 11 (drum machine) on that scale; the fit is sharp in COMP
(drums at 6: 1.01, drum machine at 9: 0.98), so those two are steps of their own
(`TAPE_COMPS` 0 / 3 / 6 / 8.5 / 11 / 14).

**Wiring.** Makeup: the region runs through the bump and the compressor once, up
front, and TAPE is measured on that — the continuous stream the kernel sees, so
the fast search stays exact (tested fast = exact with the cubic and hysteresis,
peak back on the source to 0.05 dB). Meter: the clean reference is multiplied by
the compressor's per-sample gain, so the gain never reads as saturation (tested
< −40 dB at COMP 14). The output trim needs nothing: it renders the chain with
0.25 s of pre-roll, past the 16.5 ms release.

**Within-cycle check on the clip** (COMP 8.5 / TAPE 6 against TAPE 6 alone):
20–40 % bins −1.3 to −2.0 dB (TAPE alone −0.1 to −0.2, Studer −3.3 to −7.5);
samples ≥ −0.25 dB of the top 14 / 7 / 7 (TAPE alone 19 / 27 / 51, Studer
12 / 2 / 4). Closer in shape, still less of the whole-cycle drop than the Studer.

⚠ Two renders of one emulation, both drums, made at different settings; nothing
auditioned; nothing measured on voice, where a 1 ms / 16.5 ms gain riding a low vowel's
ripple may read as distortion — untested.

### PHAT*SS — Tape comp FAST mode (October 2026)

The owner compared Studer / Tape comp / Tape comp + Soften clips on the drum
machine and heard the opposite of the Studer: Tape comp keeps each hit's sharp
attack and lifts it back with the makeup, where the Studer attenuates kick,
snare and hat attacks and keeps more of the overall dynamics; Soften helped the
snare.

**Attack windows on the owner's clips** (gain vs each output's own linear path,
window minus the 15–30 ms body, dB): snare Studer −5.4 / −7.2 / −7.5 / −4.5 at
0–1 / 1–2 / 2–4 / 4–8 ms, Tape comp −2.9 / −3.8 / −3.6 / −2.3, + Soften −10.6 /
−5.4 / −6.3 / −3.3; hats Studer −1.9 / −2.3 / −1.3, Tape comp ~−0.3, + Soften
−6.5 / −5.9 / −3.8; kick Studer +0.2 / −3.1 / +1.2, Tape comp +3.0 / +1.4 / +1.7.
Over the whole drum machine render's loud hits the Studer takes 5.6–6.7 dB off
the first 2 ms of kicks and snares, Tape comp 3.9–4.7. The drums render does the
opposite (attacks +1 to +4 above the body) — the two renders were made at
different settings, the drum machine hotter. On the drum machine the attack loss
is broadband (all bands for snares; 200 Hz–6 kHz on the kick's click), so it is
not record pre-emphasis alone.

**New score**: per hit within 12 dB of the loudest, peak plus gain from the
hit's ONSET (first sample at 10 % of its peak) in 0–2 / 2–5 / 5–10 / 10–25 /
25–50 / 50–200 ms. HF-band windows were tried and dropped (a kick's HF is mostly
codec noise; it dominated the score). On this score the shipped SLOW fit is
1.17 / 1.09 (drum machine / drums) and TAPE 12 alone 1.66 on the drum machine.

**Variants** (coordinate descent; drum machine / drums):
- SLOW + a fast PEAK stage ahead of TAPE: 0.97 / 1.01–1.03. The fast stage ran to
  attack 0.01 ms, release ~2 ms. With 1 or 2 ms of lookahead: 1.006 / 1.03 and
  1.005 / 1.01, release still 1.9–3.5 ms — lookahead buys nothing.
- TAPE → SLOW (compressor after the curve, timing refitted 0.35 ms / 10 ms):
  1.09 / 0.97.
- FAST STAGE ALONE ahead of TAPE (the owner asked): 0.98 / 0.94, from two
  starting points to the same voicing — attack 0.70–0.85 ms, release 1.8–2.5 ms,
  ratio 7–12, knee 12, no tilt. Drum machine at stage 14.4 (slow scale) / TAPE
  10.8; drums 11.3 / TAPE 1.1 — on the drums the stage does nearly everything.
- All variants keep a ~2 dB peak error on the drum machine (kick peaks −7.6
  against the Studer's −5.4, snare peaks −7.9 against −9.3).

**What FAST is**: the release is shorter than a kick's half-cycle, so the gain
moves inside every low cycle — at its voicing and a steady tone at the
selection's peak: 55 Hz −5.0 → −12.7 dB per cycle, 200 Hz −9.2 → −11.7, 2 kHz a
steady −10.6. A soft clipper with a short memory: the 0.85 ms attack passes each
crest's rising edge, the gain lags on the way back up, and whatever rides on a
crest goes down with it.

**Distortion** (loud hits; per 5 ms frame the best single gain from the clean
reference, the residual re the signal; AAC round trip of the dry alone −37 /
−30, so the floor is well below): drum machine kicks / others Studer −13.7 /
−13.1, FAST −15.6 / −17.2, SLOW −25.2 / −16.7; drums Studer −13.3 / −17.5, FAST
−16.3 / −20.9, SLOW −17.5 / −25.1. The Studer is the most distorted of the three
and FAST the closest on kicks — its distortion is part of the match, not a side
effect. A/B sequences (dry → Studer → SLOW → FAST, loudness-matched): the owner
preferred FAST.

**Wiring**: `tapeCompMode` SLOW / FAST on the bench, `TAPE_COMP_FAST_VOICING`.
The 55 Hz calibration is solved per voicing, and the fitted settings land on the
existing steps (FAST: drum machine 11 / TAPE 11, 0.98; drums 8.5 / TAPE 0.5,
0.96 against 0.94 at 7.8), so the two modes share `TAPE_COMPS`. The compressor
resets its envelope when the detector changes (a PEAK envelope holds |x|, an RMS
one x²). Makeup fast = exact through it with cubic and hysteresis; tests pin the
calibration, the in-cycle harmonic (FAST's 3rd on 55 Hz > −30 dB and 6 dB over
SLOW's) and a mid-stream mode switch.

### PHAT*SS — head bump PRE / POST on the bench (October 2026)

The owner asked whether our Jiles-Atherton hysteresis has a head bump of its own,
on the premise that a real machine's head bump comes from saturation. It does
not, on either count. A real head bump is a PLAYBACK-head effect: at long
wavelengths the head's pole pieces and contact length pick up more or less flux,
giving the bump and the ripples under it — linear and level-independent. The
J-A equations carry no frequency, so the loop is flat: steady sines 20 Hz–4 kHz
through the hysteresis TAPE layer read flat to 0.03 dB at −30 dB and within the
same few tenths everywhere above 100 Hz at any drive. Driven hard there is a lift
at the very bottom (TAPE 12 at the calibration peak: 20 Hz −8.1 dB, 40 Hz −9.6,
1 kHz −10.4) — but CUBIC (−8.2 / −9.5 / −10.0) and TANH (−8.3 / −9.6 / −10.2) do
the same, so it is the layer's 5 Hz DC blocker on what TAPE adds (near 20 Hz it
shifts the correction out of phase with the dry, so less of the peak cancels),
not the loop. It grows with drive and vanishes at normal level: not a head bump.

So the bump stays a linear stage, and the bench now has its position:
`tapeHeadBumpPos` PRE (ships — ahead of TAPE, driving the kick into the curve)
or POST (after the curve and before the makeup, where a playback head puts it).

**Against the Studer** (loud hits within 12 dB of the loudest: kick − snare
level over each hit's first 100 ms, absolute; and the onset-window fit against
the dry run through OUR bump, so it scores only the nonlinear part):

| Drum machine (Studer k−s 12.39, dry 12.68) | k−s | fit |
|---|---|---|
| FAST 11 / TAPE 11, no bump | 9.76 | 0.979 |
| + PRE +3 / +6 / +9 | 10.28 / 10.78 / 11.21 | 1.001 / 1.206 / 1.545 |
| + POST +3 / +6 / +9 | 11.17 / 12.67 / 14.23 | 0.949 / 0.936 / 0.927 |
| TAPE 12 alone, no bump | 11.19 | 1.658 |
| + PRE +3 / +6 / +9 | 11.93 / 12.63 / 13.21 | 1.502 / 1.351 / 1.244 |
| + POST +3 / +6 / +9 | 12.53 / 13.97 / 15.47 | 1.577 / 1.528 / 1.493 |

With FAST, PRE drives the kick into the fast stage and the curve, which squash
the lift (+6 dB of bump buys only +1 dB of kick) and worsen the fit; POST passes
it at full size and leaves the fit alone, landing the balance at +6 (12.67).
With TAPE 12 alone the earlier finding stands — PRE balances better and fits
better. The drums render needs no bump in either position (Studer −0.59; FAST
8.5 / TAPE 1, no bump −0.70; every bump moves it away).

**Makeup**: POST is measured the exact way in preview too (TAPE over the whole
region, then the shelf, then the peak — the shelf's memory outlasts the fast
search's 512-sample pre-roll), and it can be a CUT: the lift can leave the peak
above the source (tested: TAPE 1 / +9 POST on the kick track). `tapeMakeupDb`
is clamped to ±24 dB in POST and ≥ 0 otherwise; the MAKEUP caption is signed.
Switching position resets the shelf's state. Tests: the shelf still lands
+6 dB at 25 Hz POST, a loud 30 Hz tone keeps > 3 dB more of the lift POST than
PRE, and the POST makeup puts the peak back on the source (preview = apply).

### PHAT*SS — TAPE order and head bump pinned; Tape comp PRE / POST (October 2026)

Owner's call: TAPE's place in the chain is pinned FIRST (the Tape order row and
the LAST code path are removed: the processor's `tapeLast` branch, the makeup's
whole-chain `chainPeak` measurement, the composable's Warmth-triggered makeup
re-measure), and the head bump is pinned AFTER the curve (the Bump at row is
removed). A new **Comp at** row puts Tape comp PRE (ahead of the curve, where both
voicings were fitted) or POST (after the curve, before the bump) — POST is the
default. The chain is now curve → [POST comp] → bump → makeup, with a PRE comp
ahead of the curve.

POST was the scratch "TAPE → FAST" experiment: on the drum machine's loud hits
0.960 at FAST 11.6 / TAPE 10.5 against PRE's 0.979, a little dirtier (added
distortion −14.0 / −14.5 dB re signal against −15.7 / −17.1, the Studer −13.7 /
−13.1) and 0.5 dB more peak kept; the two orders differ by −21 dB re the signal.
On the drums the fit runs TAPE to ~0 either way. SLOW was only ever fitted PRE.

**Makeup**: signed everywhere now (the bump after the curve can leave the peak
above the source). With a bump up or the comp POST it renders TAPE over the
whole region, then the comp, then the shelf — preview included; PRE comp with no
bump keeps the fast search (the region is compressed up front).

**Meter bug caught by the new test**: the clean reference first applied the
bump and then the comp's gain. A shelf with memory does not commute with a gain
that moves inside a cycle, and with FAST PRE + a bump it read −24.6 dB of
phantom "saturation" on a clean kick track. The reference now follows the chain
order — the comp's gain on the input (PRE) or TAPE's latency later (POST), then
the bump — and reads −79 (PRE) / −65 (POST) dB; the test asks for < −50.

### PHAT*SS — Tape comp removed (October 2026)

The owner, on hysteresis / push 6 / bump 3 / comp 8.5 SLOW PRE / output trim
PEAK: no comp variation had a significant effect on drum attacks, and what the
SLOW PRE comp did do — cut TAPE's distortion on kicks — was never the goal.
Measured with those settings (hysteresis TAPE 8, Warmth and shelf off; loud hits
within 12 dB of the loudest; energy in the first 2 ms / 2–5 ms from onset and
the hit's peak, each re its own 15–30 ms body, so level and makeup drop out):

| | DM 0–2 ms | DM 2–5 | DM peak | Drums 0–2 | Drums 2–5 | Drums peak |
|---|---|---|---|---|---|---|
| dry | 10.5 | 9.1 | 16.9 | −6.8 | −2.2 | 8.3 |
| Studer | 4.0 | 6.5 | 11.7 | −8.6 | −6.5 | 6.6 |
| TAPE only | 8.6 | 7.9 | 12.6 | −3.4 | 0.1 | 4.3 |
| SLOW PRE 8.5 | 9.4 | 8.2 | 13.4 | −1.4 | 2.0 | 5.7 |
| SLOW POST 8.5 | 8.6 | 7.9 | 12.6 | −3.2 | 0.2 | 4.4 |
| FAST PRE 8.5 | 8.9 | 7.3 | 12.9 | −2.2 | 0.7 | 4.2 |
| FAST POST 8.5 | 8.5 | 7.3 | 12.5 | −2.7 | 0.4 | 4.0 |
| FAST POST 14 | 8.4 | 5.7 | 13.1 | −0.1 | 1.2 | 4.4 |

A feed-forward compressor with no lookahead lets each hit's first millisecond
through and then lowers the body, so attack-re-body goes UP, not down (SLOW
PRE). SLOW POST is TAPE only to the decimal: its threshold was calibrated on
the source's peak, but after the curve it saw TAPE's output before the makeup,
several dB lower, so it barely engaged. Note also that hysteresis TAPE alone
RAISES the drums' onset re body (−6.8 → −3.4: it squashes the sustained body
harder than the quiet start of a hit) where the Studer lowers it (−8.6).

Removed: `dsp/tapeComp.js`, `tapeComp` / `tapeCompMode` / `tapeCompPos` and
their constants, the kernel stage and its meter alignment, the makeup's
compressor paths and the bench rows (recoverable at `29815f3`). The chain is
TAPE's curve → head bump → makeup → Warmth → guard → shelf → Output. A transient
shaper (fast-vs-slow envelope with a few ms of lookahead) was proposed for the
attacks and set aside: the owner expects it to suit drums but not other sources.

### PHAT*SS — playback EQ study, A800 head-bump curves, low push trimmed (October 2026)

**Where the Studer's "softer attacks" were looked for, and what came back.**
After Tape comp was removed the owner asked whether a waveshaper could soften
transients. Against hysteresis TAPE 8 (first 2 ms of each loud hit re its 15–30
ms body; drum machine / drums; Studer 4.0 / −8.6, TAPE alone 8.8 / −5.2): a
high-shelf pre-emphasis into the curve (tape record EQ) best 7.1 / −5.0 (+18 dB
at 1.5 kHz); a soft slew-rate shaper ahead of TAPE (250 Hz–4 kHz equivalent)
8.2–8.8 / −5.2, only dulling the top 1–4 dB. Neither family can tell a hit's
onset from its body: on the drums the onset is QUIETER than the body.

Most of the metric's gap turned out LINEAR: the dry tracks through the Studer's
measured linear path alone read 6.4 / −12.7. That path, measured on quiet
passages (1/12-octave complex response, coherence-weighted): +4.6 dB at 15–20
Hz falling below ~12, +3.7 at 30–36 Hz, low-frequency group delay ~0.4 ms at
175 Hz rising to 2.4 at 70, 4 at 32 and ~13 at 18 Hz, and the top rolling off
−4 to −6 dB at 16 kHz, −14 to −16 at 19.5 kHz. Fitted (level and phase
weighted separately) as a 7.1 Hz high-pass Q 2.6 · +3.5 dB bell at 22 Hz ·
an all-pass at ~9 Hz · a 19 kHz lowpass, within ~1 dB / 8° from 13–250 Hz on
both renders; it needs the all-pass, so it is not minimum phase. A plain
minimum-phase fit chased the phase and gave up the magnitude.

The owner supplied the A800 HARDWARE's published playback response (endino.com,
30 ips): +1.5 dB near 45–50 Hz, −0.5 at 85, +0.4 at 140, −8 dB by 20 Hz. Fitted
to 0.17 dB rms: high-pass 35.3 Hz Q 0.90 · +1.17 dB at 31.25 Hz Q 0.30 · −1.93 dB
at 82.7 Hz Q 1.83. 15 ips: the same an octave down (owner).

**By ear the metric was wrong.** The owner heard the emulation-fit EQ as the
rangiest version and no softening at all; the +3 shelf as the tightest; the
A800 curve as closest to the Studer's kick frequency. The 0–2 ms / body metric
had rewarded the emulation fit because its low-frequency delay drains the
first 2 ms into the body — smear, not softening. Not to be used for tightness
again. What the curves really move is the kick's click-vs-sub balance (loud
kicks, first 30 ms, 1–8 kHz re < 60 Hz): drum machine Studer −18.2, +3 shelf
−18.2, A800 30 −17.8, 15 −17.6; drums Studer −17.1, shelf −19.6, A800 30 −18.0,
15 −18.2 — "tight" was the shelf's extra sub, and the Studer sits on the
click-forward side.

The emulation's top-end roll-off (two lowpasses, 16 kHz Q 0.67 + 21.5 kHz Q
0.41, 0.41 dB rms) was tried on the A800 curves as the last candidate for
"softer transients": the Studer's onsets are BRIGHTER than ours (>8 kHz share of
a loud hit's first 5 ms: drum machine Studer −29.2, ours −29.8 to −32.1; drums
−25.8 against −27.9 to −32.2), so the roll-off moved us further away. Still
untested as the source of the softer impression: the Studer's higher
distortion on loud hits and its longer sustain after the attack.

**Built**: Head bump gains `a800-30` / `a800-15` (fixed depth, after the curve,
`TAPE_HEAD_BUMP_CURVES`, `headBumpSections` shared by the kernel and the makeup
measurement; the kernel's bump cascade is sized to 3 sections and the meter's
reference runs through its own copy). Low push trimmed to 0 / 3 / 6 (owner:
12 and 18 too hot; a stored 12 or 18 clamps to 6). Tests pin the A800 curve at
20 / 45 / 85 Hz / 1 kHz and 15 ips at 10 / 22.5 / 42.5 Hz, the makeup through
it (preview = apply, peak on the source) and the meter.

### PHAT*SS — HF detents replace the Tame knob (October 2026)

Owner: keep the FATSO fit, but take Tame off the panel in favour of a detent
with a few HF options; calibrate with a floor (preserve a dull take rather than
normalise its brightness away). Clips: `Messy_and_Bright_-_Clip.wav` (bright,
44.1 kHz, voice −20.74 dBFS) and `art_test_clip_orig.wav` (dull, 48 kHz,
−16.39). Harness: `scripts/phatass-hf-detents.mjs` (the VOICE curve's metric —
sibilant frames 4–16 kHz, voiced frames 2–4 kHz).

**Why a detent cannot reuse the voice-level threshold as-is.** A knob is placed
by ear per file; a detent is not. The treble's 10 ms peaks re the gated RMS:

| re voice, dB | 2k p50 / p75 / p90 / p95 / p98 / p99 | 4k p50 / p75 / p90 / p95 / p98 / p99 |
|---|---|---|
| bright | −6.7 / −1.8 / 1.9 / 4.0 / 6.1 / 7.4 | −11.2 / −5.8 / −1.9 / 1.0 / 3.7 / 5.6 |
| dull | −7.4 / −0.9 / 2.7 / 4.2 / 6.1 / 6.9 | −11.3 / −5.8 / −2.0 / −0.5 / 1.4 / 2.1 |

The 2 kHz band barely separates the clips (the dull take's vowels are loud at
2–4 kHz); the 4 kHz band separates them only at the top — the bright take's
sibilance. So the detents listen at 4K and read the 4K distribution.

**Law**: `threshold = voice + clamp(pct + offset, floor, cap)`. The floor is the
owner's. The cap was found by the synthetic test: with every S equally loud the
98th percentile sits on top of all of them and AIR cut −0.13 dB whether the S's
were 0 or +18 dB over the bed — a percentile alone calibrates a uniformly harsh
take's harshness away. A 2 dB window per detent, non-overlapping.

**Installed** (sibilant / vowel, bright | dull):

| detent | law | bright | dull |
|---|---|---|---|
| AIR | p98, [+2, +4], R6 | −2.04 / −0.05 (thr +3.7) | −0.00 / −0.07 (floor) |
| SMOOTH | p95 − 1, [−2, 0], R15 | −4.01 / −0.20 (−0.05) | −0.09 / −0.44 (−1.5) |
| DARK | p75, [−6, −4], R21 | −7.31 / −1.12 (−5.8) | −0.78 / −1.42 (−5.8) |
| FATSO | Tame 6, 2K, voice-relative | −4.24 / −0.67 | −0.13 / −1.10 |

For reference, VOICE 4K Tame 1 / 3 / 5 on the bright clip: −1.95 / −4.23 /
−7.38 — so the three calibrated detents sit near those points. Candidates swept
on the way: AIR p99 [3,∞] R6 −1.47; SMOOTH p95 [0,∞] R12 −3.48, p90 [−1,∞] R15
−4.55 (but floor-bound on both clips); DARK p75 [−5,∞] R21 −6.86; 2K-detector
variants cut the dull take's vowels more for less sibilance (p95 [2,∞] R12:
−2.41 / −0.20 | −0.01 / −0.29).

**Not built**: a soft-knee gain law (`tanh(u)/u` on the band level). The FATSO
fit only tested laws steeper than the limiter, never softer; scoring a knee
needs the Fatso bounces, which are not in the repo.

**Wiring**: `hf` ('off' ships) and measured `trebleStats` in
`PHATASS_DEFAULTS`; `hfDetentShelf`; `phatassTrebleStats.js` (≤ 240 × 0.5 s
blocks with 30 ms lead-in for the one-pole, channels apart, windows under
voice − 30 dB are pauses; 42–84 ms on the clips) measured with the voice level
in `refreshLevel`, whole file. The panel's Tame knob and CURVE / DETECT
rockers became one HF rocker; Tame (slider), its curve (with the detector
pairing) and Detect moved to the bench, and moving the slider sets
`hf: 'bench'`. `saturationBenchAnalysis.js` exports `indexSegments` /
`readChannel` for the measurement. Existing Tame tests now pass `hf: 'bench'`.
Not auditioned.

### PHAT*SS — soft knee scored against the Fatso bounces, rejected (October 2026)

The owner re-supplied the five EL7 bounces. `scripts/phatass-fatso-fit.mjs`
rebuilds the scratch harness from the entry above (audio stays out of the
repo; readings in `data/fatso/el7_warmth_fits.json`).

**Validation.** One change from the description: block alignment must tolerate
±2 samples between neighbours. With exact agreement Warmth 7 kept 27 of 98
blocks — its lag wanders 0–2 from block to block, the Fatso's own phase moving
with its gain (a one-pole's group delay follows g), while the real drop is ~13.
With ±2: 95–98 blocks kept, and the shipping FATSO law scores 0.174 / 0.348 /
0.570 at Warmth 5 / 6 / 7 against the dev log's 0.165 / 0.345 / 0.574;
gain-only 0.002 / 0.240 / 0.596 / 1.398 against 0.002 / 0.210 / 0.556 / 1.357.

**The fit.** `ShelfLimiterStage` took an opt-in `kneeDb` (quadratic knee
centred on the threshold) and `law: 'tanh'` (band output T·tanh(m/T)); best
threshold / Range per law, dB rms:

| | limit | knee 3 | knee 6 | knee 9 | knee 12 | tanh |
|---|---|---|---|---|---|---|
| Warmth 5 | 0.168 | 0.162 | 0.159 | 0.157 | 0.155 | 0.175 |
| Warmth 6 | 0.348 | 0.348 | 0.348 | 0.345 | 0.335 | 0.380 |
| Warmth 7 | **0.563** | 0.564 | 0.569 | 0.587 | 0.607 | 0.703 |

A knee gains ≤ 0.013 where the Fatso barely acts (Warmth 5 cuts > 1 dB on ~1 %
of frames) and loses at Warmth 7, the FATSO detent's point. With steeper laws
already worse, the limiter law is the fit from both sides. ⚠ A centred
quadratic knee cuts (o − K/2)²/2K MORE than the hard law everywhere inside it —
it starts early, it never cuts less; the first draft of the test asserted the
opposite. The options stay in the stage for the record (bit-identical off,
pinned by an HF Limiter test); no plugin passes them.

### PHAT*SS — the tape HF shelf: 30 / 15 / 7.5 IPS replace AIR / SMOOTH / DARK (October 2026)

Owner, on the two entries above: the soft-knee fit chased the wrong question
(a limiter fits a limiter best; recreating the Fatso was never the goal), and
AIR / SMOOTH / DARK were only a new calibration of the SAME lookahead limiter
shelf — the level-dependent tape shelf itself had not been built. Decisions:
replace AIR / SMOOTH / DARK with tape speeds, tie the shelf to TAPE, remove
the knee code.

**Removed.** `ShelfLimiterStage`'s `kneeDb` / `law` (back to `8279530`
byte for byte), its test, the Fatso harness's `--grid`;
`phatassTrebleStats.js` and the `trebleStats` param with its measurement (the
energy detector below leaves dull takes alone by itself).

**`dsp/tapeHfShelf.js`** — how it differs from the limiter shelf:
- detector: mean square of the band above the speed's IEC emphasis corner
  (17.5 / 35 / 70 µs), 3 ms attack / 80 ms release — energy, not peaks;
- no lookahead: attacks pass bright, sustained brightness darkens (the one
  measured clue — the Studer renders' onsets were BRIGHTER than ours — points
  this way; the limiter shelf does the opposite);
- law: 0.75 dB of cut per dB over through a 6 dB knee, capped at Range — no
  ceiling;
- response: the WARM split `g·x + (1−g)·LP1(fc)` with the corner sliding an
  octave down per 6 dB of cut (coefficients every 8 samples), between
  14 / 10 / 7 kHz and 6 / 4 / 2.5 kHz — the loss reaches further down as it
  deepens ("sag");
- zero latency, bit-transparent below threshold (tested), only ever turns down
  (tested), linked.

**TAPE drives it**: threshold `voice − 10 − 1·TAPE` dB.

**Detector levels** (re voice, active frames, 3/80 ms): the emphasised band
separates the clips by speed — at 9.09 kHz bright p98 −2.2 / max +6.2 against
dull −11.1 / −8.7; at 2.27 kHz they nearly agree (p98 +1.9 / +0.8). So 30 ips
leaves a dull take alone by construction and 7.5 ips does not.

**Tuning** (15 ips, bright clip, sibilant body / onset / vowel; T0 | T6):
thr −6, slope 0.5, coupling 0.5, R9: −1.43 / −0.13 / −0.02 | −2.04 (too subtle,
TAPE barely mattered); −10, 0.75, 1, R12: −3.48 / −0.77 / −0.14 | −5.02 / −2.40
(chosen); −12: −4.13 / −1.24; −14: −4.67 / −1.82 — the onset/body split
narrows as the threshold drops, because the envelope stays up through a run.
30 ips −10 / R9, 7.5 ips −10 / R15.

**Installed** (bright | dull; sibilant body / onset / vowel):

| | TAPE 0 bright | TAPE 6 bright | TAPE 0 dull | TAPE 6 dull |
|---|---|---|---|---|
| 30 ips | −1.83 / −0.16 / −0.01 | −2.85 / −0.87 / −0.07 | 0.00 | −0.16 / −0.02 / −0.04 |
| 15 ips | −3.47 / −0.77 / −0.13 | −5.01 / −2.38 / −0.53 | −0.15 / −0.08 / −0.15 | −1.23 / −0.83 / −0.60 |
| 7.5 ips | −5.04 / −1.71 / −0.77 | −7.41 / −4.21 / −1.87 | −1.02 / −1.12 / −1.06 | −3.23 / −3.06 / −2.19 |
| FATSO | −4.52 / −1.31 / −0.67 | — | −0.13 / −0.16 / −1.10 | — |

Every constant except the emphasis corners is reasoned. Not auditioned.

### PHAT*SS — tape HF shelf rescaled: TAPE through its makeup, not twice (October 2026)

Owner, on the owner's drums (`AllTape_Drums_dry_v1` / `StuderA800_Drums_wet_v1`,
48 kHz AAC, 17.5 s): the drive-dependent direction is right, but with TAPE at
8 the shelf was too strong at every setting but OFF.

**Why.** Measured on the dry drums through PHAT*SS at TAPE 8 (makeup measured,
6.65 dB), against the same chain with HF off, 8–16 kHz by frame level (re the
−19.65 dBFS voice level): 30 ips −3.3 / −4.6 / −4.6 dB on quiet / mid / loud
frames, 15 ips −5.8 / −7.0 / −7.2, 7.5 ips −7.5 / −9.3 / −10.0 — a STATIC EQ.
The threshold dropped 8 dB for TAPE 8 AND TAPE's peak-restoring makeup put
+6.65 dB more into the shelf: the drive counted twice, and with an 80 ms
release over constant cymbals the envelope never let go.

**The Studer for scale** (aligned −33 samples; band gain per 21 ms frame
against its own median on quiet frames, by frame level re voice): 2–16 kHz
0.0 / 0.0 / −0.3 to −0.5 / −1.0 / −2.9 to −3.4 dB on frames under −10 / −10 to
−4 / −4 to 0 / 0 to 4 / over 4 — but 60–250 Hz and 250 Hz–1 kHz lose −2.8 /
−2.3 on the loudest too: mostly broadband (tape compression), HF-specific
~0.5–1 dB on loud frames only. Its quiet-frame response is +2.6 to +3.1 dB flat
(a level offset).

**Fix.** The explicit TAPE threshold law is removed (`TAPE_HF_DB_PER_TAPE_DB`
gone, `tapeHfShelfParams(hf, voice)`); the drive reaches the shelf through the
makeup alone. Slope 0.75 → 0.5, release 80 → 40 ms, thresholds −10 → −4 / −6 /
−6, Range 9 / 12 / 15 → 4 / 6 / 9. Swept on drums at TAPE 0 / 8 and both
narration clips at TAPE 0 / 4 (15 ips, slope 0.5, 40 ms, Range 6): −4 gave
drums T8 −0.3 / −0.6 / −0.4, bright −0.95; −6 −0.6 / −1.1 / −0.9, bright −1.3
(chosen); 0 and +2 did nearly nothing. 7.5 ips at −8 doubled its TAPE 0 effect
on drums (−0.9) — −6 kept.

**Installed** (`scripts/phatass-hf-detents.mjs`, now with TAPE's makeup
measured; sibilant body / onset, or energy above 2 kHz for drums):

| | bright T0 | bright T4 | bright T8 | dull T8 | drums T8 (>2 kHz) |
|---|---|---|---|---|---|
| 30 ips | −0.36 / 0.00 | −0.58 / −0.02 | −0.81 / −0.08 | 0.00 | −0.02 |
| 15 ips | −1.32 / −0.10 | −1.86 / −0.28 | −2.39 / −0.64 | −0.23 | −0.42 |
| 7.5 ips | −2.03 / −0.28 | −2.82 / −0.63 | −3.83 / −1.26 | −0.68 | −1.01 |
| FATSO | −4.52 / −1.31 | −5.68 / −2.77 | −6.62 / −4.50 | −2.05 | −3.81 |

⚠ FATSO (the limiter shelf, fitted law, threshold re the source's voice
level) hears the makeup too and rises with TAPE; left as fitted. Not auditioned.

## PHAT*SS — landing prep: Speed detent, paired head bumps, CLEAN/THICK, CHARACTER; Soften moves to HF Softener (October 2026)

Owner's list before landing the plugin:

1. **The detent is the three tape speeds only** (30 / 15 / 7.5 IPS, 30 ships). OFF and FATSO
   leave the panel and stay reachable on the bench ("Top end" row). Each speed now **brings its
   head bump** (`tapeHeadBump: 'speed'`): A800 30 / 15 ips as fitted, and a new A800 7.5 ips
   derived by octave scaling (every frequency halved from 15 ips: 8.825 Hz HP, +1.17 dB at
   7.8125 Hz, −1.93 dB at 20.675 Hz). It is not measured. The bump still applies only while
   TAPE > 0. The bench's head-bump row keeps the fixed shelves and adds SPEED.
   ⚠ The A800 30 ips test now pins the owner's edited high-pass (acf0534, 20 Hz): +0.13 dB
   at 20 Hz and −0.96 dB at 85 Hz.
2. **TAPE curve toggle: CLEAN (cubic) / THICK (hysteresis).** These are placeholder names, and
   the owner may rename them.
3. **Soften moved to the HF Softener**, in the Reso knob's slot. Reso is off the panel and
   kept in the code. The law is unchanged. It runs on the HF Limiter's worklet with the shelf
   out (Range 0), so the HF Limiter kernel now forwards `transientCornerHz`,
   `transientSlope` and `transientGateDb`; left unset, they keep the HF Limiter
   bit-identical.
   **Equivalence:**
   - Checked against PHAT*SS's Soften at 828e9e3 (Tame 0, everything else off) on 10 s of
     real narration, with latency aligned.
   - The maximum difference is 0 at Soften 3, 7 and 10.
   - Latency is 132 samples here, against PHAT*SS's 414.
4. **Odd/Even became a CHARACTER toggle**: ROUND = 50, FIRM = 25.

⚠ With 30 ips the default, PHAT*SS at Warmth 0 / TAPE 0 is no longer a pure delay: the
shelf sags loud top end. The tests that assumed transparency run isolated (`hf: 'off'`,
`tapeHeadBump: 0`).

## PHAT*SS — output trim: why PEAK is too loud and RMS too quiet (October 2026)

Owner: on drums at TAPE 10, PEAK sounds too loud, RMS too quiet, and the two sit far apart
(meters: input −2 to −1.5, PEAK output −0.4 to 0, RMS trim −5.6). Rendered the owner's
drum file (17.5 s, stereo, defaults: 30 ips, Warmth 0):

| TAPE | TAPE makeup | out − in, integrated LUFS | PEAK trim | RMS trim | LUFS match |
|---|---|---|---|---|---|
| 4 | +2.39 | +1.53 | 0.00 | −1.83 | −1.53 |
| 10 | +7.91 | +5.02 | 0.00 | −5.38 | −5.02 |

- **PEAK trims nothing when only TAPE is in play.** TAPE's own makeup already puts the peak
  back on the source's, so PEAK is TAPE plus the whole loudness it adds (+5 LU at TAPE 10).
  PEAK only moves when Warmth or the shelves change the peak.
- **RMS is not measuring the wrong thing.** Every loudness reference agrees with it at
  TAPE 10:
  - integrated LUFS: −5.02
  - momentary (400 ms) 50/90/99th percentiles: −4.7 / −6.1 / −5.3
  - short-term (3 s): −5.7 / −5.5 / −5.3
  - Only 50 ms windows on the hits read deeper, at −7 to −8.
- **The gap is perceptual.** A squashed hit at matched loudness sounds smaller, because its
  attack lost far more than its body. Neither match is wrong; the owner's ear lands between
  them.
- **Added MID** to the bench's Output trim: halfway in dB between PEAK and RMS, an audition
  (−2.7 dB here). If it lands, a fixed fraction is the next thing to tune.

**Follow-up (October 2026): MID became BLEND.** The owner heard MID as closer, but did not
want a rule tied to drum hits, since PHAT*SS serves voice, drums and full mixes. So the trim
is now a fixed share in dB, `outputBlend` of the way from RMS to PEAK, 80 % by default
(owner's pick). The bench offers 50 / 65 / 80 %.

On the drums, the trim at each share:

| Share toward PEAK | TAPE 10 | TAPE 4 |
|---|---|---|
| 50 % | −2.69 dB | −0.92 dB |
| 65 % | −1.88 dB | −0.64 dB |
| 80 % | −1.08 dB | −0.37 dB |

Not auditioned past MID.

**BLEND became KEEP (October 2026).** The owner asked whether BLEND still mixed PEAK and RMS
(it did, with two renders per measurement). They wanted a plain percentage with no RMS pass.
A share of the PEAK trim cannot work: TAPE's makeup already restores the peak, so the PEAK
trim is ~0 whenever TAPE is doing the work.

KEEP takes the share from TAPE's own makeup instead, which is already measured. It keeps
`outputKeep` of that makeup in dB and trims the rest at the output, so nothing re-renders
(`keepTrimDb`, worked out in `toKernelParams`). The trim sits at the output rather than
scaling the makeup itself, so Warmth and the HF shelf see the same drive as before.

The default is 85 %, chosen to match BLEND 80 on the drums:

| Drums | BLEND 80 | KEEP 85 |
|---|---|---|
| TAPE 10 | −1.08 dB | −1.19 dB |
| TAPE 4 | −0.37 dB | −0.36 dB |

The bench offers KEEP at 80 / 85 / 90 %. Warmth's added loudness is not trimmed.

## PHAT*SS — the hysteresis loop made cheaper (October 2026)

The owner asked why THICK is so much slower than the cubic. The Jiles-Atherton step is the
whole difference: an RK2 step per 4x-oversampled sample, two evaluations each, each with
`tanh`, `sinh` and three divisions. On drums at TAPE 10, per 10 s of mono:

| | Cubic | THICK |
|---|---|---|
| Render | ~300 ms | 580 ms |
| Exact makeup | 192 ms | 518 ms |
| The J-A step alone (of THICK's render) | — | ~285 ms |

**Shipped: L and L′ by table.** A cubic Hermite table on |q| ≤ 32 at 1/32, with L′ and L″
as the knot slopes. It stays under −180 dB from the closed forms, and the step runs ~1.5×
faster. THICK now renders in 488 ms and the exact makeup takes 346 ms.

**Bench: Loop step EXACT / FAST.** FAST is a variable-step Adams–Bashforth 2: one
evaluation per step, reusing the last step's slope. Measured against a 16×-substepped
solution:

| Drive | 1 | 3 | 10 |
|---|---|---|---|
| FAST, unguarded | −70 dB | −59 dB | −49 dB |
| RK2 (EXACT) | −94 dB | −87 dB | −73 dB |
| Euler (rejected: barely under the curve's own distortion) | −50 dB | −38 dB | −29 dB |

⚠ **Unguarded, it fails on big jumps.** On a noise burst without oversampling it read
−10 dB of error. Two guards fix that:

- Euler at a reversal, or after a step more than 4× the last.
- Any step with |dh| > 0.05 takes RK2.

| FAST_MAX_DH | FAST vs EXACT, drums at TAPE 10 | Synthetic burst test |
|---|---|---|
| 0.02 | −68 dB | passes |
| 0.05 (chosen) | −57 dB | passes |
| 0.1 | −52 dB | passes |
| 0.3 | — | fails |

Guarded FAST renders THICK in ~350–400 ms against EXACT's 488 (timings vary run to run). It
is not auditioned.

## PHAT*SS — performance pass (October 2026)

Profiled on the owner's drums (17.5 s, stereo). Per 10 s of stereo before the pass: idle
179 ms; Warmth 5 / TAPE 6 / 30 ips 1148 ms; THICK 1539 ms. The oversamplers' up/down
filters took 44 % of the typical render. The owner picked #2, #4, then #3 from the review,
and asked for the Tame limiter to be deprecated outright.

### #4: idle stages

**The limiter shelf is removed.** The HF Limiter's lookahead shelf only served the bench's
Tame / CURVE / DETECT and FATSO once the Speed dial replaced Tame. It still ran its full
detector on every render: about 20 % of the idle cost, plus 3 ms of latency.

- Removed from the kernel, params, bench and modal; recoverable at e427de9.
- A stored `hf: 'fatso' | 'bench'` falls back to the shipping speed.
- `scripts/phatass-fatso-fit.mjs` went with it; its readings stay in
  `data/fatso/el7_warmth_fits.json`.

**The Warmth guard is a plain delay while Warmth is off.** It skips its min and smoother
then. With Warmth off its added signal is 0, so the output is the same. The pipeline
restarts in its all-1 state when Warmth comes back.

| Setting (per 10 s stereo) | Before | After |
|---|---|---|
| Idle | 179 ms | 63 ms |
| Warmth 5 / TAPE 6 / 30 ips | 1148 ms | 894 ms |
| THICK | 1539 ms | 1204 ms |

### #2: exact makeup in the background

Once the fast makeup lands and the knobs have been still for 600 ms, the exact makeup is
measured in the background. It is kept (last 16) against the document, revision, span and
every TAPE setting that moves it.

- Apply uses a matching value instead of rendering TAPE over the selection again.
- Returning to an already-measured setting skips the fast search too.
- Browser check on the drums: fast at 11.9 s, exact at 13.0 s, and no makeup render during
  apply.

### #3: Warmth readout

**Bands are sampled across the whole selection.** They used to cover only the first 30 s.
On a 175 s file mixing narration and drums, that window read up to 7.7 dB off the whole
render (+10.3 at 60–120 Hz against +2.4). Selections up to 15 s now render whole. Longer
ones render 12 blocks of 1 s, one per stratum at a golden-ratio offset, each with a 0.25 s
run-in, with energies pooled. Results on the 175 s file:

| Blocks | Worst error, Warmth 5 / 10 | Time |
|---|---|---|
| 12 × 1 s (chosen) | 0.41 / 0.58 dB | ~650 ms (the window took 1.3 s) |
| 16–30 blocks | 0.28–0.57 dB | longer |

A 0.5 s run-in and a faded-in run-in both read the same as the chosen one.

⚠ A synthetic test with hard joins between sections read the 20–60 Hz band 3.5 dB off.
The cut itself is sub content that the whole render sees and the blocks mostly miss. Test
material needs smooth joins.

**The whole-region peak pass is gone.** The guard is pinned on with the selection's peak as
its ceiling, and its no-overshoot proof holds |out| ≤ that peak. Measured 0.000 dB of
change at Warmth 5 and 10 on the 175 s file. So a long selection reports that bound
instead of rendering it, which used to cost ~8 s of CPU per 3 min of mono, per knob turn.
Short selections still measure it.

### Parallel chunked apply (October 2026)

PHAT*SS apply now splits regions of 30 s or more into chunks. They render on
`hardwareConcurrency − 1` workers, at most 8, with chunks of at least 15 s each
(`phatassChunks.js` plans, `phatassChunkRender.js` renders in the worker), using the same
kernel as the preview. A chunk renders from 1 s of the real audio before it, and the
outputs are laid end to end.

⚠ **THE SEAMS FIRST FAILED, AND MORE RUN-IN DID NOT HELP.** On a 175 s narration + drums
mix, chunked against continuous renders, the worst seam difference relative to the peak
was:

| Setting | 0.25 s run-in | 1 s | 2 s |
|---|---|---|---|
| Warmth 5 / TAPE 8, CLEAN, 30 ips | −37 dB | −34 | −34 |
| Warmth 10 / TAPE 12, 7.5 ips | −28 dB | −28 | −27 |

Isolated by stage, Warmth and TAPE were exact (−159 dB and bit-identical). The tape HF
shelf was off for up to 7 s after a seam. Its corner is recomputed every `COEFF_STRIDE`
samples counted from the start of each 128-sample block, so a chunk whose render starts off
the continuous render's block grid updates its corner on different samples for the whole
chunk.

With every chunk start aligned to the grid and 1 s of run-in:

| Setting | Worst seam difference |
|---|---|
| CLEAN | −141 / −147 dB (float noise) |
| THICK | −87 dB (the loop's memory) |

At 0.25 s of run-in, aligned, the worst was −61 to −67 dB. `test/dsp/phatassChunks.test.js`
pins the plan's grid and coverage, and the stitched render: under −120 dB with CLEAN, under
−70 dB with THICK.

**Browser, 175 s stereo, Warmth 6.4 / TAPE 7.7, 4-core container:** apply took 25.7 s on
one thread (`hardwareConcurrency` forced to 1) and 12.9 s with 3 workers. Any error falls
back to the one-thread worklet render.

### Oversampler: folded halfband taps (October 2026)

`HalfbandStage` (dsp/oversample.js, shared by every oversampled plugin) now adds each
symmetric pair of history samples before multiplying, so its odd-phase convolution does half
the multiplies. Against the unfolded code, over a 4x round trip with a `tanh` at the high
rate, timed per 10 s:

| Profile | Max difference | Before | After | Saving |
|---|---|---|---|---|
| Compressor 4x | 8.9e-16 | 134 ms | 108 ms | 20 % |
| Compressor 8x | 1.0e-15 | 236 ms | 178 ms | 25 % |
| EQ | 1.1e-15 | 92 ms | 65 ms | 29 % |
| Vocal sat | 1.1e-15 | 87 ms | 68 ms | 22 % |

PHAT*SS on drums, best of 7, per 10 s of stereo:

- Warmth 5 + TAPE 6: ~920 → ~850 ms (~7 %).
- TAPE alone: ~280 → ~245 ms (~13 %).

A first prototype that patched the stages from outside measured only 9 % on the round trip.
A test pins the fold's precondition (every profile's odd-phase taps are symmetric) and the
equivalence with the plain sum.

### Warmth's oversampled layers at 2x (October 2026): measured, not changed

The owner asked for the 2x measurement. Slots now take an oversampling profile as well as
true/false (`layerProfile`; `true` is still the 4x compressor profile, so nothing changes).
`COMPRESSOR_OVERSAMPLE_2X` is the 4x profile's stage-1 filter alone: 46 samples of latency,
against 50 for 4x.

Each layer was rendered alone at 1x / 2x / 4x and scored against 8x on what it adds:
`scripts/phatass-warmth-oversample.mjs`, on two narration clips and dry drums. The error is
the same at Warmth 5 and 10, because Warmth scales what a layer adds and not its drive. The
error re the signal is shown at Warmth 10, the worst case.

**Full-band quartic** (fixed layer, drive 0, high shelf −10 dB at 2.4 kHz):

| Material | 1x | 2x | 4x | Worst re signal at 2x |
|---|---|---|---|---|
| Bright narration | −32.8 | −36.4 | −46.7 | −69.9 |
| Narration B | −47.4 | −47.8 | −60.1 | −80.4 |
| Drums | −35.1 | −49.9 | −59.1 | −72.3 |

(dB re what the layer adds.) Note that 2x is barely better than 1x on narration here.

**3 kHz+ tanh** (fixed layer, drive 27, Amount −6, high shelf −20 dB):

| Material | 1x | 2x | 4x | Worst re signal at 2x |
|---|---|---|---|---|
| Bright narration | −17.5 | −37.7 | −60.8 | −60.9 |
| Narration B | −24.3 | −54.6 | −66.8 | −89.8 |
| Drums | −15.7 | −41.9 | −56.2 | −74.0 |

**Cost per layer, per 10 s of mono:**

| Rate | Time |
|---|---|
| 1x | 22–70 ms |
| 2x | 76–130 ms |
| 4x | 115–197 ms |
| 8x | 193–304 ms |

Moving both layers to 2x saves roughly 40 ms per layer per channel per 10 s, about 15–20 %
of a Warmth 5 / TAPE 6 stereo render.

Not adopted. On the bright clip at Warmth 10, 2x leaves aliasing at −61 dB re the signal,
in the sibilance band where the oversampler exists to keep grit out. That is an ear call.

### Parallel apply for six more plugins, and the HF Limiter's TIGHT fold (October 2026)

The owner asked which other plugins should get PHAT*SS's two performance changes. The
halfband fold was already everywhere it applies: it lives in the shared `HalfbandStage`, so
every `Oversampler` user had it. The other symmetric FIR in the client is the HF Limiter's
TIGHT split. Chunked apply was assessed per plugin, by cost and by whether chunks stitch.

**Cost before chunking** (node, per 10 s of stereo, realistic settings): Tube Saturation
988 ms, ResoTame 886, Saturation Bench (factory layers) 562, Scheps 351, OptoSmooth 312,
HF Softener 291, Soft Clipper 255, FET Punch 232. Inflator, Manual EQ, HF Limiter, Air Band
and Hum Notch are 3–181 ms and were left alone.

**The planner and the worker render are shared now.** `phatassChunks.js` became
`chunkedApply.js` with a per-plugin `runInS` and `grid`. `phatassChunkRender.js` became
`chunkRender.js`, which renders a chain of stages so the HF Softener's Reso and Soften come
along. The worker op is `renderChunk`. `applyRegion` in processing.js dispatches: chunked
when the plugin passes `chunk` and the region makes ≥ 2 chunks, otherwise and on any error
the worklet render. Pre-roll and latency come from the same helpers on both paths.

⚠ **A chunk must end on a whole 128-sample block.** The HF Softener read −101.4 dB re peak
over the LAST second of every chunk, flat from 2 s to 8 s of run-in. It resolves something
per block, and a chunk's last block was short where the continuous render's was full. `to`
is now rounded up to a block, capped at the render's own end. After that it reads −149.9 dB
at 2 s and exact from 4 s. PHAT*SS was unaffected by the rounding: −142 / −148 dB with or
without it.

⚠ **ResoTame needs its hop grid AND a long run-in.** On the 128 grid alone a chunk reads
−20 dB re peak for its whole length; that is the STFT frame phase. Within one apply the phase
IS known (it is the render's own start), so cutting on the 512-sample hop fixes it. It also
has real memory between chunks. Seams on the test material vs run-in:

| Run-in | 1 s | 2 s | 3 s | 4 s | 6 s | 8 s |
|---|---|---|---|---|---|---|
| Seam, dB re peak | −37.8 | −66.5 | −91.5 | −119.2 | −140.6 | −146.6 |

6 s ships. `resonanceHopSamples` moved to resonanceParams.js and the kernel reads its hop
from it, so the grid and the kernel cannot disagree.

**Stitched vs continuous, node, 48 s of stereo** (`test/dsp/chunkedApply.test.js`):

| Plugin | Seam, dB re peak |
|---|---|
| Saturation Bench, Scheps, OptoSmooth, FET Punch | exact |
| HF Softener (defaults / Soften 6 / + Reso) | −149.9 / −148.8 / −148.8 |
| PHAT*SS CLEAN / THICK | −141.8 / −148.0 |
| ResoTame | −140.6 |

Run-ins: the compressors and the HF Softener use their pre-roll (2 s), Saturation Bench 1 s,
ResoTame 6 s, PHAT*SS 1 s.

**In Chromium, 67 s stereo region on 4 cores (3 workers), one thread → parallel:**

| Plugin | One thread | Parallel | Max difference re peak |
|---|---|---|---|
| ResoTame | 7.1 s | 3.0 s | −150.7 dB |
| Saturation Bench | 3.9 s | 1.8 s | exact |
| Scheps | 2.5 s | 1.5 s | −111.9 dB |
| OptoSmooth | 1.8 s | 1.4 s | −173.2 dB |
| HF Softener (Soften 6, Reso 50) | 5.4 s | 3.3 s | −132.2 dB |
| FET Punch | 1.7 s | 0.9 s | exact |
| PHAT*SS | 6.6 s | 2.8 s | −153.5 dB |

The browser differences are worklet against worker. The node renders of the same chunks are
exact, so the browser residue is the two threads' arithmetic, not the seams. That is likely
denormal flushing on the audio thread, but this was not confirmed.

⚠ **Tube Saturation is not chunked.** Its skew sign and valley floor latch on history
arbitrarily far back (VOCAL_SAT_PREROLL_S). Synthetic material stitched to −112 dB at 4 s of
run-in, but a seam on real narration could lean the asymmetry the other way. It needs a
real-material measurement or a serial state hand-over first. The Soft Clipper's shipping
`fixed` mode stitches exactly but was left out as marginal; its `adaptive` mode reads −8 dB.

**TIGHT fold** (`ShelfLimiterStage`): the split is zero-phase and `splitTaps` writes both
halves from one value, so they are bit-identical. The loop now runs D + 1 multiplies instead
of 2D + 1. Equal to the plain sum to < 1e-12 (tested). TIGHT stage, best of 7, 30 s stereo:
406 → 339 ms (−17 %; WARM is 132, so the FIR itself is 274 → 207, −25 %). WARM, the default,
and the Soften stage do not run the FIR.

### Parallel apply: seams measured on more material; one 6 s run-in (October 2026)

The owner asked what the "small differences" between the parallel and one-thread apply
actually are, since a click at a seam would make the feature unusable. Measured properly,
the entry above was wrong on two counts.

**The worklet and the worker kernels render IDENTICALLY.** In Chromium, the worklet render
against the same chain run continuously on the main thread differed by exactly 0 for all
seven plugins. The −112 / −132 dB "thread residue" above, put down to denormal flushing on
the audio thread, was seam residue on that material. The denormal explanation is withdrawn.

**Run-ins tuned on one material were tuned to that material.** The per-plugin run-ins (the
compressors' and HF Softener's 2 s pre-roll, Saturation Bench 1 s, PHAT*SS 1 s) all
measured ≤ −140 dB on syllable bursts. Two new materials found residue:

- **Speech with digital-silence gaps.** The HF Softener read −95.1 dBFS, 33 ms after a
  seam, at 2 s of run-in. It is the base softener; Reso and Soften do not change it. Its
  trackers settle slowly through silence. 4 s gives −156.5 dBFS; 8 s is exact.
- **Phrased syllables, no gaps.** Scheps read −113.9 dBFS AT the seam sample, decaying to
  nothing within 0.5 s. That is the opto cell's slow release. It is not a grid effect:
  grids of 128 to 4096 samples give the same figure.

Neither residue was a click. Each is a gain-state mismatch that follows the program audio:
about 0.0005 dB on audio around −10 dBFS, fading over 30–500 ms. The largest jump at a
seam sample was −113.5 dBFS, about 1/30 of a 16-bit LSB (−90.3 dBFS). Both are still seam
residue, so they are fixed rather than argued away.

**One run-in for every plugin: `CHUNK_RUN_IN_S` = 6 s.** The test signals now have three
materials, each in its own file so they run in parallel. They share the `chunkStitch.js`
harness and measure in ABSOLUTE dBFS. Stitched against continuous, worst over the region:

| Plugin | bursts 2 s / 6 s | gaps 2 s / 6 s | phrased 2 s / 6 s |
|---|---|---|---|
| ResoTame | −65.7 / −144.5 | −90.5 / −144.5 | −77.8 / −156.5 |
| HF Softener (defaults) | −156.5 / exact | −95.1 / exact | −168.6 / exact |
| HF Softener (Reso + Soften) | −150.5 / exact | −95.1 / exact | −142.2 / exact |
| Scheps | exact / exact | exact / exact | −113.9 / −168.6 |
| OptoSmooth PR 70 | exact / exact | exact / exact | −180.6 / exact |
| PHAT*SS CLEAN | −144.5 / −144.5 | −150.5 / −150.5 | −144.5 / −144.5 |
| PHAT*SS THICK | −150.5 / exact | −150.5 / exact | −168.6 / −168.6 |
| Saturation Bench, FET Punch | exact / exact | exact / exact | exact / exact |

The floor is −130 dBFS. Three negative tests pin why the run-in is long: ResoTame on
bursts, the HF Softener on gaps, and Scheps on phrased all fail the floor at 2 s.

In Chromium on the gaps material, parallel against continuous: every plugin is exact
except ResoTame (−144.5 dBFS), and no seam shows a step.

The cost is ~7 % on a long region's ~86 s chunks. The whole test suite went from ~170 s
to ~230 s on 4 cores for the two larger materials.

⚠ The preview/apply PRE-ROLL at a region's start is a separate, older mechanism and is
unchanged. The HF Softener's 2 s pre-roll has the same −95 dBFS residue there on gapped
material: equally inaudible, and left alone.

## Plugin Chain — a formal rack, and plugin copies (October 2026)

**What it replaced.** Plugins ran in series in the order their windows were first opened.
There was no way to reorder them, closing a window took its plugin out of the chain, and
committing the chain meant pressing each window's Apply in turn, one undo step per plugin.

**Slots outlive windows; the picker is the only way in.** Opening a plugin from the rail
auditions it. Before the picker existed, "which plugins are in the chain" depended on
which windows happened to be open. Peak Normalize, for example, opened and never joined.

**Two window groups that never share the screen.** Having plugins in the chain and plugins
outside it open side by side made it impossible to tell which Apply did what. The chain
window counts as a plugin window.

**Suspend on the WINDOW, not on the plugin's ON.** Suspending on the audition alone had
two failures. Bypassing a solo plugin to A/B it brought the chain back underneath, so the
"dry" side of the comparison was the chain. And Peak / Loudness Normalize (no live preview)
played over the chain. A solo plugin must preview exactly what its own Apply writes: the
source through it alone. Before this, preview was "chain + plugin" and Apply was "plugin on
the original".

**The master bypass is set on opening a solo plugin and NOT lifted on close** (owner's
call). Coming back by itself put the chain under audio the solo plugin had just changed.

**Apply bypasses the whole chain, not each slot.** Which slots were on is the user's setup.
Clearing each one meant rebuilding it for the next selection.

**Copies.** Each plugin existed once (module-level singleton state). A plugin in the chain
therefore could not be opened and applied on its own: the Effects menu reached its slot,
brought the chain window and had no Apply. Every chainable plugin now has a solo copy and
one chain copy per slot. The copy approach was chosen over "shared settings, solo mode"
(tweaking it solo would change the slot) and over "explain + remove from chain" (it
couldn't be used both ways).

**Disposal.** At first a removed slot's copy was kept and reused, so re-adding a plugin
brought back the removed slot's settings, despite the docs claiming defaults. With any
number of copies, a removed copy has to really end, or its timers and measurements keep
running and its node keeps its place in the EffectChain.

**Owned worker jobs.** PHAT*SS's TAPE makeup and output trim each ran as one pass for the
whole app. A solo PHAT*SS and a chain PHAT*SS, or two in the chain, cancelled each other's
measurement on every knob turn, and neither makeup settled.

**Running-segment measurements, round two (review before the PR).** The first pass covered
the plugins whose measurements are local (alignment, makeup, ceilings, file level, TAPE
makeup). Four slots still read the unprocessed file:
- Soft Clipper's region-following ceiling and AUTO makeup.
- Auto Leveler's VAD clip curve.
- The Clip-Gain De-Esser's detected events.
- VoiceRx's band transfer, which sent a chain slot's bands to the SOLO EQ. That took them
  out of the chain, and opening the solo EQ closed the chain's windows.

All four now take the running segments. VoiceRx transfers to an EQ slot placed straight
after it, so what is heard does not change. Hum Remover keeps its detected frequencies,
since upstream processing does not move hum.

## Plosive Tamer — the De-Esser's plosive detector as its own plugin (October 2026)

The De-Esser carried a T/K/P burst treatment ("Plosives"): a closure, then a sharp
top-band onset, opened a 40 ms window inside which both de-ess stages' thresholds
dropped 6 dB, their depths grew 6 dB and the lisp guard was lifted. Its switch sat in the
panel's `display:none` Soften group and defaulted off, so no shipping render used it. The
owner asked for it to become a standalone plugin and to grow, and for the De-Esser copy
to go.

**Two stages.** A "plosive" on narration is two different defects:
- POP, the P/B air blast on the capsule: a thump below ~150 Hz. Nothing in the app handled
  it apart from the server's advisory flag (`riskAssessment.js`, 50–150 Hz spikes).
- BURST, the T/K/P release: what the De-Esser's detector caught.

**POP detection.** The first idea, the low band standing over the voice band, cuts a deep
voice's held "oo" for its whole length: a low male vowel can put more energy under 120 Hz
than over 240. What a pop has and a vowel lacks is a sudden JUMP in the low band. So a pop
opens only when the low band rises `popRiseDb` within 20 ms and, within 15 ms of that rise,
stands `popRatioDb` over the voice band. It then stays open while the excess holds (−3 dB
hysteresis, at most 250 ms), cut by the excess and capped at Depth. A vowel onset after
silence also jumps, but its voice band arrives with it, so the ratio test spares it.
85/100/120 Hz synthetic voices pass bit-identical at Sensitivity 100.

At Sensitivity 100 (a 5 dB jump) one thump was counted twice: its 45 Hz ripple closed the
pop and reopened it. An 80 ms refractory period after a pop opens fixed that.

**BURST.** The detector moved over constant for constant; Sensitivity 50 is its 12 dB. In
the De-Esser the burst window rode the de-ess cut. Here it drives a dynamic low-pass of its
own, `Depth · window`, above Freq. The voice-led gate that closes the window on a vowel
onset is weaker here: on the ported test the De-Esser's broadband Duck went from −1.2 to
under −0.5 dB, while this top-band cut goes from 5.9 to 3.4 dB, because the onset's noise
sits in the band being cut.

**Gain path.** Both required gains run through `LookaheadLimiter`'s centred min +
triangular smoother (4 ms half-width, 8 ms of constant latency), then an upward-only
release. The cut is therefore fully in place by the sample that needed it. Both cuts use the
`g·x + (1−g)·filter(x)` form: exactly x at g = 1, so the plugin is bit-transparent wherever
nothing is caught. The boxcars' rounding residue is snapped onto exactly 1.

**What was removed from the De-Esser.** The burst tuning, state, detection and the
threshold/depth/guard terms; `bursts` / `plosives` from the kernel, the params, the
composable, the panel's hidden toggle and lamp, the presets (a stored `plosives` is
dropped) and the help. The panel default was off, so every De-Esser render made with the
app's params is unchanged. Kernel-level tests that ran with the kernel's own default
(`bursts: true`) had turned bursts off through `NO_BURSTS`; that tuning is gone, and the
suite passes unchanged without it.

The activity scope keeps its four-slot ring because the Plosive Tamer draws on the same
component; the De-Esser's plosive mark is now always 0. The scope gained a `legend` prop so
each plugin labels its own marks.

All thresholds and both Sensitivity lines are reasoned from synthetic material and have not
been auditioned. The plugin ships dev-gated.

## LA Classic 76 (FET Punch) — feedback detector prototype and ballistics refit (October 2026)

`detector: 'feedforward' | 'feedback'` on the kernel and the bench (`Detector`, FWD / FBK).
**Feed-forward still ships**; the default render is bit-identical to before the switch existed.

**Topology.** The feedback detector reads the cell's output before the FET shaper, Output and
Mix, at the base rate. ⚠ Tapping after the downsampler would put the oversampler's 50 samples
inside the loop against a 20 µs attack. ⚠ Tapping after Output would break auto makeup's
`out = a + b·g` closed form. ⚠ Leaving the shaper out keeps input alignment exact.

**Static curve: unchanged, exactly.** The feedback law is the feed-forward one re-expressed on
output overshoot: `o = x − G(x)` maps to `G(x)`. Each sample is solved in closed form, with no
one-sample delay, from `x − (1 − c)·G(x) = over − (1 − c)·gr`: piecewise across the knee, the
linear segment and all-buttons' quadratic/floor segments. A constant-|x| tone settles to
1e-14 dB of feed-forward on every button, across the knee. ⚠ On a sine the two differ by
≤ 0.15 dB, because the unsmoothed detector ripples inside the cycle and the loop evens it out.
⚠ A `y[n−1]` loop would limit-cycle at attack 7 / 20:1 (coefficient ~0.7 × loop gain ~19).
The implicit solve is stable there (tested).

**Release: unchanged.** Every release probe drops to −50 dBFS, below threshold, where the loop
asks for zero and is open. The FETish seven-dial ladder comes out within 0.49 % in both
topologies, and the depth table at the fitted dial 4.82 reads 4.1 / 4.2 %. `RELEASE_*` carries
over untouched. ⚠ On program material that releases while still above threshold, the feedback
release IS faster (the same ~R× loop speed-up). No capture measures that.

**Attack: refitted** (`npm run fet:fbrefit`, against `FETISH_ATTACK_TABLE`):

| | ladder scale | k | rms |
|---|---|---|---|
| feed-forward (re-run, grid) | ×1.000 | −0.090 | 2.30 % |
| **feedback** | **×4.000** | **−0.095** | **2.30 %** |
| feedback, no depth schedule | ×3.99 | — | 36.5 % |

- ⚠⚠ **The data cannot tell the topologies apart.** t63 is quantised to 6–12 % of the deep rows,
  and both land on the same quanta.
- ⚠ **The loop does not explain the depth dependence by itself**, so the schedule stays, at
  nearly the same slope.
- ⚠ **A golden search stalls on this staircase objective.** The first fitter returned 3.45 %
  for feed-forward at its own shipping constants. It now uses a grid.
- ⚠ **Scales either side of the optimum land on adjacent quanta.** 3.957 and 4.000 both scored
  2.30 % on one run and 6.3 / 2.3 % on the next, after the drive solve moved. The optimum is a
  plateau.

**What feedback changes audibly: attack becomes ratio-dependent.** Settled −12 dBFS square,
Input 70, feedback over feed-forward t63:

| | 4:1 | 8:1 | 12:1 | 20:1 | all |
|---|---|---|---|---|---|
| dial 1 | 1.00 | 0.49 | 0.33 | 0.20 | 0.97 |
| dial 4 | 1.17 | 0.50 | 0.33 | 0.17 | 1.25 |

Feed-forward gives every numbered button the same time. Either reference only measured attack
at 4:1, so ⚠ **nothing says whether the faster high ratios are right**. The cheapest
discriminating capture is `bursts.wav` at 20:1 against 4:1, same Input and same attack dial.

**All-buttons lag: 1.5 under feedback** (`FB_ALL_ATTACK_LAG`), against CLA-76's all/4:1 ratio
of 0.721. ⚠⚠ Feedback brings the "late attack" back, for a structural reason. All-buttons
leaves the knee near 20:1, so its loop is far faster than 4:1's: 0.488 at a lag of 1. This
instrument reads feed-forward at 0.767 at lag 1 (0.95 to match), not the 0.721 recorded with
the full bursts plan, so compare lags within one instrument only. Steps are 0.047, so 1.45–1.55
are indistinguishable.

**Not done.** No preset re-cut (feedback is a bench prototype). Nothing auditioned. CPU: two
closed-form solves per sample on the mono base-rate detector, not benchmarked.

### The topology test: CLA-76 20:1 against 4:1 (October 2026)

Two CLA-76 `bursts.wav` bounces: `cla76_bursts_r4_I3_a1_r3.wav` and
`cla76_bursts_r20_I3_a1_r3.wav`. Same Input (I3), attack dial 1 and release dial 3; only the
ratio button moved. ⚠ They were bounced at **48 kHz**, so they are read with
`npm run fet:ballistics -- --rate 48000` (`fet-ballistics.mjs --fit --rate 48000`). The 4 kHz
probe survives that rate intact, but t63 is read in half-period steps (125 µs), ~9 % of the
20:1 reading. Both bounces end 4–6 s short and carry CLA-76's demo mute grid (20 / 40 / 60 s).
The tool schedules around both.

| | settled GR | attack t63 per hold (0.05 / 0.2 / 1 / 3 s) |
|---|---|---|
| CLA-76 4:1 | 10.91 dB | 4688 / 5438 / 4938 / 4938 µs |
| CLA-76 20:1 | 8.43 dB | 1438 at every hold |

**20:1 over 4:1 = 0.291** (0.26–0.31 across holds). Our kernel, rendered the reference's way
(`r20OverR4` in `fet-feedback-refit.mjs`: one Input, set where 4:1 settles at 10.91 dB, both
buttons through it, the real burst plan at 48 kHz, read by `analyseCapture`):

| | 20:1 / 4:1 |
|---|---|
| **CLA-76** | **0.291** |
| feedback | **0.268** |
| feed-forward | **1.244** |

- ⚠⚠ **Feed-forward gets the sign wrong.** 20:1 settles shallower (the moving threshold), and
  the attack depth schedule makes a shallower reduction attack *slower*.
- **Feedback was calibrated at 4:1 only**, so 0.27 is an out-of-sample prediction, inside the
  reference's own spread across holds.
- **Release does not change the verdict.** With our release slowed to the reference's ~1.75 s
  (it reads 1.44–1.95 s at its "dial 3"), the ratios are 1.244 / 0.256. Bursts sit 17 s apart,
  ~9 time constants, so no reduction carries into the next burst.
- `test/dsp/fetFeedbackDetector.test.js` pins both on a one-burst plan.

**Side findings, not resolved:**

1. **Depth at 20:1 is 1.6 dB off, in both topologies.** At the shared Input we settle at
   10.04 dB (feed-forward) and 10.12 (feedback), against CLA-76's 8.43. The moving threshold
   was fitted on stairs at attack dial 7. At dial 1, CLA-76 separates the buttons by 2.48 dB and
   we separate them by 0.87. Its 4:1 depth also moves with the attack dial: 10.91 here at a1,
   9.66 on the earlier a4 capture at the same I3. Settled depth on a sine depending on the
   attack dial is something our unsmoothed-rectifier detector does differently. Its own
   question; the topology question doesn't depend on it.
2. **CLA-76's release at "dial 3" reads 1.4–1.95 s**, ~15× its dial-4 all-buttons readings
   (77–124 ms) and far past our dial 1 (268–338 ms). Either the release knob was not where the
   name says, or CLA-76's release dial is not ours. Worth confirming before using these files
   for release.
3. **These two DO stretch with exposure at constant depth**: 1774 → 1953 ms (4:1) and
   1444 → 1749 ms (20:1) from the 0.05 s to the 3 s hold, where depth barely moves. The
   depth schedule cannot explain that, unlike the all-buttons capture. It may be a tail at
   this slow release setting. Release-limb finding only.

### Feedback release: open by default, after the owner heard bass distort (October 2026)

**Report:** the FBK detector distorted more than FWD on a bass track at the fastest release.
Measured on the owner's dry bass DI (`AllTape_Bass_dry_v1`, 17.5 s), saturator off, both
topologies matched to 6 dB average reduction. The metric is the gain-modulation product: the
input times the gain minus its 20 ms-smoothed self.

| release 7 | FWD | FBK (release in loop) | FBK − FWD |
|---|---|---|---|
| 4:1, attack 4 / 7 | −14.5 / −14.2 dB | −13.3 / −13.1 | +1.2 / +1.1 |
| 20:1, attack 4 / 7 | −14.0 / −13.7 | −12.6 / −12.6 | +1.4 / +1.1 |

At release 4 the gap is +0.5 dB.

**Cause: the calibration was half-applied.** The attack ladder was slowed ×4 so 4:1 lands on
the documented times. The release was left alone because every release capture drops below
threshold, where the loop is open and FBK equals FWD. A bass cycle's falling half is still
above threshold, though. There the loop sped the release up by ~R×, and the gain recovered
inside each cycle. On a held 55 Hz tone at release 7 the per-cycle gain swing was 1.12 dB (FWD)
against 1.93 dB (FBK) at 4:1, and 1.39 against 2.56 at 20:1. ⚠ This was the opposite of the
prediction made when the prototype was proposed ("less waveform-tracking distortion at the fast
dials"). That held for the attack limb and not for the release.

**Fix: `fbRelease: 'open'`, now the default.** The loop still decides whether the cell is
releasing, but the release runs toward the settled reduction on the documented dial constant,
as feed-forward's does. Results:

- Swing on the held tone is identical to FWD.
- Bass modulation is ±0.0 to +0.3 dB from FWD.
- The FETish attack table reads 2.85 % (2.30 with the loop release: one 125 µs step on one row).
- CLA-76's 20:1/4:1 ratio reads 0.256 (0.268 with the loop release), against 0.291.

`'loop'` stays selectable. ⚠ No capture on either reference measures in-loop release, so the
loop release is neither confirmed nor ruled out. It is only further from the documented times
the plugin is built on.

### The feedback detector SHIPS (October 2026)

Owner's call, after listening: `detector: 'feedback'` is the default, with
`fbRelease: 'open'`. Feed-forward stays on the bench (FWD) and in `FET_LEGACY_PATCH`.

**What the switch changes, on the owner's dry bass DI at Input 60.** The FWD−FBK difference
signal against the output:

| | null depth |
|---|---|
| 4:1, all attacks | −50 to −56 dB |
| all-buttons | −36 to −54 dB |
| any ratio at attack 7 | −44 to −56 dB |
| 8:1 at attack 1–4 | −21 to −34 dB |
| 20:1 at attack 1–4 | −16 to −29 dB |

At 8:1 and 20:1 with slow-to-medium attack, peaks come out 1.2–2.1 dB lower on 8:1 and
2.9–4.2 dB lower on 20:1. Elsewhere the switch is inaudible by construction: 4:1 is the attack
calibration point, the release runs on the documented times and the static curve is exact.

**Presets.** Re-solved on Input against the `AS_CUT_AVG_GR` targets with the shipping kernel.
The dials did not move: they mean the documented times, which feedback keeps, and the faster
attack at 8:1 / 12:1 is the point of the switch, not drift to undo.

| preset | before | after |
|---|---|---|
| vocal-punch | 4.14 dB | unchanged (−0.07 from target) |
| gentle-ride | 3.12 dB | unchanged (−0.12) |
| parallel-thickener | 6.48 dB | unchanged (−0.06) |
| consonant-control | Input 57 → 5.59 dB (+0.13) | **Input 56 → 5.37 dB (−0.09)** |
| all-buttons-in | Input 55 → 9.62 dB vs its as-cut 9.77 (−0.15, at the tolerance) | **Input 56 → 9.85 dB (+0.08)** |

⚠ `npm run fet:recut` could not run here: a shallow clone has no `57e1877`. The test's pinned
as-cut figures carried the target instead, so the dial choice was not re-run. It reads only the
documented constants, which did not change.

**Instruments pinned to feed-forward.** `runKernel` in `fet-ballistics.mjs`, and `measureAt` in
`fet-attack-depth.mjs` and `fet-release-depth.mjs`, now set `detector: 'feedforward'` ahead of
the caller's params. That is the same reason `runKernel` already pins the schedules: every
number in the record was taken on feed-forward, and an instrument that follows the product
default cannot be compared against its own history. Pass `detector: 'feedback'` to measure the
shipping kernel. `fet-feedback-refit.mjs` names both topologies explicitly.
⚠ The static fits (knee law, moving threshold, all-buttons law) were made on feed-forward. On a
constant |x| feedback settles identically to 1e-14 dB; on a sine it settles ≤ 0.15 dB apart
(the unsmoothed detector's in-cycle ripple), so those fits carry over to within that.

Full suite 1813/1813, including chunked-apply seams and preview/apply convergence, which now
run on feedback.

**Review follow-up (Copilot on muhammadatt/wavely-app#177).** The feedback branch test ran a
second implicit solve per sample (`_solveFeedback(over, gr, 0) > gr`). It is the same test as
`grTarget > gr`: F(x) = x − G(x) is strictly increasing, so G(over) > gr ⇔ the loop's ask > gr.
Replaced, and the output did not change: 0 differing samples of 46.2 M across 60 settings on the
owner's bass DI (5 ratios × attack 1/4/7 × release 1/7 × both `fbRelease`).

CPU, 70 s of mono at 20:1, attack 4:

| path | before | after | feed-forward |
|---|---|---|---|
| oversampled (preview / apply) | 552 ms | 499 ms | 531 ms |
| base rate (measurement) | 163 ms (+18 %) | 136 ms | 146 ms |

Feedback is at feed-forward's cost in both paths, within timing noise.

## LA Vintage 2A — sibilance guard on the cell shaper (October 2026)

**Report.** Harmonics on adds warmth that works on vocals almost everywhere, but loud sibilants / HF spikes distort audibly. The owner suspected the pre/de-emphasis.

**Diagnosis (measured, synthetic vowels + 4–10 kHz sibilant bursts at four levels, shipping defaults, percentile auto makeup).** Metric: Harmonics on minus off, energy re the segment, in <1 k / 1–3.5 k / >3.5 k.

- It is the CELL stage: valve off barely moves the sibilant rows; cell off removes most of it.
- It is level-THRESHOLDED: quiet sibilants are clean (−53 dB), loud ones jump to −19 dB at PR 50. The cell's drive is `5·comp·(1 − e^(−GR/τ))` — it only works while compressing — and a loud "s" is what makes the gain reduction.
- Emphasis 85 (+10.2 dB shelf at 2300 Hz) gives a sibilant its FULL boost, so it is driven harder than any vowel.
- The products land mostly BELOW 1 kHz: the quartic is even, and past |u| = 1 its continuations have unequal slopes (1.13 / 0.87), a rectifier on noise. Envelope grit and difference tones sit under the de-emphasis corner, which only cuts above 2.3 kHz, and the "s" has nothing down there to mask them.

PR 70, <1 kHz band, sibilants peaking −11 / −5 / −1 dBFS: shipping −24.6 / −19.3 / −17.8; Emphasis 0 −53.8 / −37.4 / −32.7, vowels unchanged in that synthetic test (−30.4 → −30.3).

**Emphasis 0 was auditioned by the owner and rejected**: it fixes the distortion but takes appreciable warmth with it — on real voice the pair is part of what the cell does to vowels. So the fix is keyed on the material instead.

**Fix: `sibilanceGuard`** (0–100, ships 100). A 2nd-order 4 kHz high-pass on the mono side-chain input; the HF fraction of energy (4 ms mean squares) through a smoothstep 0.25 → 0.6 scales the cell's drive down (1 ms down, 30 ms back). Ratio, so level-independent. Linear path, emphasis, detector and gain reduction untouched. PR 70, same rows: −49.8 / −41.2 / −37.1; vowels −30.4 → −30.9. On /a/, /i/ and an exaggerated bright /i/ (+20 dB formants at 2.8–4.5 kHz) the scale holds at 1.000 (min 0.998). 0 is bit-identical to the previous kernel (max diff 0 at PR 70, base rate, limit 90), and `LA2A_TUBESAT_PATCH` carries 0. Pinned by `test/dsp/la2aSibilanceGuard.test.js`. ⚠ A hard step onset is broadband and briefly reads as top end; real speech onsets do not. ⚠ The valve stage is not guarded. ⚠ Constants reasoned, not auditioned.

## VoxPressor — knob guides and the voice profile, speed and correctness (November 2026)

**The Peaks ring painted all green on a quiet voice.** On a Vocaroo narration (136 s) the voice-touched figure grew ~0.003 dB per dB of drive at the bottom of the Peaks travel. `findDrive`'s all-short step was floored at 0.3 dB/dB, so it crawled 0.17 dB a render, spent the 10-render budget between drive 0.26 and 1.73 of [−3.3, 8], and returned "not reached" for all three edges (→ the whole ring green). Fix: the step grows by doubling the last spacing, never past the secant's own estimate (a plain "at least double" first overrode a good secant in the Body guide: PR 60 → 64 at 0.25 dB/PR asked for 68, doubling went to 72 and cost a render back). The clip now reads green to 54, amber to 72, red above.

**The voice-touched figure is searched on its log** (`findDrive`'s `log` mode): 0.0002 → 0.0015 → 0.028 → 0.58 dB at drive 0.6 / 1.3 / 2.6 / 5.3 on that clip. 9 → 6 renders, same edges within tolerance. In log mode the doubling applies only while there is no slope yet; past it, doubling cost three renders on the red edge.

**When every point is past the goal the search steps down along the secant, or halfway to the bottom with one point**: it went straight to `lo` (the Body guide after a Peaks move rendered PR 38 to find an edge near 59). This moved a cold Peaks-guide search from Peaks 9 onto a different, equally valid answer (4.93 vs 4.75 dB off the peaks against a 4.84 gap, tolerance ±0.1), so the cold-vs-warm test bound became 0.25 of a step, derived from the tolerance.

**The guides are their own worker call** (`measureVoxPressorGuides`). Timed on the clip's 30 s window: a cold measurement 3.3–3.8 s; the guides 2.0–2.3 s more, the Body guide's 5–6 LA-2A renders ~1.8 s of it, the Peaks guide ~0.4 s. Inside the measurement they held a new region's readouts back by all of that, and every Peaks move's by the Body guide's re-solve. ⚠ The first cut dropped a guide result whenever a measurement had started since; `solve` returns before its guides land, so during a drag the throttle's next measurement always had, the rings never moved and every guide solve was thrown away. A result is now kept unless a newer guide request exists or the preview region moved.

**The voice profile is measured once per file version**, on 15 s spread over the whole timeline in 5 blocks (`voiceProfileSpans`), ~0.33 s in Node / ~0.9 s in the browser. It was measured per SELECTION inside the measurement (~1 s of a ~4 s cold one). On the clip: 30 s windows at 0 / 30 / 60 / 90 s read F0 177.7 / 179.0 / 184.7 / 183.5 Hz, the whole file 182.7, the 15 s excerpt 178.0. In the browser, mouse-up to settled figures on a new selection: 5.5 → 2.4 s (first), 7.3 → 5.6–6.1 and 7.1 → 5.4–6.3 s (later ones, which also queue the drag's intermediate measurements). ⚠ It describes the whole file, not the selection: on a two-voice recording AUTO's release follows the file's median F0.

**Cache keys from the RESOLVED profile.** Keyed on the params as passed, a region measured with the profile absent (the panel's first call) and then with it handed back read as different inputs, so the first knob move after a new region re-solved the Body guide from scratch (6 renders, ~1.5 s). `withVoiceProfile` resolves it before any key is built; measured on the clip the first move's guides went from ~1.5 s to 2 ms.

**The caches are kept per copy** (`p.owner`, the copy's window id; the six most recent owners). Module-wide, two VoxPressor copies measuring in turn evicted each other's entries between a measurement and its guides.

**The marketing renderer now measures the profile** as the panel does (`voiceProfileExcerpt`): it passed VOX_DEFAULTS' null, so its takes had no voice corner on the detectors and AUTO at NORMAL. The takes were NOT re-rendered (the shipped clips are placeholders).

---

## Sibilance shape fidelity (December 2026)

`scripts/sibilance-shape.mjs` scores how much a processor changes the SHAPE and TONE of each "s", not just its level. The owner's question: the De-Esser's artifacts (wide band "cutting in and out", split band darkening while it cuts, and "s" sounds flatter and louder at the edges after a compressor) all look like the gain moving INSIDE the "s", which a constant gain per event (clip gain) would not do. Per event, from d(t) = out − in of the > 3 kHz envelope at a 1 ms hop: `wobble` (std of d), `chatter` (d minus its 10 ms average), `ratio` (the "s" envelope's own compression ratio, from the slope of d against the input envelope), `edges` (first / last 20 % of the event minus the middle 60 %; > 0 = onsets and tails lifted against the body), `tilt` / `tiltVar` (the change of dB(4.5–12 k) − dB(2–4.5 k), its mean and its movement over the event) and `prom` (the event against the voice ±300 ms). De-essers are bisected to a matched −4 dB median cut, since doing nothing scores perfectly. Events come from the script's own HF-ratio detector on the dry clip. Clips: the marketing players' seven dry voice takes (MP3; mostly TTS, the De-Esser's two with sibilance lifted by `sib-boost.mjs`).

Pooled medians (De-Esser rows on the 3 clips where every variant reached −4 dB, 136 events; the other four have so little sibilance that the De-Esser cannot reach −4 dB even at Amount 100):

| | wobble | chatter | ratio | edges | tilt | tiltVar | prom |
|---|---|---|---|---|---|---|---|
| De-Esser WIDE | 1.31 | 0.17 | 1.10 | +1.02 | 0.00 | 0.04 | −3.90 |
| De-Esser split 33 (default) | 1.38 | 0.16 | 1.13 | +1.31 | −0.35 | 0.26 | −3.94 |
| De-Esser SPLIT | 1.44 | 0.18 | 1.14 | +1.44 | −0.94 | 0.61 | −3.99 |
| Clip gain (Sibilance Editor fades, inside the event) | 0.56 | 0.38 | 1.05 | +0.34 | 0.00 | 0.08 | −4.00 |
| Clip gain, fades 8 ms outside the event | 0.00 | 0.00 | 1.00 | 0.00 | 0.00 | 0.00 | −4.05 |
| LA Classic 76, 4:1 In 46 (no de-esser) | 0.96 | 0.07 | 1.10 | 0.00 | 0.00 | 0.02 | +2.65 |
| LA Classic 76, 8:1 In 75 | 2.28 | 0.24 | 1.38 | +1.18 | 0.00 | 0.06 | +5.19 |
| LA Classic 76 8:1 → De-Esser 60 / 33 | 3.10 | 0.44 | 1.72 | +3.31 | −0.86 | 0.51 | −0.48 |
| VoxPressor defaults | 1.29 | 0.20 | 1.16 | +1.26 | −0.43 | 0.26 | −1.67 |

Readings: (1) the De-Esser's damage is mostly EDGES (+1.0 to +1.4 dB: the attack and release let the start and end of each "s" through uncut) plus ~1.3 dB of slow gain movement over the event; fast flicker is small (0.16–0.18 dB), so the "cutting in and out" heard in WIDE mode is likely the gain swinging once per "s" with its edges left loud, not millisecond chatter (not auditioned). (2) The split band's darkening is measured: −0.94 dB of tilt that MOVES by 0.61 dB over the event, against 0.04 for WIDE. (3) A compressor makes the "s" stick out (+2.7 / +5.2 dB against the voice) and flatter (ratio 1.38, edges +1.18 at 8:1), and a De-Esser after it COMPOUNDS the shape damage (ratio 1.72, edges +3.31) while fixing the level. (4) Clip gain keeps the shape within the event; with the Sibilance Editor's fades INSIDE the event its first and last few ms ramp (edges +0.34, chatter 0.38). ⚠ The padded row's zeros are partly CIRCULAR: its gain is flat over exactly the frames the metric scores, because the metric and the gain use the same detector, and its fades land on the neighbouring 8 ms, which nothing here scores. A real detector's boundaries will not match the true "s", so this row is a ceiling, not a prediction.

### Event de-esser prototype (December 2026)

`src/audio/dsp/eventDeEsser.js` (`EventDeEsserKernel`, `processEventDeEsserBuffer`; tests `test/dsp/eventDeEsser.test.js`): ONE gain per "s", decided with LOOKAHEAD so the event is a scaled copy of itself. A streaming, causal kernel (a worklet away; not wired to any panel, worklet, registry entry or chain): the signal is delayed `lookaheadMs` (250), an HF-ratio detector on the channel mean (4th-order HP at 4 kHz, on > 0.5, off < 0.35 for 10 ms, ≥ 20 ms, floor voice − 35 dB) finds each event whole, the Sibilance Editor's decision runs on its full-band peak against a slow context follower of the voiced non-sibilant level (seeded from the file's gated RMS), and the gain is flat over the event padded 3 ms, with 5 ms raised-cosine fades OUTSIDE it. WIDE gains the whole signal; SPLIT only above `splitHz` through a 255-tap linear-phase FIR whose complement is exact, so with no event the output is the input delayed, bit for bit (tested). An event longer than the lookahead is committed on its peak so far and held (`forced`). ~250–600× realtime in Node.

Measured with the shape script (its detector is NOT the kernel's, so the result is no longer circular), matched to −4 dB; event rows pooled on the 5 clips it reached −4 dB on (205 events), the De-Esser's on 3 (136):

| | wobble | chatter | ratio | edges | tilt | tiltVar | spill before / after |
|---|---|---|---|---|---|---|---|
| De-Esser WIDE | 1.31 | 0.17 | 1.10 | +1.02 | 0.00 | 0.04 | +0.06 / −1.14 |
| De-Esser SPLIT | 1.44 | 0.18 | 1.14 | +1.44 | −0.94 | 0.61 | +0.08 / −0.17 |
| Event WIDE, 250 ms | 0.00 | 0.00 | 1.00 | 0.00 | 0.00 | 0.00 | −0.09 / −0.43 |
| Event SPLIT 2.5 kHz | 0.02 | 0.01 | 1.00 | 0.01 | −0.22 | 0.30 | −0.03 / −0.06 |
| Event WIDE, 100 ms | 0.00 | 0.00 | 1.00 | 0.00 | 0.00 | 0.00 | −0.09 / −0.42 |
| LA Classic 76 8:1 alone | 2.28 | 0.24 | 1.38 | +1.18 | 0.00 | 0.06 | — |
| LA Classic 76 8:1 → De-Esser | 3.10 | 0.44 | 1.72 | +3.31 | −0.86 | 0.51 | — |
| LA Classic 76 8:1 → Event WIDE | 2.32 | 0.28 | 1.41 | +1.44 | 0.00 | 0.07 | — |

`spill` (new): full-band gain on the 30 ms either side of the event, frames of no other event. At −6 dB on the female narration the gap widens: De-Esser WIDE edges +1.86 / ratio 1.19, SPLIT tilt −1.62 moving 1.00; event 0 / 1.00 and SPLIT −0.60 / 0.63. Readings: (1) inside the "s" the event de-esser does what it set out to — the shape is kept, on a detector the measurement does not share. (2) Its cost is next door: WIDE's fades and 3 ms pad take ~0.4 dB off the 30 ms after an "s" (the De-Esser's release takes 1.1), SPLIT almost nothing. (3) Its SPLIT `tiltVar` is not 0 because the measurement's lower band (2–4.5 kHz) straddles the 2.5 kHz crossover, so the band balance follows how much of the "s" lies below 2.5 kHz frame to frame; above the crossover the "s" is a scaled copy. (4) After a compressor it ADDS NOTHING to the shape damage (ratio 1.38 → 1.41, edges 1.18 → 1.44, against 1.72 / 3.31 for the De-Esser), but it cannot UNDO what the compressor did: that still needs the compressor to hold its gain through an "s", or a reference restore. (5) Event lengths on the clips: median 63–122 ms, 90th percentile 118–191, longest 239; at 250 ms of lookahead one event in ~250 is forced, at 100 ms ~10–40 % — and a forced event keeps its shape (wobble 0 either way), only its cut is decided on part of its peak. NOT AUDITIONED. Renders to listen to: `node scripts/sibilance-shape.mjs --target 6 --clip <file> --only identity,wide,split,event,eventSplit --write <dir>`.

## De-Esser EVENT mode (December 2026)

The event prototype is wired into the De-Esser as `mode: 'event'`. DYNAMIC stays the default.
- **Kernel** (`src/audio/dsp/eventDeEsser.js`): `EventDeEsserKernel` with live `setParams`; a worklet (`eventDeEsserProcessor.js`) posting the cut and scope ~30×/s; the chunk renderer `eventDeEsser`.
- **Defaults from the sweep:** Threshold 6 dB / Amount 60 % gives a median cut of −2.7 to −5.3 dB on the sibilant clips and ~0 on ordinary ones.
- **Guard:** the panel's Guard maps to the kernel floor (0 = off). It rarely engages at these settings.
- **Voice level:** −20 dBFS nominal plus the file's `levelOffset`.
- **Chain:** in EVENT the base softener keeps only Air (Duck and EQ forced to 0 in `toKernelParams`); the EVENT stage runs straight after it, before Reso and Soften.
- **Auto Air:** it measures through the EVENT stage too (`measureTopLossDb`'s `eventParams`).
- **Chunked apply:** it stitches to the floor on all three materials (`chunkStitch.js`: EVENT, and EVENT + split + Soften).
- **Marketing renderer:** mirrors the apply path.

Known gaps:
- Preview is 200 ms late and a bypass toggle jumps in time, because EffectChain compensates no latency.
- The detector has no voicing check, so a bright vowel onset can register as an S.
- NOT AUDITIONED.

### EVENT Amount matched to DYNAMIC (December 2026)

The owner heard DYNAMIC cut much deeper than EVENT at the same Amount. The sweep confirmed it:
- **Command:** `node scripts/sibilance-shape.mjs --amount-sweep 20,40,60,80,100`, median per-"s" cut, Air off.
- **At Amount 60:** EVENT −2.9 / −5.3 / −3.6 dB against DYNAMIC's −6.5 / −7.5 / −5.6 on the female narration, male and audiobook clips.

Why: DYNAMIC's Amount raises the ratio, lowers the threshold and deepens the cut together. EVENT's raised only the ratio, against a fixed 6 dB threshold.

The fit (`--fit-event`, gains × drops × drop shape):
- **Installed law:** ratio = Amount/100 as before; threshold = knob − 6·(Amount/100)^0.35.
- **Result:** 1.0 dB rms against DYNAMIC (split 33) over Amount 20–100, against 1.5–3.6 dB before.
- **Alternatives:** steeper ratio gains or larger drops scored within 0.1 dB of it.
- **Top of the knob:** every law levels off at the same −7.5 / −11.7 / −6.4 dB on the three clips, where the lisp guard (100) caps the cut.

Left:
- **Male clip:** EVENT still cuts ~2 dB deeper than DYNAMIC at Amount 80–100.
- **Quiet male audiobook clip:** EVENT does not cut its "s" at any law tried. Its "s" never stands above the voice around it, so EVENT never counts it as an "s"; DYNAMIC takes 0.6–1.5 dB off them.


### EVENT Threshold knob removed (December 2026)

- **Owner's call:** both modes should be Amount-only. DYNAMIC's Amount macro already lowers its threshold (−28 → −44 dBFS with the file's level offset), and EVENT's Amount now lowers its own by up to 6 dB, so a separate EVENT Threshold knob only made the two modes behave differently.
- **Change:** the knob and its help entry are gone; `eventThreshold` stays a param at 6 dB over the context, out of presets and the per-file settings. The kernel is unchanged, so renders at the default are identical.
- **Difference that remains:** DYNAMIC's threshold is an absolute line per file; EVENT's is relative to the speech just before each S. A quiet S that never stands above the voice around it (the quiet male audiobook clip) is still cut by DYNAMIC and not by EVENT.


### EVENT guard matched to DYNAMIC (December 2026)

The owner asked why EVENT missed the quieter S sounds that DYNAMIC catches. Lowering EVENT's internal threshold did not help: on the quiet male audiobook clip at Amount 80, threshold 6 → 0 dB still cut only 15 of 33 S sounds, because the lisp guard held the rest to 0.
- **Old guard:** the event's full-band RMS against the context + floor. A quiet narrator's S sits more than 10 dB under the speech, so the guard always allowed 0. DYNAMIC's guard reads its HF detector against the held 200 Hz–3 kHz voice level instead, and still took 0.6–1.5 dB.
- **New guard:** EVENT runs a detect-only `DeEsserKernel` on the same input (`detectOnly`, `guardTap` — the DYNAMIC kernel writes `hfDb − voiceDb − floor` per sample, and skips its audio path; unset, the kernel is unchanged). The one gain per S is capped at a statistic of that allowance over the S.
- **Statistic** (median per-S cut, Amount sweep, 7 clips): the MAXIMUM over-cut (quiet clips −1.9 to −3.1 dB at Amount 100 where DYNAMIC takes 0.5–1.5; the sibilant clips 2–2.5 dB too deep); the plain MEAN and the energy-weighted mean held the quiet clips at 0; the allowance at the event's loudest sample held them at 0 too. The MEAN OF THE ALLOWANCE CLAMPED AT 0 tracks DYNAMIC on all seven: at Amount 60, −5.9 / −8.1 / −0.5 / −5.9 / −0.6 / −0.4 dB against −6.5 / −7.5 / −0.6 / −5.6 / −1.2 / −0.5 (narration, male, podcast, audiobook, quiet male, podcast female; the LA Classic 76 narration clip is 0 in both). Installed.
- **Amount law refit** (`--fit-event`, gain 1, drops 3 / 6 / 9, shapes 0.2 / 0.35 / 0.6): the installed law (drop 6, shape 0.35) scores 0.57 dB rms against DYNAMIC, from 1.0 under the old guard; the best point (shape 0.2) 0.52. Kept, so no knob moves.
- **Left:** EVENT still cuts ~1 dB deeper on the male clip at Amount 80–100, ~0.5 dB lighter on the quiet male clip below Amount 80, and 0.6 dB deeper on the quiet female podcast clip at 100. Not auditioned.


### De-Esser ADVANCED Sensitivity (December 2026)

- **Owner's request:** a way to set the threshold by hand, without giving back the Amount-only panel both modes now share.
- **Built as an offset, not a threshold:** Amount already moves the threshold in both modes, and the modes measure it against different things (DYNAMIC a line per file, EVENT the speech just before each S), so one absolute number could not mean the same in both. Sensitivity (±12 dB, reasoned) is dB on whatever Amount sets: DYNAMIC lowers both macro thresholds (EQ and Duck) in the kernel (`sensitivityDb`); EVENT subtracts it from `thresholdDb`. Neither touches the voiced floor, Module C's reference or the lisp guard.
- **Behind a toggle:** the knob acts only while the ADVANCED pill is lit (`sensitivityDbOf`); off, it is dimmed and the render is what ships, bit for bit, whatever it reads (`test/dsp/deEsserSensitivity.test.js`, both modes). Presets carry `advanced` / `sensitivity`; an older preset reads as off / 0.
- **Panel:** its own group after the Lisp Guard, a bipolar arc knob with the pill under it as AUTO sits under HF Restore; the 820 px window still fits (measured, no overflow). Help entries added; the help screenshots have not been re-shot, so the tour has no hotspot for the two new controls yet.
- Not auditioned.


## De-Esser modes renamed SMOOTH / CLASSIC, SMOOTH ships (December 2026)

Owner: "Dynamic/Event is probably descriptive of the DSP, not too descriptive from a user perspective". Chosen: SMOOTH (EVENT, one gain per S) / CLASSIC (DYNAMIC), SMOOTH first and the default. Display only: the param ids `dynamic` / `event` stay so presets, saved chains, share links and per-file settings keep working. `DE_ESSER_DEFAULTS.mode` is now `'event'`; the preset normalizer reads a missing `mode` as `'dynamic'` explicitly (a preset saved before EVENT existed is a CLASSIC patch, not the new default). The marketing page's two samples pin `mode: 'dynamic'`, since their published takes were rendered in it and their `?try=` links write those settings. Help shots not re-taken.
⚠ Changing the default caught one real dependency: VoxPressor's De-ess stage builds its de-esser params from `DE_ESSER_DEFAULTS`, and EVENT's softener params zero the Duck and EQ (the EVENT stage does the cutting, and VoxPressor runs none), so its De-ess knob would have done nothing. It now pins `mode: 'dynamic'`, with a test. Tests that exercise the CLASSIC path through the defaults (chunk stitching's "De-Esser, defaults" / Soften / Reso entries, the Sensitivity test) pin it too.

## De-Esser faceplate redesign (December 2026)

Owner's design canvas "De-Esser faceplate redesign" (board "De-Esser — redesign",
1200 × 926) built into `DeEsserModal.vue` at 1080 px, same controls, same bindings:

- DISPLAY row: the band strip fills it (211 px, frequency labels inside the well,
  band tint 7 %, the LIVE / MONITOR pair replaced by ONE MONITOR pill with a lamp;
  while it is lit the strip dims outside the band), beside IN / GR / OUT. IN and OUT
  are the modula LevelMeter; GR is drawn in the panel to the meters' measure
  (readout well, bar from the clip lamp's row to the ladder's foot, caption), cyan
  from the top, full at 24 dB, on its own fast hold (150 ms, 30 dB/s).
- 01 DETECT: the de-ess lamp, Sensitivity (108 px arc, bipolar) with an AUTO pill —
  AUTO is ADVANCED inverted, the knob dims and reads AUTO —, LOW / HIGH readouts.
- 02 REDUCE: CLASSIC | SMOOTH in the header (CLASSIC first, as drawn; SMOOTH stays
  the default), Amount as a 150 px ticks knob, Lisp Guard, BAND FOCUS (the Split).
- 03 RESTORE: HF Restore + AUTO, HF LOST (`hfAirLossDb`) and HF RESTORE (`hfAir`) — first shipped as AIR LOST / ADDED BACK; renamed so the labels fit one line. ⚠ The loss bar was always EMPTY: `measureTopLossDb` returns a NEGATIVE dB (a cut) and the bar and readout took a positive one, and the loss was measured only with AUTO on. Now negated in the panel, and `scheduleAutoAir` measures whenever the preview runs; with AUTO off it updates the readout and never the knob (`autoOwnerSeq`, bumped when the knob is taken back)
- The CLASSIC / SMOOTH selector is ModulaSegmented's new `flat` variant (the reference's: 28 px, 86 px-wide options at 11 px in a #1a1c20 tray, the lit option a flat #2f3844 fill), also shown in the Modula Kit gallery; the raised `inline` cap stays the kit's default
- SMOOTH moved to the LEFT of the selector (it is the default). The window went 1080 → 974 px: the sections are fixed at 288 / 338 / 288 (`SIDE_SEC_W`, `REDUCE_SEC_W` from the 150 px Amount + a 140 px Band Focus, `FOCUS_W`), the outer ones set by the HF LOST / HF RESTORE bars, the narrowest that keeps every label on one line
  bars on one scale (2 × AIR_MAKEUP_MAX_DB, since AUTO puts back half the loss).
- Timeline: REDUCTION total, a well with the SMOOTH cut and +200 ms (CLASSIC: DUCK /
  EQ) and SOFT, a Reduced / Guarded key; the scope shades cyan and its canvas key is
  off (`legend` all null — `drawLegend` now returns with no entries).

Not built from the design: its fake per-event lanes and the CLASSIC GR curve over the
waveform (the scope already shades by depth); Soften, which the design leaves out,
stays off the panel as before. The help screenshots are stale until
`npm run help:shots -- de-esser` is re-run with the owner's clips.


**De-Esser faceplate, December 2026 (owner):** the band strip's single MONITOR pill went back to the previous LIVE / MONITOR switch (MONITOR still dims outside the band), and the Sensitivity, Amount and HF Restore knobs no longer print a value under them — their drag tips show it (typing a value went with the printed value).

**De-Esser MONITOR cues (December 2026, owner):** switching to MONITOR now changes the display, not only the switch: the well takes a cyan outline and glow, the band brightens, the spectrum inside it is drawn cyan (`DeEsserSpectrum`'s new `highlight`), and the OUT meter is relabelled DET in cyan (LevelMeter's new `labelColor`, vertical Modula caption only; its default is the old colour, so every other meter is unchanged). A text label and a blinking lamp were offered and not built.

## De-Esser: Sensitivity's AUTO works like HF Restore's (December 2026)

Owner: clicking AUTO behaved differently on the two knobs. HF Restore's knob was always live and turning it dropped AUTO; Sensitivity's knob was dimmed, disabled and read "AUTO" until the pill was turned off. Now Sensitivity matches: while AUTO is lit the knob is live and reads the offset in effect (0 dB); turning it (or double-clicking) turns ADVANCED on and the value becomes the offset (`turnSensitivity` in `useDeEsser.js`). Lighting AUTO again goes back to the threshold Amount sets. Preset loads still use `syncAdvanced` / `syncSensitivity`, which never flip each other, so a preset saved with AUTO lit and a non-zero stored Sensitivity loads with AUTO lit.

## De-Esser: compact DETECT and RESTORE (December 2026)

Owner asked how to make the two side sections more compact, then for all four suggestions, keeping a compact LOW / HIGH readout ("helpful to keep all the detector details in one box, even if somewhat redundant"):
1. Both AUTO pills moved into their section headers (a smaller pill, `is-small`).
2. Sensitivity and HF Restore knobs 108 → 84 px (`SIDE_KNOB`).
3. DETECT's two LOW / HIGH wells became one split well (cyan, "4.00 kHz | OFF") with LOW / HIGH captions under each half. The `detect-low` / `detect-high` help shots stay on the display's handles.
4. RESTORE's two bars became one: LOST (cyan) with BACK (amber) drawn over it on the same 12 dB scale, figures on one line above.
Side sections 288 → 190 px, window 974 → 778 px; height unchanged (REDUCE sets it). Help screenshots for the De-Esser need re-shooting.

## De-Esser: S over threshold — 01 DETECT becomes the display (December 2026)

Owner: "show how far each S goes past the threshold and allow the user to visually adjust", keeping 778 px. A draggable horizontal line on the spectrum was raised and dropped: the threshold is not a level on that picture (it follows the file's gated RMS, and in CLASSIC the adaptive voice-relative threshold), and the spectrum is an average, so a line there would claim a comparison the detector never makes.

Instead each kernel now REPORTS every S (`takeS`, flat triples over / cut / held, ≤ 32 per post):
- EVENT (`dsp/eventDeEsser.js`): at `_commit`, `over = excess − sensitivityDb` (the kernel now receives `sensitivityDb`, information only — its threshold already carries it), released once the S has played (`at ≤ n − D`), so the dot appears as it is heard.
- DYNAMIC (`DeEsserKernel`): a RUN while `hfDb − (min(tEff, tDuck) + sens)` is above −15 dB and the voicing weight < 0.5; it keeps the max over, the max cut (shelf + broadband) and the max guard-held, closes after 20 ms below, and is reported if ≥ 10 ms. `over` adds the Sensitivity back, so both modes read on the axis of the threshold Amount sets.

Measured on the two marketing narration clips (male / narration, defaults): CLASSIC 77 / 77 S's, over −12 to +26 dB; SMOOTH 52 / 59, −10 to +20; the readings are identical at Sensitivity 0 and +6 (only the cut moves). Axis −15 to +25 dB.

Panel: `DeEsserSMeter.vue` (150 × 152), a stem per S from the amber line (= −Sensitivity) to its reading, newest right, cyan above the line, grey below, white ring where the guard held ≥ 1 dB, fading with age; drag / arrow keys move the line (`turnSensitivity`, so AUTO drops), double-click restores AUTO. The wrapper keeps the last 24 (`getSEvents`, a seq counter; cleared on a mode change and on clearScope; frozen with the scope while stopped), the composable copies them into `hfSEvents` when the seq moves. The display row is now the framed 01 DETECT section (lamp, BAND readout, Sensitivity figure, AUTO in its header), the old DETECT panel and its knob are gone, and REDUCE (382 px, Band Focus 180) and RESTORE (the rest) are 02 / 03. Tests: `deEsserSensitivity.test.js` — three S's reported once each in both modes, in level order, the ones over the line cut, readings unmoved by Sensitivity. Help screenshots not re-shot (the owner's clips are not in this sandbox). Not auditioned.

## De-Esser: the threshold over the band (December 2026)

The S-over-threshold stem meter above lasted one round. The owner: "The Sens display is difficult to interpret." It had four problems:
- The line's sign ran backwards: down was more sensitive.
- Nothing on the meter was labelled.
- The stems flipped direction at the line.
- It sat beside the frequency strip as a second display of the same detector.

The owner then pointed at Weiss DeEss and the Oxford SuprEsser. Both draw the threshold over the frequency range on one display. That design replaced the stem meter (`DeEsserThresholdOverlay.vue`, inside `DeEsserBandStrip`, over the shaded detect band):

- **The band-level bar** is the detector's own reading, the value the cut decision compares, posted by both kernels as `det: { lvl, thr, sib }`:
  - DYNAMIC: the HF-band peak follower `hfDb` at its loudest since the last post, against the live `tLow`, which includes Sensitivity and the adaptive voice lift.
  - EVENT: the event's full-band peak against `context + thresholdDb`. The decision is made D (200 ms) ahead of the output, so the reading is queued and released at `tOut` to line up with what is heard. Within a post, an S outranks a louder non-S, and `sib` says whether the HF-ratio detector counted it as an S. So in SMOOTH a loud vowel can stand over the line and stay grey: it is not a candidate.
  - Display: held 160 ms, then falling at 40 dB/s; cyan when an S crosses the line.
- **The threshold line** is amber and live: it moves with Sensitivity, and in CLASSIC also with the voice. A drag is RELATIVE (from wherever the line is, 0.5 dB steps, 0.1 with Shift), so pressing anywhere over the band never makes it jump; arrow keys move it too. Double-click or Delete returns to AUTO. The header reads `THRESHOLD AUTO`, or the offset with up as positive (= −Sensitivity), fixing the backwards sign.
- **The ticks** are the last 24 S's from `takeS`. Its reports are now quads `[over, cut, held, lvl]`, where `lvl` is the S's peak on the display axis. Newest is on the right. A tick is cyan if the S was cut and grey if not, ringed white where the guard held, and fades with age.

**Axis.** dB relative to the threshold Amount sets, Sensitivity not counted (DYNAMIC: `min(eqThr, duckThr) + levelOffset`; EVENT: `voice + thresholdDb + sensitivityDb`). So the readings never move when the line does. Range −36 to +30. On the narration marketing clip (`det.mjs`, scratch):

| Mode | Bar 5 / 50 / 95 % / max | Line | S ticks, median / max |
|---|---|---|---|
| DYNAMIC | −53 / −4 / +20 / +28 | 0 to +4.7 (voice lift) | +14.5 / +28 |
| EVENT | −55 / +4.5 / +13.5 / +19.7 | −4.7 to +7.1 (context) | +9.4 / +19.7 |

**Why this answers the earlier objection** to a threshold over the spectrum: the line is compared with the DETECTOR'S READING, drawn as the bar, not with the averaged spectrum, which stays behind as context only.

Tests (`deEsserSensitivity.test.js`), in both modes:
- `lvl` rises S by S and does not move with Sensitivity.
- The reading crosses the line on an S and sits under it elsewhere.
- Sensitivity +6 moves the median line −6 dB (±1) and leaves the reading alone (< 0.5 dB).

Not auditioned. The help screenshots are stale (the owner's shot clips are not in this checkout).

### Follow-up: ticks removed, window resizable (December 2026)

The owner found the recent-S ticks busy and hard to read. They also asked whether shading the waveform where the de-esser acts would make more sense. It would, and the REDUCTION timeline under the controls already does this: the output waveform is shaded full height wherever a cut was made, with a white bar where the guard held, frozen while stopped. So the ticks repeated what the timeline shows, in a harder form, and were removed: the overlay, the composable's `hfSEvents` and the wrapper's ring are gone. The kernels' `takeS` reports remain (tested) but nothing on the panel reads them now. The over-the-band display is now just the bar and the threshold line.

The window is now `resizable`, like the Soft Clipper, Reso Tame and EQ:
- Width flows into the strip and RESTORE, both `1fr` columns.
- The drag's extra height is split evenly. Half goes to the display row: the strip, the IN / OUT ladders and the GR well grow together so they stay level. The other half goes to the reduction timeline.

### Follow-up: the cut shaded on the spectrum, the bar's cyan flash removed (December 2026)

The owner asked for the DETECT display to shade, per frequency, where the
de-esser cuts, and then for the band to stop blinking: the bar turned cyan
(and filled the band at 30 %) on every S, which repeated the GR meter and the
DETECT lamp. The bar is now a grey top edge only, brighter while SMOOTH's
detector calls the sound an S, and never recoloured.

The cut is drawn from two spectrum taps: the input's (now read through a delay
equal to the post-stage latency — EVENT's 200 ms, Soften's 3 ms — so it lines
up with the output) and the output's. Per log cell, cut = in − out, shaded from
the input trace down. Cuts under 2 dB are dropped (the two analysers disagree
by ~1 dB on unchanged audio; 1.2 dB showed a speckle across the voice band),
each cell holds its peak 300 ms then falls 30 dB/s, and cells within 8 dB of
the display floor are skipped. While MONITOR or DELTA the output is not the
processed audio, so no cut is drawn. Measured in the browser on narration:
peak cut per frame 0–12 dB, S's 4–9 dB. A first build read 0 everywhere —
`createLogMapper().map` fills one buffer it owns, so the input's values were
overwritten by the output's; the input is now copied first.

### Follow-up: HF Lost and HF Restore as two bars; REDUCE wider (December 2026)

Owner: the one RESTORE bar (HF Restore's BACK drawn in amber over the cyan
LOST) becomes two stacked bars, HF LOST over HF RESTORE, on the same 12 dB
scale with their readouts. RESTORE is now a fixed 220 px and REDUCE takes the
rest of the row (it was 382 px against RESTORE's ~340, so the two read as
equal); REDUCE's controls are spread evenly and Band Focus grows to 200 px. A
wider window now widens REDUCE, not RESTORE.

### Follow-up: the cut shading only while it cuts (December 2026)

Owner: the shading should show only when an S is being cut. It was drawn
wherever in − out passed 2 dB, so analyser mismatch and a 300 ms hold + 30
dB/s fall kept it up between S's. It now GROWS only while the plugin's
reduction (the GR meter's value) is ≥ 1 dB, with a 150 ms grace for the
analysers' ~93 ms window, and each cell holds 100 ms then falls 60 dB/s.
Measured on narration over 400 frames: shaded frames 255 → 184 against 173
frames with reduction; what is left is that grace and the fade.

### Follow-up: REDUCE re-laid on a grid (December 2026)

Owner: the REDUCE controls' alignment felt odd — Amount on its own beside a
column of Lisp Guard over Band Focus, spread with space-evenly, so no caption,
centre or edge lined up with anything. Now Amount and Lisp Guard sit on one
row with their captions on one line (bottom-aligned), and Band Focus runs under
them at the same 320 px, its ends under the two knobs' outer edges. Lisp Guard
no longer prints its value under the caption (the drag tip shows it, as Amount
and HF Restore already did), so the two captions can share a line. The panel is
~60 px taller.

### Follow-up: S over the threshold shown on the bar (December 2026)

Owner: the cut shading shows the cut, not where an S triggers the detector,
and the grey level line read as a second threshold. The band level is a bar
again (a quiet grey fill), and its part ABOVE the amber threshold is coral:
an S crossing the line pokes through it by as much as it is over. A dashed
peak marker holds the last S for 1.5 s with its offset from the threshold
(+ over, − under), so a short S stays readable after the bar falls.

Only readings the detector calls an S move the bar and the marker. In SMOOTH
the reading is the full-band peak and vowels — never judged — sat over the line
most of the time (narration, one preview: 212 posts, 161 over the line, 72
S's, 51 of them over); drawn, the bar stayed above the line through every
vowel. CLASSIC's detector reports every sample as judged, so all count. The
cut shading on the spectrum stays: crossing (the bar) and cut (the shading)
are now two separate pictures.

### De-Esser: REDUCE / RESTORE split 7 : 3 (December 2026)

Owner: split the two sections by a fixed ratio instead of fixing RESTORE at 220 px and giving REDUCE every extra pixel of a widened window. The grid is now `minmax(0, 7fr) minmax(0, 3fr)`. Measured at the default 778 px it renders 514 / 220 px, the same as the fixed layout, so only a resized window looks different.

### De-Esser: the spectrum lights what triggered, not what was cut (December 2026)

Owner: the cyan cut shading spread across the whole width whenever the broadband Duck acted. That shows where the cut lands, and the owner wanted to see what triggers the detector. Now, while the reduction is ≥ 1 dB, `DeEsserSpectrum` fills the input spectrum in cyan between the detector's LOW and HIGH (`triggerFn` / `triggerBand`). The light holds 150 ms for the analyser's window, then fades over 250 ms so a run of S's reads steady. It is not drawn under MONITOR, which already paints that band.

The in − out cut shading is gone, and so is the output spectrum tap that fed it (`getOutputSpectrum` in the effect and the composable). The input's latency delay stays, so the light lines up with the S being heard.

## De-Esser: the threshold drawn on the spectrum (December 2026)

Owner: "shade the spectrum curve above the threshold line … show the threshold in relation to the spectrum so the user can see where to set the threshold." The band-level bar (on the detector's own axis, coral above the line, dashed peak marker) is gone; `DeEsserSpectrum` now draws the line on the spectrum, and `DeEsserThresholdOverlay` is only the drag layer.

- The detector's level is not on the spectrum's per-bin dB scale, so the line is CALIBRATED: on each S post within 15 dB of the threshold, (held band peak) − (held detector level), clamped ±6 dB per step, EMA 0.9 s. On narration at the defaults the raw pairs cluster at −47 to −52 dB, with the first post of each S reading ~10 dB low (the analyser lags), hence holding both sides; the held calibration settled at −50 to −51.7.
- First try shaded the LIVE spectrum above the line: in most frames the detector fired (cyan) while the jagged live trace sat under the line. A per-cell peak-held trace (60 dB/s fall, the same held values the line is calibrated on) pokes through on the frames where it fires.
- The dashed peak marker went: placed at the detector's figure (+9 to +18 dB over), it floated well above where the spectrum pokes, since the calibration is a median and the scales do not match in slope. The figure stays as a LAST S label by the line.

## De-Esser: the DETECTOR view (December 2026)

Owner, after the threshold on the spectrum: show the line the threshold is ACTUALLY compared against, merge the spectrum and the reduction timeline into the top display behind a toggle, and set the threshold from the time view. Drawing the line over the existing output waveform was considered and rejected: that waveform is full band and after the cut, so a loud vowel stands taller than the S the detector heard and a cut S looks short.

- 01 DETECT's well has a SPECTRUM / DETECTOR switch, DETECTOR first. SPECTRUM is the band strip as before, with the cyan trigger light, minus everything the previous entry added (the spectrum file is back to its state before it). DETECTOR (`DeEsserDetectorView.vue`) draws `det.lvl` as mirrored bars, one per kernel meter post (30 Hz in both kernels), with `det.thr` per column as the amber line, coral where a bar is over it, the scope ring's cut / guard as cyan wash / white bar underneath, LAST S by the line. In SMOOTH non-S posts are dim.
- Each column keeps the Sensitivity it was recorded at and draws its line at `thr + sensRecorded − sensNow`. Both kernels' `thr` already carries −Sensitivity and their axis (`detRefDb`) does not, so this is exact: a drag moves the line over history, even stopped, and the coral answers "what would this catch".
- CLASSIC posts with nothing heard (`detMax` −∞) report `detLastThr`, which can be from before a change: the first CLASSIC screenshot after switching modes drew the line at the view's edge for half a second. Silent posts now store NaN and the line is carried across; the view also clears on a mode switch.
- The bottom REDUCTION timeline is gone; its readout sits under the well, with an Over / Reduced / Guarded key in DETECTOR. SOFT shows only when a preset turns Soften on (it read a permanent OFF and crowded the key). All resize height now goes to the display row.
- Help: the timeline's entry is replaced by a DETECTOR view entry (shot `detector-view`, not yet captured) and a SPECTRUM / DETECTOR entry (shot `view`); the stale `scope` crop is deleted. The page's panel picture and tour boxes predate the redesign and need `npm run help:shots -- de-esser`.

### Detector view: continuous envelope (December 2026)

Owner asked for a waveform look rather than discrete bars. The detector's level is now one mirrored envelope through the posts' centres (a silent post pinches it to the centre line), filled dim and lit by clipping to the S runs (each post owns the span halfway to its neighbours); coral is the same envelope clipped to S runs AND the region beyond the per-column threshold line. The cut wash and the guard bar use the same midpoint spans, their edges rounded to the same pixel on both sides — floor/ceil overlapped neighbours and the doubled alpha showed as seams. Data (`deEsserDetectorView.js`) unchanged.

### Detector view: cut wash removed (December 2026)

Owner: the cyan shading where the de-esser cut was redundant with the coral (which marks an S over the line). Removed, with "Reduced" from the key; the white lisp-guard bar stays. What is lost: after a threshold drag the coral shows what the NEW line would catch while the wash showed what the OLD one did, and the wash's strength showed the cut's depth (the GR meter and the REDUCTION readout still do). The ring still records `cut` (tested) in case it comes back.

### Detector display: FREQ / THRESHOLD labels (December 2026)

Owner: the SPECTRUM / DETECTOR switch reads FREQ / THRESHOLD (named for what each view sets); ids stay `spectrum` / `detector`. LIVE / MONITOR moved to the well's top right and shows only in FREQ, since MONITOR is for checking the band. Choosing THRESHOLD while monitoring turns MONITOR off — otherwise the audio would keep playing the detector band with no visible switch to undo it.

## De-Esser: DETECT lamp removed (December 2026)

Owner: in the current layout the lamp beside the DETECT title is no longer needed. The GR bar beside the display holds each S for a moment, the FREQ view lights the detector's band cyan while it triggers, and the THRESHOLD view turns the envelope coral over the line, so the lamp said the same thing a fourth time. Removed from the panel (with its held reading and `lampStyle`), the help page's "DETECT lamp" entry, the marketing tour hotspot and the `deess-lamp` screenshot.

## De-Esser: header figure renamed to Sensitivity (December 2026)

Owner: the DETECT header's "THRESHOLD −12.0 dB" was really the Sensitivity offset with its sign flipped (the line's offset from the threshold Amount sets), and with AUTO lit it read the word AUTO. It now reads SENSITIVITY with Sensitivity's own value and sign (+ = the line lower, catching more S sounds), and under AUTO shows 0.0 dB, so it is visible that AUTO is no offset. The threshold itself is still not printed: it is file-relative in CLASSIC and follows the voice in SMOOTH. The line's own label in the THRESHOLD view drops its figure (it read THRESHOLD −12.0 dB beside SENSITIVITY +12.0 dB, the same value with the opposite sign), and the drag layer's screen-reader value now reads Sensitivity.

## De-Esser: REDUCTION waveform back, threshold on a THR meter (December 2026)

Owner: the THRESHOLD view (the detector's level scrolling in time, mirrored, with the threshold line over it) was accurate but an unfamiliar picture; the waveform is what users know, and what FabFilter Pro-DS shows as its main display. Pro-DS keeps the threshold out of the waveform, on a slider beside a detector meter, so the threshold moved to a meter here too.

- The display row's well switches REDUCTION / FREQ (REDUCTION opens). REDUCTION is the activity scope again (`DeEsserScope.vue`): the output waveform around a centred playhead, shaded cyan where it de-essed, the guard as a white bar; the key under the well reads De-essed / Guarded.
- A THR meter (`DeEsserDetMeter.vue`, `audio/deEsserDetMeter.js`) sits between IN and GR. Each detector post `{ lvl, thr, sib }` reads as `lvl − thr − sensitivityAtPost`: dB re the threshold AUTO would use at that moment, so the handle is a fixed place on the scale (−Sensitivity) and a reading is over it exactly when the kernel's `lvl > thr`. Scale −30 to +24 dB (S's on synthetic narration read up to +22 over AUTO); coral above the handle; SMOOTH's non-S readings dim; LAST S held 1.5 s with its over / under in the readout; dashed line at the AUTO threshold; frozen while stopped so the handle can be set against the last S. The drag layer is still `DeEsserThresholdOverlay.vue`.
- Captioned THR, not DET: OUT already relabels to DET while MONITOR plays.
- Removed: `DeEsserDetectorView.vue`, `audio/deEsserDetectorView.js` and its test. Lost with it: dragging the line while stopped no longer re-colours past S's; the LAST S tick stands in for it.


### De-Esser: THR meter moved into 01 DETECT (December 2026)

Owner: the threshold control belongs to the detector, not the IN / OUT bank. The THR meter now sits inside 01 DETECT, right of the REDUCTION / FREQ display, its well the strip's height less 40 px (a `compact` prop tightens the readout and caption margins), under the AUTO pill. The bank is IN / GR / OUT again; the window keeps 778 px (the strip gives up the meter's width).


### De-Esser: Sensitivity figure removed from the DETECT header (December 2026)

Owner: the raw offset means nothing on its own now that the THR meter's LAST S readout shows the handle against a real S (how far that S went over or under it). The header keeps BAND and AUTO; the param, presets and the handle are unchanged.

The AUTO pill then moved from the header's right end to UNDER the THR meter (DeEsserDetMeter's `below` slot; owner: in the header it did not read as the threshold's). The meter's compact chrome is now 70 px, so its well is the strip's height less 70.

Then (owner) GR moved up beside THR in 01 DETECT and the IN / OUT meters down into the controls row after REDUCE and RESTORE (a third, auto-width grid column, 240 px ladders), so 01 DETECT spans the window and the display is ~100 px wider.

The REDUCTION readout and the De-essed / Guarded key now sit in one column with the display (`.de-detect-main`), within its width, so THR and GR run the height of the display plus that row (`DETECT_HEAD_H` 32 px) — owner.

Then (owner) the FREQ / REDUCTION switch left the display for the DETECT header's right end (ModulaSegmented flat, the REDUCE mode switch's look), the header joined the display's column so the switch ends at the display's right edge and THR / GR run from the header's top, and LIVE / MONITOR moved back to the display's top left (FREQ only).

### De-Esser: no RESTORE AUTO pill, Lisp Guard centred, HIGH ships at 12 kHz, LEVEL / FREQ (December 2026)

Owner's requests. The 03 RESTORE AUTO pill is gone; AUTO (`comp`) still ships on, turning HF Restore takes over, and a double-click on the knob now hands it back to AUTO (the knob's reset fires first, then `syncComp(true)`). Lisp Guard is centred vertically on the Amount knob (`align-items: center`). The detector's HIGH corner ships at 12 kHz (`DE_ESSER_DEFAULTS.detectHigh`, was 20000 = off); the kernel default stays off, and VoxPressor's De-ess stage and the two marketing samples pin 20000 so they render as voiced. A preset saved without `detectHigh` now reads 12 kHz. The display switch's REDUCTION is renamed LEVEL and moved to the left of FREQ (id `reduction` kept). The help page lost its AUTO (HF RESTORE) entry and its `air-auto` crop.

### De-Esser: RESTORE's AUTO pill back, under the HF Restore knob (December 2026)

Owner: restore it, below the knob rather than in the header. The double-click-to-AUTO hand-back added with its removal is gone (double-click resets again); the help entry, crop and marketing tour spot are back. The crop is from the header position and is stale until `npm run help:shots -- de-esser`.

### De-Esser: review follow-ups (December 2026)

- `test/dsp/deEsserSensitivity.test.js`: the synthetic "s" was differentiated white noise, most of its energy near Nyquist, so once HIGH shipped at 12 kHz SMOOTH's ratio detector (band energy over full-band energy > 0.5) no longer called it an S and three tests failed. Real sibilance sits at about 4–10 kHz; the fixture is now noise band-limited to 4–10 kHz (two Butterworth sections each way) at the same RMS, and all ten tests pass at the shipping defaults. The detector was left alone (owner): energy above HIGH counting against an S is the setting doing its job, and a user with sibilance above 12 kHz raises HIGH.
- HF LOST is blanked when the preview stops and on a file switch, so it never shows a figure for a selection or file no longer in view.
- Removed a comment describing the header Sensitivity figure (gone); CLAUDE.md names the display view LEVEL throughout (the readout under it is still REDUCTION).
- Not changed (owner): the factory Default preset's description and the 12 kHz fallback for presets without `detectHigh`; the help screenshots are not reshot yet.

### De-Esser: readout labels and legibility (December 2026)

Owner feedback, all done:
- Three reduction figures with no labels (GR meter −6.8, readout −10.4, chip "−10.4 dB · +200 ms"). They are two holds of one signal: the GR meter's 150 ms and the readout's 1 s peak hold. Now the meter is captioned GR NOW and the readout PEAK REDUCTION, and in SMOOTH the chip drops the repeated figure and reads LATENCY 200 ms (CLASSIC keeps its DUCK / EQ breakdown, which is not a repeat).
- The IN / OUT scale's −36 label looked mis-spaced. It wasn't: LevelMeter has a knee at −24 (the top 24 dB on 65 % of the height). The Modula scale now numbers only 0 to −24, which are evenly spaced, and keeps the lower ticks unnumbered. This applies to every Modula meter.
- HF Restore's knob is dimmed (.5, .85 on hover or focus) while AUTO owns it.
- Band Focus (ModulaFillSlider, horizontal): the fill now reaches the thumb's centre, so it shows at 0, and the thumb carries a pip in the slider's colour (amber here). The WIDE / SPLIT end labels are `--m-ink-2`.
- The threshold AUTO pill reads AUTO THR (it is centred on THR but wider than the meter).
- The Modula footer's selection readout was 40 % white from an inline style that beat the Modula rule; it is now `--m-ink-2`.

### De-Esser: Amount knob smaller, rows evened (December 2026)

Owner: Amount is the largest knob on purpose but was bigger than needed. It is now 120 px (`AMOUNT_KNOB`, was 150). The controls row was 337 px against DETECT's 272. With the knob alone the row stayed tall, held up by the IN / OUT ladders (302 px), so `LEVELS_H` is 240 → 216 and the display `STRIP_H` 168 → 200 (THR and GR grow with it). Measured at 778 px: DETECT 304, controls 307. Tightening REDUCE's gap to 8 px was tried and put AMOUNT against BAND FOCUS; it stays 14.

### De-Esser scope: review fixes to the one-source waveform (December 2026)

Review of c95c51c (the scope's played half drawn from the timeline, the ring only placing the shading) found three ways the two sources disagree, fixed here:

- **Latency.** The ring records the stage's OUTPUT, and preview does not compensate latency. In SMOOTH (EVENT, 200 ms) every wash landed ~200 ms after its S (~10 % of the 2 s half window). The ring now carries `latencyS` (`setLatency`; EVENT's lookahead in SMOOTH, 0 in CLASSIC, the Plosive Tamer's 8 ms), and the face is centred on the audio being HEARD: both halves read the timeline at playhead − latency.
- **Jumps.** The ring was cleared only when playback resumed elsewhere, so a click or ±5 s while stopped, or a loop wrapping, put the old shading over new audio. The ring now keeps a running `total`; the scope watches the playhead (`envelope.playhead()`) and, on a jump, shades only points pushed after it (plus the latency's worth still in flight).
- **Chains.** A slot with live slots ahead hears their output, not the file (`hearsFile` in usePluginChain.js, each composable's `scopeHearsFile`). There the De-Esser / Plosive scope draws the ring's own waveform again, and the Soft Clipper's history is its ring (the clipper's real input), so a peak over the line is one that crossed it. Solo, all three keep the timeline.

Also: the detector's LOW / HIGH fields get screen-reader names (DeviceField `ariaLabel`), user-facing text calls the detector's span its RANGE now that BAND names the Split, and CLAUDE.md no longer says the scope shows the output waveform.

### De-Esser help screenshots reshot (December 2026)

Reshot on the dry marketing narration (`narration-off.mp3`, used as the local, gitignored `scripts/help-shots-audio/voice.wav`), in SMOOTH, LEVEL view. The committed manifest was missing four controls since the LEVEL view became the default: LOW, HIGH and MONITOR only exist in FREQ, and the THR handle's anchor sat on its drag layer, which paints nothing and so measured as empty. `help-shots.mjs` now crops controls from another view in a second pass (`ALT_VIEWS`) and `--rebox` skips them; the `sensitivity` anchor moved to the THR meter's well. Five crops the manifest already pointed at (`advanced`, `mode`, `scope`, `view` and now `sensitivity`) had never been committed as files; they are now.

### De-Esser — Copilot review on PR 224 (December 2026)

Four findings, all real, all fixed:

- **EVENT detector cancelled anti-phase sibilance.** It filtered the channels' signed MEAN, so an "s" out of phase between two mics read as no "s" at all. The detector filters now run per channel and the full-band / detector-band powers are averaged, as DYNAMIC's kernel does. Mono and identical channels are bit-identical to before (x² averaged over identical channels is exact); tested both ways.
- **The OFF debounce leaked into the event.** The event's end is backdated over the 10 ms debounce, but its peak, guard allowance and RMS kept accumulating through it — so a louder vowel straight after an "s" set that "s"'s peak and deepened its cut. The debounce's samples are now held apart and merged only if the S resumes (or a forced commit decides mid-debounce, where they may be a dip inside it). Measured with `sibilance-shape.mjs --amount-sweep` on the seven default clips: EVENT's median "s" cut moves 0–0.6 dB, mostly lighter at low Amount; EVENT vs DYNAMIC 0.51 → 0.59 dB rms over 35 rows. Not refitted.
- **`sibilance-shape.mjs` compared EVENT with itself.** Its De-Esser rows passed only Duck / EQ, and since SMOOTH became the default (a405e51) the renderer read that as EVENT at Amount 60. The DYNAMIC rows now pass `mode: 'dynamic'`. The installed Amount → threshold fit (6d507a4 / 8e44222) predates the default flip, so it was measured correctly; only reruns since were wrong.
- **HF LOST came back after bypass.** Bypassing cleared the readout, but a pass already scheduled or in flight wrote it back. It now writes only while the preview runs, and bypassing with AUTO off drops the pending pass.

## LA Classic 76 — VOICE release floor (December 2026)

**Report (owner).** LA Classic 76 distorts at fast attack/release on material with a lot of low end — musical on a bass pluck, rarely on a voice with weight — and users do not know to slow the release. Wanted something simpler than a warning: a toggle.

**Measurement** (owner's "The War of the Worlds" narration, 102 s mono 48 kHz, median F0 89.5 Hz, −5.8 dB of energy under 150 Hz; scripts kept outside the repo). Gain curve g(t) taken exactly as VoxPressor's `peaksRippleDb` does (kernel on a constant, the voice as its sidechain), ripple = x·(g / g₂₀Hz-zero-phase − 1). Two readings: the MEAN over the clip (VoxPressor's) and the MEDIAN over voiced 20 ms blocks (the steady ripple through vowels). Input 50, Attack 4, 4:1, release dial 1 → 7 (729 → 33 ms):

    median per-vowel  −48.6 −38.8 −32.5 −27.9 −24.0 −20.6 −17.4 dB
    mean              −21.1 −19.5 −17.8 −16.3 −15.3 −14.4 −13.3 dB
    avg GR (voiced)     9.9   9.0   8.1   7.2   6.4   5.7   5.0 dB

- Attack 1 / 4 / 7 moves the median ±1.5 dB; harder Input raises everything.
- ⚠ The MEAN is dominated by the attack's catch on syllable onsets: −21 dB at the slowest release. VoxPressor's −22 dB warning would fire at every dial on this clip.
- **SC HPF, GR-matched** (drive trimmed by bisection to the reference's average voiced GR): 90 / 150 Hz read 0.5–1 dB WORSE than off at every dial. In the plain sweep 150 Hz looked 2–8 dB better — all of it compressing less. Voiced speech is a pulse train at F0, so the rectified detector pulses at the pitch rate with the bass filtered out.
- **Detector hold** (emulated as a running max of |x| over one / two pitch periods into the sidechain, GR-matched): the median ripple falls 6–8 dB at fast dials (dial 7: −17.4 → −25.4 at 11.2 ms) — but the syllable-rate gain motion falls with it (std of the 20 Hz-smoothed gain on voiced blocks 3.36 → 3.08 dB, step 1.26 → 1.21), the same as ~1.5 dials slower. At equal motion the hold is 0–1 dB better than a slower release: a slower release in disguise, not built.

**What shipped.** A VOICE lamp under Release: `releaseFloorS = 16 / F0` (VoxPressor's `PEAKS_AUTO_RELEASE_CYCLES`; 179 ms here, between dials 3 and 4, −28 to −32 dB median), clamped to the dial's travel, dial 4 when no pitch is measured. The kernel runs `max(dial time, floor)` on the base constant, so the depth schedule and tail scale from it as from a slower dial. A floor, not an AUTO release: an AUTO that lets go when the knob is touched would let go exactly when a user reaches for dial 7 — the moment the protection is needed. Presets carry it (absent = off); Parallel Thickener and All Buttons In store it off. The 16 cycles are VoxPressor's, NOT auditioned on this plugin.

**Then made an AUTO release (owner, same month).** On review the owner pointed out that the floor is an AUTO release as far as the DSP goes, and asked for an AUTO button that behaves the way AUTO normally does. Now: an AUTO lamp under Release (`releaseAuto`, on for a new instance). AUTO sets the dial to 16 periods of the measured F0 (`autoReleaseDial`, fractional, resolved in `toKernelParams` — the kernel's `releaseFloorS` is gone and the kernel is back to its pre-floor code). The dial shows AUTO's position, turning it takes over from there, and clicking the lamp hands it back, as with the Input trim and Auto Makeup. The trade named above is accepted: reaching for a fast dial now drops the protection. Presets store `releaseAuto` with the dial canonicalised to 4 under AUTO; absent = off. Only Consonant Control stores it on, because AUTO would speed up Vocal Punch's dial 3 and Gentle Ride's dial 1. The dial marker on `HardwareKnob` went with the floor.


## Long files: import, measurement and Apply speed (December 2026)

**Report (owner).** Three places hurt on long files: (1) importing a long .m4a is at least 4x slower than AudioMass; (2) the measurements behind auto gain (VoxPressor's measure stage, LA Vintage 2A, LA Classic 76) lag on ~2 hour podcasts; (3) an effect's Apply and the Effect Chain's Apply are slow.

All figures below are from the 4-core sandbox (headless Chromium), so a desktop with more cores gains more from everything that is now spread over workers.

**1. Import.** `npm run import:check`, 20 min stereo 44.1 → 48 kHz: streamed M4A 26.2 s against `decodeAudioData`'s 5.8 s, and 6.1 s streamed with no rate change — so the whole gap was our sinc resampler (Node: ~360 ms per channel-minute), not WebCodecs or the disk. The kernel is one dot product per output sample with no state, so it is now `resampleKernel` and the import hands batches of 2^17 frames to a pool of workers (`import/resamplePool.js`, cores − 2, at most 8), each channel's batch cut into stretches; decoding runs two batches ahead. Same samples bit for bit (tested against `resample()`). After: M4A 14.2 s, WAV 12.4 s with the 2 workers this box allows (31.6 / 24.4 s on the import worker alone under the same load). Still ~2.5x the browser's own resampler here; the remaining lever is the kernel itself (WASM SIMD), not built.

**2. Measurement.** Two whole-region reads sat behind every auto-makeup measurement: the ceiling (the selection's PEAK, scanned from samples on every re-measure, i.e. every knob move) and the alignment (the whole file's gated RMS, re-read by each plugin for each revision, and by each chain slot). On a two-hour stereo file each is gigabytes of samples, mostly from disk. Now (a) the peak comes from the source's peak cache — min / max per 256 samples, so exact — reading samples only for the part cells at segment ends, and (b) every such measurement is remembered under the timeline's identity over its span (`audio/measureCache.js`), shared across plugins, slots and revisions. The capped 30 s solve windows were already bounded and are unchanged.

**3. Apply.** Eight more plugins render in parallel chunks: VoxPressor, Cambridge Inflator, Parametric EQ, Air Boost, Hi-Freq Limiter, Plosive Tamer, Hum Remover, and the Soft Clipper at a fixed ceiling. Seams on the three stitch materials: Inflator, Soft Clipper (clip and limit), Air Boost exact; EQ and Hum ≤ −150.5 dBFS; Hi-Freq Limiter exact / −168.6; Plosive exact / −216.7; VoxPressor exact / −144.5. ⚠ The Soft Clipper's ADAPTIVE threshold does not settle on any run-in (−7.9 / −17.9 / −31.9 dBFS) and stays on one thread. Each new chunk renderer is checked equal to its worklet processor (`test/ui/streamedApply.test.js`). VoxPressor costs ~8 s of CPU per stereo minute on one thread, and its Apply ran three such passes in a row (two exact-restore passes, then the render); the two exact passes now run in parallel chunks as well (a pass ends on a peak, so the answer is the largest chunk peak; within 0.001 dB of the one-pass result). Streamed applies cut 120 / 60 / 30 s chunks by memory instead of always 30 s, which re-rendered 6 s of run-in per 30 s (a fifth more work).

**Left alone.** LA Classic 76's streamed apply still makes a second pass for its peak restore; the Effect Chain still renders its slots one after another (each slot is itself parallel now); Tube Saturation, Room Denoise, DeReverb and the adaptive Soft Clipper stay on one thread for the reasons in CLAUDE.md.

## DeReverb speed: WebAssembly update, a worker per channel, and the run-in question (December 2026)

Owner: DeReverb's Apply was the slowest thing left on long files (10 min stereo:
201 s streamed, 271 s in memory, on 4 cores), and Room Denoise's REVERB fader runs
the same filter. (ECHO does not: it is the Lebart power estimate.)

**Where the time went.** Profiled in Node on the echo clip: 77 % in
`OnlineWpe.processBins` — per frame, per bin, a 15 × 15 complex matrix update in
double precision — 10 % in synthesis, 5 % in the FFT.

**Step 2, the inner loop (shipped, output bit-identical).**
- P stored as its packed upper triangle, complex values interleaved, a bin's
  state contiguous: 1.33× in JS. P is now Hermitian by construction (the lower
  triangle is never stored), which is the property the old mirror-write kept.
- The update in WebAssembly SIMD, hand-written (`src/audio/dsp/wpeUpdate.wat`,
  one complex number per 128-bit lane pair, the JS loop's operations in the
  JS loop's order): 2.1× on the filter, 1.85× on the whole kernel (76 → 41 ms
  per channel-second in Node). The module is 951 bytes, assembled by
  `npm run wasm:wpe` (wabt, a dev dependency) into `wpeUpdateWasm.js` as a number
  list — a worklet has no atob and cannot fetch. Compiled once per global scope;
  each filter has its own memory. Without WebAssembly SIMD (Safari before 16.4)
  the JS loop runs. Checked in Chromium that an AudioWorklet takes the wasm path.
- Tests: the old loop is kept as `test/helpers/wpeOnlineReference.js`; the new
  filter in JS and in wasm must give its bits over 160 frames that cross the
  silent-frame, quiet-bin and reset branches; the committed bytes must be the
  .wat assembled.
- Not done: single precision (the filter has blown up from rounding before),
  skipping bins above the source's bandwidth (the −50 dB quiet-bin rule already
  skips their update), moving the regressor gather and the prediction into wasm
  (they are now ~24 % of the kernel).

**Step 1, a worker per channel (shipped, output identical).** Each channel has
its own filter, so a stereo Apply renders each channel alone: in memory on two
process workers through a `dereverb` chunk renderer (`applyChannelsRegion`),
streamed on two render workers each holding a mono instance of the processor
(`streamWorkletRegion`'s `perChannel`). Mono, one core or any error: the
one-thread render. Room Denoise is NOT split this way: its noise gain is decided
on the channel mean.

**Measured** (`npm run apply:check`, Chromium, 4 cores, stereo): 75 s 22 s → 4.8 s
in memory / 5.1 s streamed; 10 min 271 s → 39.1 s in memory, 201 s → 42.7 s
streamed, both equal to each other exactly. Room Denoise with REVERB 100 in
Node, 29 s stereo: 5.7 → 3.6 s, same output.

**Step 3, chunks in time: MEASURED, NOT BUILT (the owner decides).** A chunk
started from a run-in of R seconds against the continuous render, three seams
each, mono. Difference in dB re the output's level over the first 50 ms /
50 ms–0.5 s / 0.5–2 s / 2–10 s after the seam, then the quiet windows (the
tails) re the continuous render over the first 2 s:

| run-in | echo clip ×7 | tails | synthetic 0.5 s room | tails |
|---|---|---|---|---|
| 0 s | −10.7 / −12.6 / −16.9 / −25.1 | +0.82 dB | −7.5 / −8.5 / −11.4 / −17.2 | +1.95 dB |
| 2 s | −18.8 / −20.0 / −22.3 / −26.5 | +0.26 | −14.9 / −13.6 / −16.8 / −19.6 | +0.81 |
| 4 s | −22.8 / −22.5 / −24.3 / −27.0 | +0.09 | −15.7 / −16.3 / −18.1 / −20.3 | +0.37 |
| 6 s | −25.5 / −26.1 / −27.7 / −30.4 | +0.13 | −17.9 / −18.6 / −19.7 / −21.2 | +0.30 |
| 10 s | −26.5 / −26.1 / −27.4 / −27.7 | +0.02 | −22.3 / −21.6 / −23.0 / −23.6 | +0.15 |
| 15 s | −31.9 / −32.7 / −33.5 / −33.8 | +0.03 | −22.7 / −22.5 / −23.6 / −22.8 | +0.08 |
| 20 s | −29.1 / −28.5 / −29.3 / −29.4 | −0.02 | −24.7 / −23.4 / −24.1 / −24.2 | +0.11 |
| 30 s | −32.9 / −33.6 / −34.1 / −34.9 | −0.00 | −23.5 / −23.3 / −24.0 / −23.7 | −0.04 |

(The continuous render takes 2.25 / 3.58 dB off those quiet windows.) Reading:
from about 10 s the difference stops falling — that level is two runs of the
same filter wandering round each other, the same thing that keeps preview and
Apply from being sample-identical — and the reverb removed is the same within
~0.15 dB. So a chunked DeReverb would remove the same reverb, and each seam
would join two renders that differ at −22 to −27 dB re the signal: not a level
step, but not a null either, so a seam wants a short crossfade and a listen.
At a 10 s run-in and 2-minute chunks the extra rendering is ~8 %.

## VoxPressor on a 2 h 20 min file: rings, progress, file switch (December 2026)

Owner's report on the large-file branch: the knob rings landed long after "measuring…", a VoxPressor Apply on a 2 h 20 min podcast ran ~5 minutes and failed, and the progress bar never filled.

- **Rings.** The two guide searches ran as one call on the shared measurement worker, after the measurement. Timed in Node on three 22–27 s narration clips: measurement 2.2–3.1 s, then Peaks guide 0.3–0.8 s (3–6 renders) and Body guide 0.7–1.1 s (3–4 renders). Each now runs on a worker of its own, started with the measurement, and renders the Peaks stage itself when it has no measurement to borrow from (cold: Peaks 0.6–1.0 s / 4–6 renders, Body 0.8–1.5 s / 3–5). In the sandbox browser the rings land at 2.7 s and 3.8 s after the window opens, the figures at 4.8 s. The render counts were left alone: two edges from three renders is close to the floor for a bracketed search, and a cold request costs one more render than a seeded one. A cold search and a seeded one agree within the search tolerance, not to the bit (test: within 1 PR and 0.5 dB of drive).
- **Progress.** Single-plugin applies never reported any. `audio/applyProgress.js` now carries a fraction from the streamed and chunked renders to the processing file's bar.
- **File switch.** The apply failed because the owner opened another file while it ran: `pin.check()` refuses any commit after a switch, by design, but only at the end. A pinned apply now holds its file active (`startProcessing`'s third argument). The owner preferred letting the user leave; that needs each of ~27 apply paths to stop reading `state` and its plugin's live refs after its first await (per-file settings swap them on a tab switch), so it was not attempted in this pass.
- **Not reproduced:** the retry's `Cannot read properties of null (reading 'sampleRate')` in `regionChunks` — a source the timeline names was gone from the store. Switch-and-retry, eviction to disk and an apply on the second file in between all worked in the sandbox.

## Oversampler in WebAssembly SIMD (December 2026)

The owner's 141 min stereo podcast through VoxPressor on a 12-core laptop, 8 workers: Peaks measurement 33.7 s, Body measurement 62.1 s, render 174.6 s (workers 78 / 92 / 84 % busy). The parallelism works; the render is the cost, and the halfband filters were about a quarter of it.

- **What was ported.** `HalfbandStage.up` / `.down` (`dsp/halfband.wat`, 847 bytes, `npm run wasm:halfband`). Each `Oversampler` instance has its own memory: stage records, taps and histories, then the block buffers. `Oversampler` is now a factory returning the WebAssembly or the JS implementation; `{ wasm: false }` forces JS.
- **Same bits.** The folded tap sum was one running sum; a two-lane vector cannot round that way. Both now keep two running sums (even taps, odd taps), so the JS loops changed by rounding (≤ 1e-15) against earlier builds and match the WebAssembly bit for bit on all four profiles, odd block sizes, a mid-stream buffer growth and a reset.
- **Measured (Node, 4 cores, best of 4, 30 s stereo 48 kHz).** Filter round trip alone: 4x 132 → 47 ms per 20 s mono, 2x 81 → 26, 8x 231 → 89. VoxPressor render 1,799–1,858 → 1,495–1,508 ms (18 %); its Peaks stage alone 537 → 374 (30 %), Body 907 → 753 (17 %), Density 527 → 389 (26 %).
- **Not done.** Caching the Peaks stage's output between the measurement passes was costed and dropped: the measurement passes already run at the base rate, so the render cannot reuse it, and it is a third of the Body pass (about 20 s of that run) against 5 GB of temporary disk.

- **Arm.** On the owner's 12-core Snapdragon laptop (Chrome 155, arm64) the console benchmark (`__wavelyOversamplerBench()`, dev builds) read JavaScript 316–336 ms against WebAssembly 506–516 per 60 s of mono: the port is 1.6× SLOWER there, and their 141 min VoxPressor render went 174.6 s (8 workers, JS) → 204.7 s (11 workers, WebAssembly). So the default is now timed: the first oversampler built in a thread runs both for ~30 ms and keeps the faster (`oversamplerUsesWasm`); a real audio worklet skips the timing and runs JS. A four-sum variant of both loops (to shorten the addition chain a fast core waits on) was tried and dropped: it slowed the JS loops here (4x 132 → 160 ms per 20 s) with no way to measure it on Arm.
- **Background tab.** The same apply with the tab hidden took 74 / 161 / 810 s against 31.5 / 57 / 205 s in front: a hidden tab's threads get less of the processor. The `[apply]` line now prints the time spent hidden and the oversampler's path. Dev builds take a worker count from `localStorage['wavely:apply-workers']`.

## VoxPressor's whole-file passes as a loudest-first search (December 2026)

On the owner's 141 min stereo podcast (11 workers, JS oversampler, tab in front) the two exact passes took 20.3 + 39.7 s ahead of a 117.2 s render. Owner: the measurement should not cost a minute.

- What the passes are for: each stage's limiter holds the source peak, so the guarantee needs no pass; the passes find each stage's output peak over the whole region so its restore lands the peak on the ceiling rather than pushing a passage the 30 s window never saw into the limiter.
- The search (`chunkedVoxPressorExact`): a stage turns its input down and adds its makeup, so a chunk's output peak is at most its input peak + the gains (+ a margin), capped at the limiter's ceiling. The input peak of any stretch is in the peak cache without reading audio (`regionPeakBoundDb`, an upper bound: whole cells). Chunks (15 s, `VOX_EXACT_CHUNK_S`, with the shared 6 s run-in) are rendered in order of that bound and the pass stops when the next could not beat the peak found by more than 0.0005 dB.
- Margins: the Peaks stage (1176, shaper off, base rate) never exceeded its input peak on any block (0.000 dB); the Body stage's output stood at most 0.41 dB over input + makeup (four voice clips × three settings × two levels, 0.25 / 1 / 5 s blocks). Installed 0.1 and 1.5 dB.
- Measured in Node on a 20 min mono file built from the four VoxPressor sample clips at a level of its own per pass (±5 dB), 3 inline workers, search vs every chunk — the restores IDENTICAL in all four: defaults 30 + 4 of 80 chunks, 4.6 s vs 32.9 s; Peaks 1 / Body 1 (light: little reaches the limiter) 19 + 63, 21.1 vs 32.5 s; Peaks 10 / Body 10 61 + 4, 8.2 vs 34.1 s; Peaks 0.5 17 + 15, 6.3 vs 32.7 s. That file repeats four clips, so many chunks sit near the top; not measured on a real long recording. The `[apply]` line prints `N of M chunks`.
- Not done: merging the two passes into one (the Body restore would be measured at the window's Peaks gain), and measuring in the background before Apply.

## VoxPressor Apply on a two-hour file: where it stands, and what was set aside (December 2026)

The owner's file: 141 min stereo, 48 kHz, 12-core Snapdragon laptop, Chrome 155 arm64, dev build, tab in front, JavaScript oversampler.

| | 8 workers | 11 workers |
|---|---|---|
| Measurement before this work (two every-chunk passes) | 33.7 + 62.1 s | 20.3 + 39.7 s |
| Measurement now (loudest-first search) | 16.6 + 1.2 s | not timed |
| Render | 167–175 s | 117 s |

The owner's target is 1–2 minutes for the whole apply (their estimate for a desktop plugin). At 11 workers it is now a little over 2 minutes, nine tenths of it the render.

SET ASIDE FOR A LATER SESSION (owner, December 2026):

1. **The Peaks pass still renders about a third of the file** (207 of 565 chunks, 16.6 s, workers 64 % busy — the rest waiting on chunk reads through the one disk worker). Its makeup is small, so nothing reaches the limiter and the bound (input peak + gain, no reduction assumed) rules out only the quiet chunks. Two levers: a tighter bound that counts the reduction the stage is CERTAIN to apply to loud input (it must stay an upper bound: the attack lets the first samples of an onset through, so the static curve alone is not one), and reading chunks in parallel. About 10 s to gain.
2. **The render is the compressors' own per-sample work** (workers ~90 % busy). Not profiled per stage on the owner's machine; in Node on x86, per 30 s stereo: Peaks ~0.5 s, Body ~0.9, Density ~0.5 of ~1.8 s. Start by profiling which of the five stages costs most there.
3. **WebAssembly for the oversampler is slower on that laptop** (JS 316–336 ms, WebAssembly 506–516 per 60 s mono), the reverse of x86. Each thread now times both and keeps the faster. Why Arm loses was not investigated (a four-sum variant slowed JS on x86 and was dropped unmeasured on Arm).
4. **Measuring in the background before Apply** (as PHATaSS's TAPE makeup does), so Apply only renders: not built; with the search the measurement may be small enough not to need it.
5. **Merging the two passes into one**: not built (the Body restore would be measured at the window's Peaks gain).
6. **A hidden tab is 3–7× slower** (74 / 161 / 810 s against 31.5 / 57 / 205 s): the browser's doing. A note by the progress bar was offered, not built.
7. **Switching files during an apply** is refused (the pin holds the file). The owner would rather be able to leave; that needs every apply to stop reading the active file and its plugin's live settings after its first await.
8. An unexplained failure on an earlier retry: `sourceInfo(...)` null (`reading 'sampleRate'` in `regionChunks`). Not reproduced.

Dev aids left in: `localStorage['wavely:apply-workers']` (worker count), `__wavelyOversamplerBench()` in the console, and the `[apply]` line's "N of M chunks", "tab in background" and oversampler fields.

### VoxPressor rings missing on a file on disk (December 2026)

Owner: on the two-hour file the guide rings took over a minute after "measuring…". Reproduced on a 20 min stereo file imported to disk: the rings never landed until a knob moved. `refreshSolve` starts the whole-file alignment read (a promise when the audio is on disk) and `solve` then calls `ensureAlignment` again, which returned NOTHING while the read was in flight — so the first measurement ran unaligned (stages bypassed, guides empty) and nothing measured again when the alignment landed. It now returns the in-flight promise, so the measurement (and an apply started straight after opening) waits for it. 20 min file: rings 4.7 / 6.2 s after opening, 2.6 s of that the alignment read (once per file version, then remembered).

⚠ LA Vintage 2A and Scheps Parallel have the same early return in their `ensureAlignment`; not changed, not checked whether their preview re-measures when the alignment lands.
