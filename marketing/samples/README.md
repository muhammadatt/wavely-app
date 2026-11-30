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

## Current clips: ElevenLabs voices (November 2026)

The clips on every page with audio are ElevenLabs `eleven_v4` takes. They sound
human but are still synthetic, and ElevenLabs output is clean and evenly
levelled, so each page's problem was put back afterwards by
`condition-tts.sh` (60 Hz hum with harmonics for Hum Remover, a dull top for
Air Boost, a boxy low-mid for EQ, hot S sounds for the De-Esser, a top-end lift
for the Hi-Freq Limiter, a 2.6 kHz ring for Reso Tame, a thin bottom for
Cambridge Inflator and PHATaSS, and the brief's level for the normalizers).
The takes are on the ElevenLabs flow "UrU3f1dkWxkIWydzNvaa"; re-download them
from there to regenerate the dry sources. Real recordings still beat them:
drop one in and re-render. The De-Esser's female narration is the clean take with ONLY its S and SH
sounds lifted (`sib-boost.mjs`, +8 dB above 4.5 kHz while that band
dominates), so the after plays as a polished read; a static high-frequency
boost roughened the whole voice. Owner files elsewhere: PHATaSS's drums and
mix and others named in the commit log.
