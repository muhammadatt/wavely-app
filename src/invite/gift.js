/**
 * What an invite's gift is in THIS build, and the editor link that delivers it.
 *
 * A gift is one of two things (supabase/migrations/…_invites.sql):
 *   plugin  an effect as it ships — the page shows its name, what it is for,
 *           its faceplate and the effect page's own before / after;
 *   chain   a saved Plugin Chain (a one-slot chain for "this plugin at these
 *           settings") — the page lists what is in it.
 *
 * Delivery reuses the editor's existing doors, so nothing new decides what an
 * editor link may do:
 *   plugin + demo clip   `/?try=<slug>&clip=<sample>` (useTryOut: one click
 *                        loads the clip with the effect on and plays)
 *   plugin + own file    `/?open=<slug>&handoff=<key>` (opened on arrival)
 *   plugin, no file yet  `/?open=<slug>` (the card asks for the file)
 *   chain                `#share=<code>` (useSharedLink: a card to Load it,
 *                        or Save it to "my chains"), plus
 *                        `?open=file&handoff=<key>` for an own file.
 *
 * Pure: the build's marketing audio manifests are passed in (`audio`), so the
 * test runs without Vite.
 */
import { MARKETING, marketingTitle, marketingUrl, openUrl, openFileUrl, publishedMarketingIds, tryOutUrl, TRY_OUT_FIRST_STEP } from '../content/marketing/index.js'
import { HELP_META, helpSlug } from '../content/help/meta.js'

/** Which effect a gift's sample comes from, for a chain: none (it would play without the chain). */
function sampleFor(windowId, audio) {
  const meta = MARKETING[windowId]
  for (const s of meta?.samples ?? []) {
    const a = audio?.[windowId]?.samples?.[s.id]
    if (a) return { id: s.id, title: s.title, text: s.text ?? '', audio: a }
  }
  return null
}

/** A chain slot's plugin name, or null for one this build does not ship. */
function slotName(slot, devBuild) {
  const id = typeof slot?.plugin === 'string' ? slot.plugin : ''
  const meta = HELP_META[id]
  if (!meta || (!devBuild && meta.release === 'dev')) return null
  return meta.title
}

/**
 * The gift as the page draws it, or null when nothing in it exists here:
 *   { kind, title, blurb,
 *     effect:  { id, name, href, eyebrow, headline, face } | null   (plugin)
 *     plugins: ['LA Vintage 2A', …]                                 (chain)
 *     sample:  { id, title, text, audio } | null }
 */
export function describeGift(gift, { audio = {}, devBuild = false } = {}) {
  if (!gift) return null
  if (gift.kind === 'plugin') {
    const id = gift.pluginId
    if (!publishedMarketingIds(devBuild).includes(id)) return null
    const m = MARKETING[id]
    return {
      kind: 'plugin',
      title: gift.title,
      blurb: gift.blurb,
      effect: {
        id,
        name: marketingTitle(id),
        href: marketingUrl(id),
        eyebrow: m.eyebrow ?? '',
        headline: m.headline ?? '',
        face: `/help/shots/${helpSlug(id)}/face.jpg`,
        // Normalize, Loudness and Hum Remover are heard after a button press.
        firstStep: TRY_OUT_FIRST_STEP[id] ?? null,
      },
      plugins: [],
      sample: sampleFor(id, audio),
    }
  }
  if (gift.kind === 'chain') {
    const slots = (gift.chain?.slots ?? []).filter(s => s?.active !== false)
    const plugins = slots.map(s => slotName(s, devBuild)).filter(Boolean)
    if (!plugins.length) return null
    return { kind: 'chain', title: gift.title, blurb: gift.blurb, effect: null, plugins, sample: null }
  }
  return null
}

/**
 * The editor link for a described gift and the visitor's choice:
 *   'demo'  the effect page's clip (plugin gifts with a sample only)
 *   'file'  their own recording, parked under `handoffKey` (fileHandoff.js)
 *   'later' the editor with the gift ready and no audio yet
 * A chain needs its share code (`encodeShare`, async, so the caller makes it).
 */
export function giftEditorHref(described, choice, { handoffKey = null, shareCode = null } = {}) {
  if (!described) return '/'
  if (described.kind === 'plugin') {
    const id = described.effect.id
    if (choice === 'demo' && described.sample) return tryOutUrl(id, described.sample.id)
    if (choice === 'file' && handoffKey) return openUrl(id, handoffKey)
    return openUrl(id)
  }
  const hash = shareCode ? `#share=${shareCode}` : ''
  if (choice === 'file' && handoffKey) return `${openFileUrl(handoffKey)}${hash}`
  return `/${hash}`
}

/** The saved-chain share payload for a chain gift (audio/shareLink.js `normalizeShare`). */
export function giftSharePayload(gift) {
  if (gift?.kind !== 'chain') return null
  return { v: 1, kind: 'chain', name: gift.title, params: { slots: gift.chain.slots } }
}
