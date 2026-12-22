/**
 * The invite page's gift, in THIS build, and the editor link that delivers it.
 *
 * The page is reusable (no per-commenter setup), so the gift is one of:
 *   an effect   named by the link's optional slug (`/hi/@x/room-denoise`) —
 *               the page shows its name, faceplate and the effect page's own
 *               before / after — or, after the survey (funnel.js), the effect
 *               the visitor's plan leads with;
 *   nothing     the bare link: a generic gift card, and the editor opens with
 *               the visitor's recording (or nothing) and no effect.
 *
 * Delivery reuses the editor's existing doors:
 *   effect + demo clip   `/?try=<slug>&clip=<sample>` (useTryOut)
 *   effect + own file    `/?open=<slug>&handoff=<key>` (opened on arrival)
 *   effect, no file yet  `/?open=<slug>` (the card asks for the file)
 *   no effect + file     `/?open=file&handoff=<key>`
 *   no effect, no file   `/`
 *
 * Pure: the build's marketing audio manifests are passed in (`audio`), so the
 * test runs without Vite.
 */
import { MARKETING, marketingIdForSlug, marketingTitle, marketingUrl, openUrl, openFileUrl, publishedMarketingIds, tryOutUrl, TRY_OUT_FIRST_STEP } from '../content/marketing/index.js'
import { helpSlug } from '../content/help/meta.js'
import { requiredPlan, isOffline } from '../auth/plans.js'

function sampleFor(windowId, audio, prefer = []) {
  const all = MARKETING[windowId]?.samples ?? []
  // Preferred clips first (the survey's pick for this visitor), then the rest.
  const ordered = [...prefer.map(id => all.find(s => s.id === id)).filter(Boolean), ...all]
  for (const s of ordered) {
    const a = audio?.[windowId]?.samples?.[s.id]
    if (a) return { id: s.id, title: s.title, text: s.text ?? '', audio: a }
  }
  return null
}

const faceOf = id => `/help/shots/${helpSlug(id)}/face.jpg`

/**
 * Where a faceplate is cropped when the plan frames every one at the same
 * shape (CSS object-position; default the top centre). Only the ones whose
 * telling controls sit off-centre are listed.
 */
const FACE_FOCUS = { 'spectral-denoise': '0% 0%' }

/**
 * An effect as the page draws it, or null when this build has no page for it:
 *   { id, name, href, eyebrow, headline, face, faceFocus, firstStep, sample }
 */
export function describeEffect(windowId, { audio = {}, devBuild = false, preferSamples = [] } = {}) {
  if (!windowId || !publishedMarketingIds(devBuild).includes(windowId)) return null
  const m = MARKETING[windowId]
  return {
    id: windowId,
    name: marketingTitle(windowId),
    href: marketingUrl(windowId),
    eyebrow: m.eyebrow ?? '',
    headline: m.headline ?? '',
    face: faceOf(windowId),
    faceFocus: FACE_FOCUS[windowId] ?? '50% 0%',
    // Normalize, Loudness and Hum Remover are heard after a button press.
    firstStep: TRY_OUT_FIRST_STEP[windowId] ?? null,
    sample: sampleFor(windowId, audio, preferSamples),
    // 'free' or the plan its Apply needs (the effect page's plan line);
    // offline = Pro outright, with no free preview.
    plan: m.feature ? requiredPlan(m.feature) : 'free',
    offline: m.feature ? isOffline(m.feature) : false,
  }
}

/** The effect a link's slug names (old slugs included), or null. */
export function effectForSlug(slug, opts = {}) {
  return slug ? describeEffect(marketingIdForSlug(slug), opts) : null
}

/** Every effect a visitor can pick ("Which plugin was it?"), by name. */
export function effectChoices(devBuild = false) {
  return publishedMarketingIds(devBuild)
    .map(id => ({ id, name: marketingTitle(id) }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** A few faceplates for the generic gift card: the first that this build publishes. */
const SHOWCASE = ['spectral-denoise', 'opto-smooth', 'de-esser', 'phatass']
export function showcaseFaces(devBuild = false) {
  const ids = publishedMarketingIds(devBuild)
  return SHOWCASE.filter(id => ids.includes(id)).map(id => ({ id, name: marketingTitle(id), face: faceOf(id) }))
}

/**
 * The editor link for the visitor's choice:
 *   'demo'  the effect page's clip (an effect with a sample only)
 *   'file'  their own recording, parked under `handoffKey` (fileHandoff.js)
 *   'later' the editor with no audio yet
 */
export function giftEditorHref(effect, choice, { handoffKey = null } = {}) {
  if (!effect) return choice === 'file' && handoffKey ? openFileUrl(handoffKey) : '/'
  if (choice === 'demo' && effect.sample) return tryOutUrl(effect.id, effect.sample.id)
  if (choice === 'file' && handoffKey) return openUrl(effect.id, handoffKey)
  return openUrl(effect.id)
}
