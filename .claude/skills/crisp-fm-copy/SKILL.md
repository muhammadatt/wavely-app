---
name: "crisp-fm-copy"
description: "Use for any Crisp.fm wording: headlines, tool and effect pages, FAQs, help pages, tooltips, app labels, blog posts, video scripts, emails, social posts. Also when reviewing copy that sounds off."
---

# Crisp.fm copy

Crisp.fm is a browser audio editor and real-time effects suite with tools especially for podcasters, audiobook narrators and voice actors. Many record at home and are not engineers. Copy goes wrong when it sounds like a plugin ad for music producers, or when it names a problem the reader hasn't diagnosed yet. This skill holds the words these people use, and the way Muhammad wants Crisp.fm to answer them.

The evidence, with links to every source, is in the doc "Audio industry language reference": https://claude.ai/artifact/448HZupzhWFvaE6PvqZqLX (tabs: Company language, Customer language, Customer language: 4 more problems). Open it when you need a source, or when a problem isn't covered below.

## How to work

1. Decide who is reading and what they already know (see Reader stages).
2. Find their words for the problem (see Words by problem). If the problem isn't listed, search forums and podcast or audiobook reviews for how people describe it before you write.
3. Find out what the effect really does. In the wavely-app repo, read its help page (`src/content/help/`), marketing page (`src/content/marketing/`) and CLAUDE.md entry. Check that it is live and whether it is free or Pro (`release: 'dev'`, `src/auth/plans.js`).
4. Write, then run the check at the end.
5. When rewriting existing copy, show Now, Suggested and a short Why. Keep lines that already work and say so. Tell Muhammad about any claim you could not confirm.

## Main rules

**1. Start where the reader is.** A tool page visitor may only know that something sounds wrong. An effect page visitor already knows the tool.

**2. Name the worry, then answer it with what Crisp.fm does about it.** Never leave a known weakness of an effect as a warning or a shared industry problem. Say how our design deals with it, and present that as a reason to choose us.
- Weak: "Push a de-esser too hard and it can cause a lisp, so use the lowest setting that works."
- Better: "Turn it up. Harsh S sounds come down hard, softer ones are left alone, and Lisp Guard stops any S from being cut too far."

**3. Only claim what the effect does.** Rule 2 depends on the design answer being real. If you can't find it in the code, help page or a test, write the line and flag it as unconfirmed. Don't invent a mechanism.

**4. Use the plain word first, then the technical word once.** "Those harsh S sounds are called sibilance, and a de-esser turns them down." Plain words go in headlines and FAQs. Technical words go in effect names, control descriptions and page titles for search.

**5. Say what changes for the listener or the job.** "Follows your level, so it keeps catching harsh S sounds when you drift off the mic" beats "adaptive threshold".

## Reader stages

| Stage | They think | Where to meet them | Open with |
| --- | --- | --- | --- |
| Something sounds off | My voice sounds harsh; it sounds like a bathroom | Tool page, blog post, video | The symptom, often as a question |
| I know what it is | It's the S's; there's a fan in the background | Tool page, video | The plain name of the problem |
| I need this tool | My de-esser gives her a lisp | Effect page (`/effects/`) | What ours does differently |
| I'm using it | What does this knob do? | Help page, tooltip | What it does, then what to listen for |

Headline test: would someone who only knows what they hear recognize their problem?
- If the problem has an everyday name, state it plainly: "Remove background noise from audio", "Make audio louder online", "Remove mouth clicks from voice recordings".
- If it doesn't, open with the symptom: "Does your recording sound harsh or piercing on headphones?", "Is your podcast quieter than everyone else's?"
- Then connect the symptom to the cause in the subhead: "Harsh S sounds are often the cause."
- Keep the search phrase in the page's title tag even when the headline changes. Check search volume before changing a title tag.

The tool page and the effect page for one effect are two different jobs. For example, `/tools/de-ess-audio/` is for people who hear a problem, and `/effects/de-esser/` is for people who know what a de-esser is. Don't give them the same headline.

## Words by problem

| Problem | What people say | Technical words | Verbs | Fear or damage word |
| --- | --- | --- | --- | --- |
| Mouth clicks | mouth clicks, mouth noise, lip smacks | de-clicker, mouth de-click | get rid of, remove, edit out | muffled, robotic; soft Ds and Ts |
| S sounds | harsh S sounds, harsh, piercing, hurts on headphones | sibilance, de-esser | turn down, smooth, tame | a lisp, dull |
| Steady noise | background noise, hiss, fan, air conditioning | noise floor, room tone | remove, reduce, take out | underwater, robotic, hollow |
| Changing noise | traffic, dogs, keyboard, people next door | non-stationary noise | remove, reduce | same as steady noise |
| Hum | electrical hum, buzz | 50/60 Hz, harmonics | remove, clear away | thin voice |
| Room echo | echo, echoey, hollow; like a bathroom, tunnel, kitchen | reverb, de-reverb | turn down, reduce | thin, over-processed |
| Too quiet | have to turn it all the way up; other podcasts are fine | LUFS, RMS, normalize | make louder, bring up | clipping |
| Uneven voices | turn it up for one host and the other hurts my ears | leveling, compression | even out, bring up, bring down | squashed |
| ACX loudness | failed ACX, RMS too low, peaks too high | RMS, peak, noise floor | bring into range | rejected |
| Plosives | pops, popping Ps | plosives | remove, soften | |

The plosives row and the changing-noise words come mostly from companies, not customers. Research them before leaning on them.

### Traps

- **Underwater** means noise reduction gone wrong. Noise gates sound "choppy" instead.
- **Hiss** means background noise to podcasters. For sibilance, say "harsh S sounds", or "hissy S sounds" in full.
- **Static** that only happens while someone speaks is often clipping or a bad connection. Noise reduction won't fix it, so don't promise that.
- **Mains hum** is British. Say electrical hum.
- **Repair** is a vendor's word for clicks. Customers say remove or get rid of.
- **Spitty, wet, gross** are listener words. They insult the person who made the recording, so keep them off pages aimed at that person.
- **Noise floor** is mostly an ACX word. Say background noise first.
- **RMS**: say "average loudness" first.
- **Room**: "take the room off the voice" is engineer talk. Say "make an echoey recording sound closer to the mic".

### Verbs promise different things

Hum and background noise can be removed. Echo and breaths are usually reduced. S sounds are turned down, smoothed or tamed, never removed.

## Studio quality

"Studio quality" is strong copy because it names what people want, and podcasters ask for it in those words. Use it for the overall result: the home page, home-recording pages, videos, and effects that clean up a whole recording.

- Follow it with what gets them there: "Studio-quality sound from your spare bedroom, without the fan or the echo." On its own it could be any tool.
- Don't hang it on a single narrow fix, such as removing hum or mouth clicks.
- Write it as the goal of the edit. Don't say a recording will be indistinguishable from a studio or a booth.

## Words to avoid

A phrase being common is not a reason to avoid it. Common often means it works. Avoid a phrase when it is empty, untrue or wrong for the reader.

- Easy, fast, powerful as the whole pitch. They don't say what the reader gets.
- Flawless, pristine, perfect, unparalleled, state-of-the-art, secret weapon, elevate your voice.
- Music talk on spoken-voice pages: sits in the mix, shines in the mix, screaming, punish. A narrator usually has no mix.
- AI, except for effects that run a trained model, such as VoxClear AI Noise Reduction.
- Sub-bass, for bass enhancement that works by adding harmonics. Say "sounds fuller on phones and earbuds".
- Official-sounding links to vintage gear. LA-2A and 1176 are other companies' names, so describe the sound and use our names, LA Vintage 2A and LA Classic 76.

## Claims to be careful with

- **ACX:** never promise acceptance. ACX also reviews by ear, and its meter readings can differ from ours. Say what the setting aims for. Check any ACX number against ACX's own requirements page.
- **Unique, first, only, best:** don't use them unless it has been checked. Adaptive thresholds exist in other de-essers, for example. The combination is our advantage.
- **Every click, all echo, all noise:** avoid. Some always survives.
- **Free:** say it early when it's true. "Free, in your browser." is the standard close for a free tool page. Don't use it for Pro features. In December 2026 these were VoxClear AI Noise Reduction, DeReverb, Auto Leveler, VoxPressor and applying a Plugin Chain; check `plans.js`.
- **Unreleased features:** don't promote anything that isn't live. Server mastering wasn't live in December 2026, so don't offer one-click mastering.
- **Forum quotes:** use them to learn wording, never as testimonials.

## Page types

**Tool page (`/tools/`).** Symptom or plain task in the headline. The subhead names the cause, then the outcome, then "Free, in your browser." if it is. Steps are drop in, adjust, apply and save. FAQs use questions people actually ask, including the worry about damage. The field limits and page rules are in `src/content/tools/index.js`.

**Effect page (`/effects/`).** A rule of thumb, not a hard rule: tool pages start from the problem, because that's what people search for, and effect pages often work better starting from the result. Say what they get, where they record and who it's for: "Studio-quality sound from the room you already have", then "Record in a spare bedroom, a closet or at the kitchen table." Use judgment. When what sets ours apart is the reason to choose it, as with the De-Esser and the lisp, lead with that instead. Either way, keep the place honest: "record anywhere" would oversell SoftRoom Denoiser, which is made for home noise.

Effect pages sell the product. Leave out usage tips and possible weaknesses; those belong on the help page. Mention a worry only when one of our features answers it.
- Before: "Background noise comes up too, so run SoftRoom Denoiser first."
- After: "Protects your voice: checks that what it found is hum, not the pitch of your voice."

Lead with what ours does that others don't. Order features by how directly they answer a worry. Give each one a short benefit title, then a sentence naming the feature: "No lisp", then "Lisp Guard stops any S from being cut so far that it sounds like a TH".

**Vintage compressor page.** Tone words are welcome (warm, smooth, gentle; punch, presence for the 1176 style), plus what it does to a spoken read: "Smooth, gentle leveling that evens out a read without sounding squashed".

**Help page.** What the control does, then how to set it by ear: "Turn it up until the hiss drops. If your voice sounds metallic, back it off." This is where limits belong, stated plainly and with what to do next. Explain DELTA as "hear only what's being removed".

**Tooltip or panel text.** One short line. Muhammad doesn't want long explanations on the faceplate.

**Messages.** Use the customer's verb: "7 clicks removed".

**Blog post.** Use the other tool's own effect names when comparing, and re-check competitor facts. Assume readers have already tried the usual tips.

**Video script.** Task-based and educational, not review style. Spoken plain words, each technical term defined once.

**Share page.** Keep it neutral, like a basic file share. Visitors from Reddit and similar sites are put off by marketing.

## Effect facts

Three effects carry a brand name in front of the literal one (December 2026): Satin De-Esser, SoftRoom Denoiser and VoxClear AI Noise Reduction. Use the full name on first mention; their page addresses keep the literal term (`/effects/de-esser/`, `/effects/room-denoise/`).

These were true in December 2026. Confirm them in the repo before publishing.

- **Satin De-Esser:** the adaptive threshold judges each S against the voice around it, and Lisp Guard limits how deep any cut goes. Together they allow deep cuts on the S sounds that need it without a lisp or a dull voice. Treat this as a main selling point. HF Restore puts brightness back on the vowels only, so the S sounds don't come back with it. Band is a slider from wideband to split-band (like a dynamic EQ), not a mode. Modes are Natural (one steady cut per S) and Classic (follows each S moment by moment).
- **ClickTame:** a mouth de-clicker that also works on clicks inside words. Not shipped yet. Its line about leaving Ds and Ts alone depends on the consonant fix being finished, so check that before publishing it.
- **SoftRoom Denoiser:** for home studio noise, meaning hiss, fans and room echo. Not for wind, traffic or a dog; send those to VoxClear AI Noise Reduction. Free.
- **DeReverb:** learns how the room rings and turns that down, under the words as well as between them. Pro.
- **Loudness Normalize:** one level change plus a peak ceiling. It does not even out two speakers; that is Auto Leveler's job, which is Pro and hasn't been tried on a two-person recording.

## Examples

| Before | After | Why |
| --- | --- | --- |
| De-ess audio online | Does your recording sound harsh or piercing on headphones? | The reader may not know it's the S's |
| Smooth S sounds, no lisp, no dull voice. | A smooth, transparent de-esser without the lisp | Effect page: they already know what a de-esser is |
| Hiss, room reverb and echo gone, the voice sounds like a booth. | Get studio-quality sound at home, without the hiss, fan noise and echo | Leads with the result they want, then what gets them there |
| Take the room off the voice, so it sounds closer to the mic. | Make an echoey recording sound closer to the mic | Starts from the problem |
| Hit ACX and streaming loudness on the first try. | Get your audiobook or podcast to the right loudness | "First try" isn't ours to promise |
| Clean up saliva noise without touching the words around it. | A free mouth de-clicker that works on clicks and lip smacks, even in the middle of a word, so you don't have to edit them out one by one. | Names the tool, the hard case and the time saved |
| Will it sound robotic? It is built to stay natural. | That happens when noise reduction cuts into the voice along with the noise. Ours is trained on speech, so it separates the two. | Explains why ours is different |

## Sound of the writing

- Speak to one person, as "you" and "your recording". Contractions are fine.
- Be calm and specific. Name real things: a laptop fan, hardwood floors, a guest on the phone.
- Treat problems as normal. "Almost everyone makes them" works for mouth clicks because people are embarrassed.
- Prefer one clear sentence to a slogan with a dash and a kicker.
- US spelling.

## Check before you hand it over

- Would the intended reader recognize their problem, or the result they want, in the first line?
- Does every worry come with our answer?
- Is every claim true of the live effect, and is "free" right?
- Is there a technical word a home podcaster wouldn't know, left unexplained?
- If a line leads with a familiar claim, does the next phrase say what makes it ours?
- Read it aloud. If nobody would say it to a friend who records at home, rewrite it.

## Keeping this up to date

When Muhammad corrects a line, work out the general rule behind the correction, tell him what it is, and offer to add it here. Keep additions short, with a before and after.