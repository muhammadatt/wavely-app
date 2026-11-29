# Task landing pages (`/tools/<slug>/`)

One page per search phrase, each a door into one effect. Code: `src/content/tools/` (content + the shape and rules in `index.js`), `src/tools/ToolApp.vue` (the template), `toolPages` in `vite.config.js` (per-page `<title>`, description, Open Graph, FAQPage JSON-LD, and the page text pre-rendered into the HTML), `test/ui/toolPages.test.js`.

## The template

1. **Hero:** the phrase as the H1, a one- or two-sentence outcome, and a **drop zone for the visitor's own file**. Dropping a file parks it in IndexedDB (`src/platform/fileHandoff.js`, single use, 30 min expiry) and goes to `/?open=<effect>&handoff=<key>`. The editor's empty state then shows "Open with <effect> · <file name>", and one click imports the file, selects all of it, opens the effect and plays. If storage is refused, the editor asks for the file instead. Under the drop zone: the pricing line (read from `plans.js`, never the copy) and "No file to hand? Try it on a sample" (the effect page's existing `?try=` link).
2. **Hear the difference:** the effect page's rendered before / after (`ABPlayer`, the same takes). It is hidden if the effect has no rendered sample.
3. **How it works:** three steps (drop → adjust → apply and save).
4. **Made for:** two to four use cases.
5. **Questions:** three to six, written as people ask them. They are also emitted as FAQPage JSON-LD.
6. **The effect behind this page:** links to `/effects/<slug>/` and the manual.
7. **Related tools:** two to four other task pages.

## First batch

| Slug | Primary phrase | Effect | Status |
|---|---|---|---|
| `remove-background-noise` | remove background noise from audio | Noise Reduction (free option) | **dev-only** until the free noise reduction ships |
| `de-ess-audio` | de-ess audio online | De-Esser | live |
| `normalize-audio` | normalize audio online | Loudness Normalize | live |
| `make-audio-louder` | make audio louder online | Peak Normalize | live |
| `compress-vocals` | compress vocals online | LA Vintage 2A | live |
| `remove-hum-from-audio` | remove hum from audio | Hum Remover | live |
| `add-warmth-to-vocals` | add warmth to vocals | PHATaSS | live |
| `make-voice-clearer` | make voice clearer | Air Boost | live |
| `reduce-harsh-audio` | reduce harshness in audio | Hi-Freq Limiter | live |

**To ship the noise page:** point `effect` at the free option, give it a rendered sample, and delete `release: 'dev'` and `feature: null`.

## Backlog: related phrases, including ones with no shipped effect yet

These are ranked by judgement of intent and likely demand. **No search-volume data was checked**, so run them through a keyword tool before committing to an order.

| # | Phrase | What would serve it | Status |
|---|---|---|---|
| 1 | convert wav to mp3 / audio converter online | Save dialog (WAV / FLAC / MP3, sample rate) | **Shipped** — a converter page needs no new DSP |
| 2 | remove echo / reverb from audio | `dereverb` stage exists server-side | Not shipped |
| 3 | remove mouth clicks / mouth sounds | Noise Reduction's Deep Clean pass | Shipped as part of a Pro effect; a dedicated tool is not |
| 4 | isolate voice / remove background music from speech | Demucs separation (Noise Eraser) | Server only, not exposed as a spot tool |
| 5 | fade in / fade out audio online | Fade (Level → Fade) | **Shipped**; needs open-with support for rail tools (Fade, Trim, Volume) |
| 6 | trim / cut audio online | Edit tools | **Shipped**; same rail-tool caveat |
| 7 | remove silence from audio / shorten pauses | — | Not built (the placeholder was removed) |
| 8 | remove breathing sounds from audio | `breathReduce` stage exists | Not in any preset or spot tool |
| 9 | remove plosives / pop filter online | Plosive Tamer | Built, `release: 'dev'` |
| 10 | audio equalizer online | Parametric EQ | **Shipped** |
| 11 | make podcast sound professional | VoxPressor (Pro) / mastering chain | VoxPressor shipped (Pro); mastering not live |
| 12 | even out audio volume automatically / auto level | Auto Leveler (Pro) | Shipped (Pro) |
| 13 | enhance audio quality / AI audio enhancer | The mastering chain | Not live in production |
| 14 | remove wind noise from audio | Possibly the free noise reduction | Untested on wind |
| 15 | audio limiter online / stop audio clipping | Soft Clipper | **Shipped** |
| 16 | change audio sample rate / resample to 44.1 kHz | Save dialog resampler | **Shipped** |
| 17 | add room tone to audiobook | `roomTonePad` stage | Not in any preset or spot tool |
| 18 | speed up / slow down audio, change pitch | — | Not built |

Rows 1, 10, 15 and 16 can be built now with no new DSP. Rows 5 and 6 need the open-with link to open a rail view as well as a window.
