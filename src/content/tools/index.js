/**
 * TASK landing pages — `/tools/<slug>/`, one page per search phrase ("de-ess
 * audio online", "remove hum from audio"), each a door into ONE effect.
 *
 * ── WHY A SECOND SET OF PAGES ───────────────────────────────────────────────
 * The effect pages (`/effects/<slug>/`, `src/content/marketing/`) are named
 * after the PRODUCT ("LA Vintage 2A") and sell it to someone who already wants
 * a compressor. Nobody searches for the product name; they search for the TASK.
 * A tool page is named after the task, answers it in the words people search
 * with, and hands the visitor's own file straight to the editor with the
 * effect open (owner, November 2026: "Promote the product, not side tools" —
 * these pages ARE the product, entered by task).
 *
 * ── WHAT IT REUSES ──────────────────────────────────────────────────────────
 * The effect page's rendered before / after (`src/content/marketing/audio/`,
 * `npm run marketing:render`) — a tool page names the effect and one of its
 * samples and renders nothing of its own — and the effect page's try-out link
 * (`tryOutUrl`). The upload goes through `src/platform/fileHandoff.js` and
 * `openUrl` / `openFromSearch` in the marketing index.
 *
 * ── THE SHAPE ───────────────────────────────────────────────────────────────
 *
 *   effect     string    The effect's window id (a MARKETING key). Required
 *   sample     string    One of that effect's sample ids, for the A/B player
 *                        and the "try it on a sample" link. Optional: no
 *                        rendered audio = no player (the page still works)
 *   feature    string|null  Optional override of the effect's plan feature for
 *                        the pricing line (null = free). Absent = the effect's
 *   release    'dev'     Optional: dev builds only (a page promising something
 *                        production does not have yet)
 *   name       string    Short task name for the related-tools rows ("De-ess audio")
 *   blurb      string    One line under it in those rows, no full stop
 *   icon       string    A glyph from `src/ui/icons.js` for the rows' tile
 *   keyword    string    The search phrase the page is for. NOT shown — the
 *                        record of what the page targets; one page per phrase
 *   also       string[]  Close variants the same page should rank for. NOT shown
 *   title      string    <title>, ≤ ~65 characters: phrase first, then the promise
 *   h1         string    The phrase as a heading
 *   subhead    string    One or two sentences under it: the outcome, then "Free, in your browser."
 *   description string   ≤ 160 characters, for <meta name="description">
 *   howTo      string    The steps' heading, "How to <the task>" (owner, November
 *                        2026: the phrase again, in the words people search with)
 *   demo       string    The illustrations' waveform kind (`DEMO_KINDS` in
 *                        `src/tools/illustration.js`): what the drawn before / after shows
 *   mini       { name: [lead, tail], knobs: [[label, 0–100, shown?], …2], accent? }
 *                        The hero's small floating plugin window, drawn in the template's
 *                        pre-Modula faceplate style (lamp, letter-spaced name, ON pill,
 *                        machined-cap knobs printing `shown` or the position). MADE UP on
 *                        purpose (owner, November 2026) — an illustration, not the shipping
 *                        panel, so it need not match the effect's real controls
 *   result     string    What the effect did, a few words ("Sibilance smoothed"): the
 *                        hero's toast and step 3's chip. Never a count or a figure — the
 *                        illustrations are drawn, not measured
 *   steps      [{ title, text }]   Exactly 3: drop the file → adjust → apply and save.
 *                        Each is illustrated (the design's drawings): a file dropped
 *                        on the zone, before / after tracks, the saved toast
 *   faq        [{ q, a }]          3–6, written as people ask them. Emitted as
 *                        FAQPage JSON-LD too, so answers must stand alone
 *   related    string[]  2–4 other tool slugs, listed first; the row of related
 *                        tools is topped up to 6 from the rest (design, November 2026)
 *
 * ── RULES ───────────────────────────────────────────────────────────────────
 * One page per INTENT, not per spelling: "remove hiss" and "remove background
 * noise" are one page unless the fix is different. Thin near-duplicates are
 * what search engines now demote. Every claim must be one the effect keeps
 * (CLAUDE.md is the record), and the pricing line comes from `plans.js`, never
 * the copy — a page whose effect is Pro says so in the hero.
 */

import deEssAudio from './de-ess-audio.js'
import normalizeAudio from './normalize-audio.js'
import makeAudioLouder from './make-audio-louder.js'
import compressVocals from './compress-vocals.js'
import removeHum from './remove-hum-from-audio.js'
import addWarmth from './add-warmth-to-vocals.js'
import makeVoiceClearer from './make-voice-clearer.js'
import reduceHarsh from './reduce-harsh-audio.js'
import removeEcho from './remove-echo-from-audio.js'
import removeNoise from './remove-background-noise.js'
import { MARKETING, publishedMarketingIds } from '../marketing/index.js'

/** Slug → page, in the order the index lists them. */
export const TOOLS = {
  'remove-background-noise': removeNoise,
  'remove-echo-from-audio': removeEcho,
  'de-ess-audio': deEssAudio,
  'normalize-audio': normalizeAudio,
  'make-audio-louder': makeAudioLouder,
  'compress-vocals': compressVocals,
  'remove-hum-from-audio': removeHum,
  'add-warmth-to-vocals': addWarmth,
  'make-voice-clearer': makeVoiceClearer,
  'reduce-harsh-audio': reduceHarsh,
}

/**
 * The index's sections (owner, November 2026: the section is "Enhance audio",
 * not "Tools" — these pages are jobs a recording needs, not separate tools).
 * Every page sits in exactly one group (tested); the headings name the
 * problem or the goal in the words people use, which doubles as link text.
 */
export const TOOL_GROUPS = [
  { id: 'noise', title: 'Noise, echo and hum', slugs: ['remove-background-noise', 'remove-echo-from-audio', 'remove-hum-from-audio'] },
  { id: 'harsh', title: 'Harsh or hissy', slugs: ['de-ess-audio', 'reduce-harsh-audio'] },
  { id: 'level', title: 'Level and dynamics', slugs: ['normalize-audio', 'make-audio-louder', 'compress-vocals'] },
  { id: 'tone', title: 'Tone and warmth', slugs: ['add-warmth-to-vocals', 'make-voice-clearer'] },
]

/** The groups with only the pages this build publishes; a group left empty is dropped. */
export function groupedTools(published) {
  return TOOL_GROUPS
    .map(g => ({ ...g, slugs: g.slugs.filter(s => published.includes(s)) }))
    .filter(g => g.slugs.length)
}

/** The page's URL. Trailing slash: built as `tools/<slug>/index.html`. */
export function toolUrl(slug) {
  return `/tools/${slug}/`
}

/**
 * The slugs with a page in this build: not dev-only (unless a dev build), and
 * pointing at an effect this build publishes — a page that sends visitors to
 * an effect production hides would be a dead end.
 */
export function publishedToolSlugs(devBuild) {
  const effects = new Set(publishedMarketingIds(devBuild))
  return Object.keys(TOOLS).filter((s) => {
    const t = TOOLS[s]
    return (devBuild || t.release !== 'dev') && effects.has(t.effect)
  })
}

/** The plan feature that prices the page: its own override, else its effect's. */
export function toolFeature(slug) {
  const t = TOOLS[slug]
  return 'feature' in t ? t.feature : (MARKETING[t.effect]?.feature ?? null)
}

/** The page's <title>. */
export function toolPageTitle(slug) {
  return `${TOOLS[slug].title} | crisp.fm`
}

/** The related-tools rows: the page's own picks first, then others, up to `count`. */
export function relatedTools(slug, published, count = 6) {
  const own = (TOOLS[slug]?.related ?? []).filter(s => s !== slug && published.includes(s))
  const rest = published.filter(s => s !== slug && !own.includes(s))
  return [...own, ...rest].slice(0, count)
}

/** schema.org FAQPage for the page's questions. */
export function toolFaqLd(slug) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: TOOLS[slug].faq.map(f => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a },
    })),
  }
}
