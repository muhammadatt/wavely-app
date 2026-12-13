# Marketing sample sources

The DRY recordings behind the before / after players on the effect marketing
pages (`/effects/<slug>/`). One folder per page, named by its URL slug:

    marketing/samples/la-vintage-2a/narration.wav
    marketing/samples/voxpressor/podcast.wav

Each file name is a sample `id` from `src/content/marketing/<window-id>.js`,
whose `brief` says what to record for that slot. WAV, FLAC, AIFF, MP3 or M4A,
mono or stereo, any rate (rendered at 44.1 kHz). Unprocessed: no compressor,
limiter, de-esser or noise reduction — the page is showing what the effect does.

Then:

    npm run marketing:render                 # every page
    npm run marketing:render -- opto-smooth  # one page (window id)

which renders each clip through the effect exactly as Apply would and writes
the pair the page plays (`public/effects/<slug>/audio/<id>-off.mp3` / `-on.mp3`)
plus `src/content/marketing/audio/<window-id>.json`. Commit those. These source
files are not committed (the repo ignores audio files): a sample with no source
keeps its last render.

A file named `PLACEHOLDER` in a folder marks its clips as stand-ins, and the
page labels them so. The clips shipped first were synthetic text-to-speech
placeholders, rendered that way; replacing them with real recordings clears the
label.

## Where the current clips come from (December 2026)

No page labels its clips as placeholders any more (the `PLACEHOLDER` markers are
gone), but most clips are still synthetic. Three kinds of source:

- **Built by `condition-tts.sh`** from clean ElevenLabs `eleven_v4` speech, with
  the page's problem put back: Peak / Loudness Normalize, Soft Clipper's
  narration, Saturation Workbench, PHATaSS's voice, EQ's voice, the Hi-Freq
  Limiter's voice-over, Reso Tame's nasal narration, Hum Remover, and both
  De-Esser narrations (S / SH lifted dynamically by `sib-boost.mjs`, never a
  static boost, which roughens the whole voice). Re-download the takes from the
  ElevenLabs flow "UrU3f1dkWxkIWydzNvaa" to rerun it.
- **The owner's own files**: every drum loop and full mix, the female a cappella
  (its level-smoothed take, on LA Vintage 2A, Cambridge Inflator, Air Boost, EQ,
  Hi-Freq Limiter and VoxPressor), LA Vintage 2A's spoken vocal and soft female
  vocal take, and VoxPressor's British female audiobook read.
- **Prepared by hand** from ElevenLabs takes (`eleven_v4` speech or the
  `eleven_music_v2_5` music model): everything else — the a cappella male vocal,
  the acoustic, electric and bass guitars, the podcast hosts and narrators added
  later, and the instrument problems (Reso Tame's boomy guitar and ringing
  snare, the Hi-Freq Limiter's brightened instruments). The commit that added
  each one records its source, voice and processing.

- **Spectral Denoise** (December 2026): built by `add-noise.mjs` — three clips
  used as they are, each carrying its own room noise: the editor's demo drum loop
  (`public/samples/drum-loop.mp3`, looped to ~21 s) and two of the owner's
  uploads, a female audiobook narration (`RAW_DIR/female-audiobook.mp3`) and a
  Viking Tales read (`RAW_DIR/viking-tales.mp3`, cut at its pause at 22.6 s; the
  page's ADAPTIVE example); and one clean take with seeded noise added, an
  ElevenLabs `eleven_v4` documentary narration (voice Mike Mills; flow
  "NtOBSpixxNxsCJG3o9Ll") beside a computer fan (`RAW_DIR/fan.mp3`). Run
  `node marketing/samples/add-noise.mjs RAW_DIR marketing/samples` (a missing
  source is skipped).

Real recordings still beat any of them: drop one in and re-render.

- **ClickTame Mouth De-click** (December 2026; Mouth De-Click until then): `clicktame-mouth-de-click/narration.wav` is the
  owner's own upload, a War of the Worlds narration, cut to 0.75–28.35 s (at
  pauses), its densest run of mouth clicks (~78 caught at the default), kept at
  24 bits. The same excerpt is the help screenshots' `scripts/help-shots-audio/clicks.wav`.
