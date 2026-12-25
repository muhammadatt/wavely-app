# Task landing pages (`/tools/<slug>/`)

One page per search phrase, each a door into one effect. Code: `src/content/tools/` (content + the shape and rules in `index.js`), `src/tools/ToolApp.vue` (the template), `toolPages` in `vite.config.js` (per-page `<title>`, description, Open Graph, FAQPage JSON-LD, and the page text pre-rendered into the HTML), `test/ui/toolPages.test.js`.

## The section name: "Enhance audio"

The section is labelled **Enhance audio** in the nav, and the index is headed "Enhance your audio" (owner, November 2026; it was "Tools"). These pages are jobs a recording needs rather than separate tools, and "enhance audio" is itself a search phrase, so the index's `<title>` targets "Enhance audio online". ⚠ People searching that phrase often expect a one-click AI enhancer. Server mastering is not live, so the index offers a choice of fixes and never promises one click. The URLs stay `/tools/<slug>/`, since path words barely affect ranking. The index groups the pages under plain headings (`TOOL_GROUPS` in `src/content/tools/index.js`: Noise, echo and hum, Harsh or hissy, Level and dynamics, Tone and warmth). Every page is in exactly one group (tested), and a group with no published page is dropped.

## The template

Laid out after the owner's design canvas, "Crisp.fm tool landing page template" (November 2026). The canvas has desktop, 390 px mobile, and four before/after variants; the variant used is C, "stacked tracks".

1. **Hero:** copy on the left. On the right is the template's drawn editor (tabs, a waveform with a selection, the transport) with a small made-up plugin window (`mini`: a two-part name over two knobs, in the design canvas's pre-Modula faceplate style; deliberately not the real faceplate or the current Modula kit) floating over its corner and a toast of the page's `result`. The art wraps under the copy on narrow screens. The phrase is the H1, the outcome, and a **drop zone for the visitor's own file**. Dropping a file shows its name, parks it in IndexedDB (`src/platform/fileHandoff.js`, single use, 30 min expiry) and goes to `/?open=<effect>&handoff=<key>`. The drop zone takes only the formats the editor imports (`SUPPORTED_FORMATS` in `src/audio/loader.js`; anything else gets a line under the zone and is not handed over), and is reset when Back restores the page from the back/forward cache. The editor opens it on arrival with no click, once the empty state has mounted (`autoOpen`), so the editor shell is in place; "Just open the editor" cancels an open still in progress: it imports the file, selects all of it, opens the effect and waits for Play (a toast says so). If the file is gone (expired, or storage refused), the empty state's "Open with <effect>" card asks for it instead. Under the zone: the pricing line (read from `plans.js`) and "No file to hand? Try it on a sample", which jumps to the player.
2. **Hear the difference:** `src/tools/LanesPlayer.vue` plays the effect page's rendered takes as two stacked tracks, Original and With <effect>, each drawing its own waveform under one playhead. Clicking a track switches to it; playback carries on. "Open this clip in the editor" is the existing `?try=` link. The section is hidden if the effect has no rendered sample.
3. **How to <task>** (`howTo`): three step cards, each with one of the template's drawings: a file dropped on the drop zone, before/after tracks drawn by `src/tools/illustration.js` from the page's `demo` kind, and the "Saved" toast with a chip for the page's `result`. These are illustrations, not measurements; the real render plays in Hear the difference.
4. **Questions:** three to six, the first open. They are also emitted as FAQPage JSON-LD.
5. **More ways to enhance your audio** (related pages): six rows with an icon tile, name and one-line blurb. The page's own `related` picks come first, topped up from the rest (`relatedTools`).

## First batch

| Slug | Primary phrase | Effect | Status |
|---|---|---|---|
| `remove-background-noise` | remove background noise from audio | VoxClear AI Noise Reduction (free option) | **dev-only** until the free noise reduction ships |
| `remove-echo-from-audio` | remove echo from audio | SoftRoom Denoiser | live (December 2026) |
| `de-ess-audio` | de-ess audio online | Satin De-Esser | live |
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
| 2 | remove echo / reverb from audio | SoftRoom Denoiser's Reverb and Echo faders (free) | **Live**: `remove-echo-from-audio` |
| 3 | remove mouth clicks / mouth sounds | VoxClear AI Noise Reduction's Deep Clean pass | Shipped as part of a Pro effect; a dedicated tool is not |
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
