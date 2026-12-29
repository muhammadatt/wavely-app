/**
 * The invite onboarding's SURVEY FUNNEL: a few intent and segmentation
 * questions, then a plan written back in the visitor's own terms and the
 * trial's offer. Modelled on the survey funnels of consumer apps — one
 * question a screen, a reply to some answers, a short "building your setup"
 * pause and a personal plan (a chain, with a before / after on every step,
 * that opens in the editor) — kept short, and with a
 * Skip on every screen (skipping costs nothing: the invite trial is granted
 * at sign-up, src/auth/offers.js).
 *
 * ⚠ NOTHING HERE IS MADE UP. No "dozens of competitors analysed", no invented
 * stats or testimonials: the building screen lists what the plan really does
 * with the answers, and every claim is about our own effects.
 *
 * Pure (no Vue, no DOM), so the test drives every path.
 */

import { FEATURES } from '../auth/plans.js'

// ── The questions ──────────────────────────────────────────────────────────

/** What the visitor makes: sets the nouns every later screen uses. */
export const MAKING = Object.freeze([
  { id: 'audiobook', title: 'Audiobooks', noun: 'chapters', one: 'chapter', setup: 'audiobooks' },
  { id: 'podcast', title: 'Podcasts', noun: 'episodes', one: 'episode', setup: 'podcasts' },
  { id: 'voiceover', title: 'Voice-over', noun: 'takes', one: 'take', setup: 'voice-over' },
  { id: 'video', title: 'YouTube and video', noun: 'videos', one: 'video', setup: 'videos' },
  { id: 'music', title: 'Music and vocals', noun: 'songs', one: 'song', setup: 'vocals' },
  { id: 'other', title: 'Something else', noun: 'recordings', one: 'recording', setup: 'recordings' },
])

/** Where they record: names the plan (no reply line: the answer moves on by itself). */
export const ROOMS = Object.freeze([
  { id: 'booth', title: 'A treated booth', where: 'recorded in a treated booth' },
  { id: 'home', title: 'A home studio or closet', where: 'recorded at home' },
  { id: 'room', title: 'A regular room', where: 'recorded in a regular room' },
  { id: 'anywhere', title: 'Wherever I can', where: 'recorded on the go' },
])

/**
 * What bothers them (several): each maps to the effect that fixes it.
 *   effect    a marketing page id (src/content/marketing), or null for the chain
 *   samples   which of that page's clips to play, best first, per MAKING id
 *             ('*' for everyone else)
 *   why       the plan card's line, in their words
 *   with      how the plan's lead names it: "recordings with …" (none for
 *             slow editing, which is not a sound)
 */
export const PAINS = Object.freeze([
  {
    id: 'noise', title: 'Hiss, fans or room noise', short: 'background noise', with: 'background noise',
    effect: 'spectral-denoise', samples: { audiobook: ['female', 'viking'], music: ['drums'], '*': ['fan', 'female'] },
    why: 'Removes background noise, reverb and echo for clean, clear sound, even in an untreated room.',
  },
  {
    id: 'echo', title: 'Echo, sounds like a bathroom or empty room', short: 'room echo', with: 'room echo',
    effect: 'dereverb', samples: { '*': ['echo'] },
    why: 'Makes an echoey recording sound closer to the mic, turning the room down under the words as well as between them.',
  },
  {
    id: 'sibilance', title: 'Harsh S sounds', short: 'harsh S sounds', with: 'harsh S sounds',
    effect: 'de-esser', samples: { '*': ['narration', 'male'] },
    why: 'Turns harsh S sounds down hard and leaves softer ones alone. Lisp Guard keeps any S from sounding like a TH.',
  },
  {
    id: 'hum', title: 'Hum or buzz', short: 'hum', with: 'hum',
    effect: 'hum-remover', samples: { '*': ['voice'] },
    why: 'Finds the electrical hum and the buzz above it and takes them out.',
  },
  {
    id: 'levels', title: 'Some parts too loud, others too quiet', short: 'uneven loudness', with: 'uneven loudness',
    effect: 'vox-pressor', samples: { audiobook: ['audiobook', 'audiobook-male'], podcast: ['podcast-female'], music: ['vocal'], '*': ['audiobook', 'podcast-female'] },
    why: 'Evens out a voice that drifts loud and quiet, without sounding squashed.',
  },
  {
    id: 'dull', title: 'Sounds dull or muffled', short: 'a dull sound', with: 'a dull, muffled sound',
    effect: 'air-band', samples: { music: ['acapella', 'acapella-male'], '*': ['female'] },
    why: 'Adds brightness and clarity to a dull voice, without making it harsh.',
  },
  {
    id: 'polish', title: 'Doesn’t sound studio quality yet', short: 'a studio sound', with: 'a sound that isn’t studio quality yet',
    effect: 'vox-pressor', samples: { audiobook: ['audiobook', 'audiobook-male'], podcast: ['podcast-female'], music: ['vocal'], '*': ['audiobook', 'podcast-female'] },
    why: 'A classic studio vocal chain: a fast FET compressor feeds a warm opto compressor to make your voice full and upfront. Built-in de-essing, parallel compression and saturation add detail and polish.',
  },
  {
    id: 'slow', title: 'Editing takes too long', short: 'slow editing',
    effect: null, samples: {},
    why: 'Set up your fixes once in the Effect Chain, then apply them all in one go.',
  },
])

/** What they use now: the plan compares against it. */
export const TOOLS = Object.freeze([
  { id: 'audacity', title: 'Audacity', line: 'Coming from Audacity? Every effect here plays live while you adjust it, with a switch to hear the before and after, so there’s no apply, listen, undo.' },
  { id: 'daw', title: 'A DAW (Reaper, Logic, Audition…)', line: 'Keep your DAW for the edit. Use crisp.fm for the cleanup and the voice chain, then take the file back.' },
  { id: 'rx', title: 'iZotope RX', line: 'If you know RX, SoftRoom Denoiser and DeReverb will feel familiar, in a browser tab.' },
  { id: 'online', title: 'An online enhancer', line: 'Unlike one-click enhancers, you choose each fix and how much of it, and you hear the before and after of every one.' },
  { id: 'nothing', title: 'Nothing yet', line: 'Starting fresh is the easy case: every fix is one effect, with a switch to hear the before and after.' },
])

/** How often they publish: frames the price. */
export const CADENCES = Object.freeze([
  { id: 'weekly', title: 'Every week or more', perMonth: 4 },
  { id: 'monthly', title: 'A few times a month', perMonth: 2 },
  { id: 'sometimes', title: 'Now and then', perMonth: 0 },
])

/** Audiobook narrators only. */
export const ACX = Object.freeze([
  {
    id: 'yes', title: 'Yes, at least once',
    reply: 'That’s common. The last step in your setup aims each chapter at ACX’s loudness range.',
  },
  { id: 'no', title: 'No, all passed', reply: 'Good. Then this is about sounding better, not just passing.' },
  { id: 'notyet', title: 'Not submitted yet', reply: 'Then you can check your levels before the first upload.' },
])

/**
 * The screens, in order. `kind`:
 *   single  one answer, which moves on by itself
 *   multi   several, then Continue
 *   build   the "building your setup" pause
 *   plan    their chain (a before / after on every step) and the offer
 *
 * ⚠ NO BEFORE / AFTER IN THE MIDDLE (owner, December 2026): one screen of it
 * had to pick ONE effect for several problems, and the clip is a demo, not
 * their audio — so every step of the plan carries its own player instead.
 */
const SCREENS = [
  { id: 'making', kind: 'single', title: 'What are you making?', options: MAKING },
  { id: 'room', kind: 'single', title: 'Where do you record?', options: ROOMS },
  { id: 'pains', kind: 'multi', title: 'What gets in the way of a great sound?', sub: 'Pick all that apply.', options: PAINS },
  { id: 'tool', kind: 'single', title: 'What do you use now?', options: TOOLS },
  { id: 'acx', kind: 'single', title: 'Has ACX ever sent a file back?', options: ACX, when: a => a.making === 'audiobook' },
  { id: 'cadence', kind: 'single', title: 'How often do you publish?', options: CADENCES },
  { id: 'build', kind: 'build' },
  { id: 'plan', kind: 'plan' },
]

/** The screens this visitor sees, given their answers so far. */
export function screensFor(answers = {}) {
  return SCREENS.filter(s => (s.when ? s.when(answers) : true))
}

/** The question screens among them (for the progress bar). */
export function questionCount(answers = {}) {
  return screensFor(answers).filter(s => s.kind === 'single' || s.kind === 'multi').length
}

/** The screen after `id` (null at the end). */
export function nextScreen(id, answers = {}) {
  const list = screensFor(answers)
  const i = list.findIndex(s => s.id === id)
  return i >= 0 && i + 1 < list.length ? list[i + 1].id : null
}

/** The screen before `id` that can be gone back to (questions only). */
export function previousScreen(id, answers = {}) {
  const list = screensFor(answers)
  for (let i = list.findIndex(s => s.id === id) - 1; i >= 0; i--) {
    if (list[i].kind !== 'build') return list[i].id
  }
  return null
}

/** The screen definition for `id` (or undefined). */
export function screen(id) {
  return SCREENS.find(s => s.id === id)
}

// ── Reading the answers ────────────────────────────────────────────────────

const byId = (list, id) => list.find(x => x.id === id) ?? null

/** The pains they picked, in the order the question lists them. */
export function pickedPains(answers = {}) {
  const picked = answers.pains ?? []
  return PAINS.filter(p => picked.includes(p.id)).map(p => p.id)
}

/** The reply line under a single-choice answer, or ''. */
export function replyFor(screenId, optionId) {
  const opt = byId(screen(screenId)?.options ?? [], optionId)
  return opt?.reply ?? ''
}

/** "Your setup for audiobooks recorded at home" — the plan's headline. */
export function planTitle(answers = {}) {
  const making = byId(MAKING, answers.making)
  const room = byId(ROOMS, answers.room)
  if (!making && !room) return 'Your setup'
  return `Your setup for ${[making?.setup ?? 'recordings', room?.where].filter(Boolean).join(' ')}`
}

/** "hiss and harsh S sounds", in the order they were listed. */
export function painPhrase(painIds = []) {
  const shorts = PAINS.filter(p => painIds.includes(p.id)).map(p => p.short)
  if (shorts.length <= 1) return shorts[0] ?? ''
  return `${shorts.slice(0, -1).join(', ')} and ${shorts.at(-1)}`
}

/**
 * The plan's lead line. The cards say which problem each step fixes, so the
 * lead does not list them again.
 */
export function planLead(answers = {}) {
  const making = byId(MAKING, answers.making)
  const what = making?.setup ?? 'recordings'
  const order = 'Your audio goes through each effect from top to bottom.'
  const withs = PAINS.filter(p => p.with && (answers.pains ?? []).includes(p.id)).map(p => p.with)
  if (!withs.length) return `We’ve built you a custom audio chain for ${what}. ${order}`
  return `We’ve built you a custom audio chain for treating ${what} with ${listNames(withs)}. ${order}`
}

/** The line comparing against what they use now, or ''. */
export function toolLine(answers = {}) {
  return byId(TOOLS, answers.tool)?.line ?? ''
}

/**
 * Where an effect sits in the chain the plan builds: cleanup first (DeReverb
 * before the denoiser — it models a fixed room, which a denoiser's moving
 * gains are not — CLAUDE.md, DeReverb), then de-essing, then dynamics, then
 * tone, peak control last. An effect not listed sits with the tone stage.
 */
export const CHAIN_ORDER = Object.freeze([
  'dereverb', 'hum-remover', 'spectral-denoise', 'plosive', 'de-esser', 'hf-limiter', 'resonance-suppressor',
  'vox-pressor', 'opto-smooth', 'fet-punch', 'scheps-parallel', 'inflator',
  'manual-eq', 'air-band', 'phatass', 'vocal-saturation', 'saturation-bench', 'soft-clipper',
])

/**
 * The effects that can take a chain slot (registry `chain: true`). Kept here
 * because the registry imports every faceplate, which this page must not;
 * pinned to the registry by test/ui/inviteFunnel.test.js.
 */
export const CHAINABLE = Object.freeze(new Set([
  'soft-clipper', 'opto-smooth', 'fet-punch', 'vox-pressor', 'scheps-parallel', 'inflator', 'manual-eq',
  'voicerx', 'air-band', 'resonance-suppressor', 'phatass', 'vocal-saturation', 'saturation-bench',
  'spectral-denoise', 'dereverb', 'de-esser', 'clip-gain-deesser', 'hf-limiter', 'plosive', 'hum-remover',
]))

/** Effects that run before a chain when they cannot be in one (an offline process). */
const BEFORE_CHAIN = new Set(['noise-reduction', 'auto-leveler'])

const orderOf = (effect) => {
  const i = CHAIN_ORDER.indexOf(effect)
  return i >= 0 ? i : CHAIN_ORDER.indexOf('manual-eq')
}

/**
 * The plan: the steps their audio goes through, in order —
 *   { effect, painIds, why, sampleIds, stage, gift?, forLine? }
 * `stage` is 'chain' for a chain slot, or 'before' / 'after' for an effect
 * that cannot be one (Noise Reduction and the Auto Leveler are offline
 * processes; Loudness Normalize is applied, not played live).
 *
 * The linked gift is in it wherever it belongs. Every problem they picked
 * gets its fix, once (two problems with one fix share a step: uneven
 * loudness and a studio sound are both VoxPressor). "Editing takes too long" adds no step: the chain IS its fix.
 * With no problems picked, the fixes nearly every voice wants.
 */
export function recommend(answers = {}, { gift = null } = {}) {
  const out = []
  const byEffect = new Map()
  const add = (step) => {
    const had = byEffect.get(step.effect)
    if (had) {
      for (const id of step.painIds) if (!had.painIds.includes(id)) had.painIds.push(id)
      return
    }
    byEffect.set(step.effect, step)
    out.push(step)
  }
  const sampleIdsFor = p => p.samples[answers.making] ?? p.samples['*'] ?? []
  const stageOf = effect => (CHAINABLE.has(effect) ? 'chain' : BEFORE_CHAIN.has(effect) ? 'before' : 'after')
  if (gift) add({ effect: gift, painIds: [], why: null, sampleIds: [], stage: stageOf(gift), gift: true })
  let pains = pickedPains(answers).map(id => byId(PAINS, id)).filter(p => p.effect)
  // Nothing picked, or only problems with no effect of their own ("editing
  // takes too long", whose fix is the chain itself): the fixes most voices need.
  if (!pains.length) pains = (DEFAULT_PAINS[answers.making] ?? DEFAULT_PAINS['*']).map(id => byId(PAINS, id))
  // Uneven loudness and a studio sound share VoxPressor: one step, both problems.
  for (const p of pains) {
    add({ effect: p.effect, painIds: [p.id], why: p.why, sampleIds: sampleIdsFor(p), stage: stageOf(p.effect) })
  }
  // Audiobooks always end on the ACX level, after the chain: the step the reply
  // to "Has ACX ever sent a file back?" and the building screen promise.
  if (answers.making === 'audiobook' && !byEffect.has(ACX_STEP.effect)) out.push({ ...ACX_STEP, painIds: [] })
  const rank = { before: 0, chain: 1, after: 2 }
  return out
    .map((step, i) => ({ step, i }))
    .sort((a, b) => rank[a.step.stage] - rank[b.step.stage]
      || (a.step.stage === 'chain' ? orderOf(a.step.effect) - orderOf(b.step.effect) : 0)
      || a.i - b.i)
    .map(({ step }) => step)
}

/** The audiobook plan's last step: Loudness Normalize on the ACX target. */
export const ACX_STEP = Object.freeze({
  effect: 'loudness', stage: 'after', sampleIds: ['audiobook'], forLine: 'For ACX',
  why: 'Brings each chapter’s average loudness into ACX’s range and keeps peaks under its limit, measured the way ACX measures them.',
})

const DEFAULT_PAINS = {
  audiobook: ['noise', 'levels', 'sibilance'],
  podcast: ['levels', 'noise', 'sibilance'],
  music: ['polish', 'sibilance', 'dull'],
  '*': ['noise', 'levels', 'sibilance'],
}

/** The plan's chain slots, in order. */
export function chainSteps(steps = []) {
  return steps.filter(s => s.stage === 'chain')
}

/** The chain's name in the editor ("Setup for audiobooks"). */
export function chainName(answers = {}) {
  const making = byId(MAKING, answers.making)
  return making ? `Setup for ${making.setup}` : 'My crisp.fm setup'
}

/**
 * The plan's chain as a share-link payload (src/audio/shareLink.js), which the
 * editor loads into the rack with the shared-chain card: each slot on, at its
 * plugin's defaults (a demo clip's settings were tuned to that clip, not to
 * their recording). Null with nothing to chain.
 */
export function chainPayload(steps = [], answers = {}) {
  const slots = chainSteps(steps).map(s => ({ plugin: s.effect, active: true, settings: {} }))
  if (!slots.length) return null
  return { v: 1, kind: 'chain', from: 'setup', name: chainName(answers), params: { slots } }
}

/**
 * What the building screen lists — each a real step, from the answers.
 */
export function buildSteps(answers = {}) {
  const making = byId(MAKING, answers.making)
  const pains = painPhrase(answers.pains)
  return [
    pains ? `Matching fixes for ${pains}` : 'Picking the fixes most voices need',
    'Putting them in order as one chain',
    making?.id === 'audiobook' ? 'Adding the ACX loudness target' : `Setting it up for your ${making?.noun ?? 'recordings'}`,
    'Unlocking your week of Pro',
  ]
}

/**
 * "About $1.10 per episode" — the first-year offer per thing they publish, or
 * '' when they publish now and then (or there is no price).
 *
 * @param {number} perMonthMinor  the offer's per-month price in minor units
 * @param {Function} format       (minor, currency) => "$1.10"
 */
export function perItemLine(answers, perMonthMinor, currency, format) {
  const cadence = byId(CADENCES, answers?.cadence)
  const making = byId(MAKING, answers?.making)
  if (!cadence?.perMonth || !Number.isFinite(perMonthMinor) || !making) return ''
  const per = Math.ceil(perMonthMinor / cadence.perMonth)
  return `At ${cadence.perMonth === 4 ? 'four' : 'two'} ${making.noun} a month, that’s about ${format(per, currency)} per ${making.one}.`
}

/** The answers as stored in the account's user metadata (`onboarding`). */
export function storedAnswers(answers = {}, { skipped = false, now = new Date() } = {}) {
  const keep = {}
  for (const k of ['making', 'room', 'tool', 'acx', 'cadence']) {
    if (typeof answers[k] === 'string') keep[k] = answers[k]
  }
  if (Array.isArray(answers.pains)) keep.pains = answers.pains.filter(p => PAINS.some(x => x.id === p))
  keep[skipped ? 'skippedAt' : 'completedAt'] = now.toISOString()
  return keep
}

/** "VoxPressor", "VoxPressor and DeReverb", "A, B and C". */
function listNames(names) {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** The PRO / FREE tag on a plan step, and what it means on hover. */
export function planTag(info) {
  if (info?.plan !== 'pro') return { label: 'Free', title: 'Free to use' }
  return { label: 'Pro', title: info.offline ? 'Pro, included in your trial' : 'Free to hear, Pro to apply' }
}

/**
 * What Pro adds, one row each — every Pro feature a visitor can use today
 * (test/ui/inviteFunnel.test.js checks the list against plans.js, so a new
 * Pro feature that ships has to appear here).
 *
 *   effect  the window id, for the rows that are one effect: a plan that uses
 *           it puts the row near the top with an "In your plan" tag
 *   free    what a free account gets of it: 'preview' (hear it live, no
 *           Apply) or 'none'
 */
export const PRO_ROWS = Object.freeze([
  { feature: 'pluginChainApply', title: 'Effect Chain', text: 'Apply several effects at once, with one undo, then run the same chain on your next file.', free: 'preview' },
  { feature: 'noiseReduction', effect: 'noise-reduction', text: 'Takes out hiss, fans and room noise and keeps your voice natural.', free: 'none' },
  { feature: 'voxPressor', effect: 'vox-pressor', text: 'A full, polished voice from one window: loud moments come down, quiet ones come up.', free: 'preview' },
  { feature: 'dereverb', effect: 'dereverb', text: 'Makes an echoey recording sound closer to the mic.', free: 'preview' },
  { feature: 'autoLevel', effect: 'auto-leveler', text: 'Brings quiet sentences up and loud ones down, with nothing squashed.', free: 'none' },
  { feature: 'shareListen', title: 'Before / after links', text: 'Send anyone a page that plays your recording before and after.', free: 'none' },
])

/** What every account keeps, paid or not. */
export const FREE_ROWS = Object.freeze([
  { id: 'editor', title: 'The full editor', text: 'Cut, trim and fade, then save as WAV, FLAC or MP3.' },
  { id: 'effects', title: 'All the other effects', text: 'LA Vintage 2A, Satin De-Esser, SoftRoom Denoiser, EQ and more, applied one at a time.' },
  { id: 'presets', feature: 'savePresets', title: 'Saved presets and chains', text: 'Your settings, kept in your account.' },
])

/**
 * The offer's Free / Pro table for THIS plan: the chain first (it names their
 * steps when they have a chain), then the Pro effects their plan uses, then
 * the rest of Pro.
 *
 * @param {Array<{ effect: string, stage: string }>} cards
 * @returns {{ pro: Array<{ id, title, text, free, inPlan }>, free: Array<{ id, title, text }> }}
 */
export function offerTable(cards = []) {
  const chain = cards.filter(c => c.stage === 'chain').length
  const used = new Set(cards.map(c => c.effect))
  const rows = PRO_ROWS.map(r => {
    const isChain = r.feature === 'pluginChainApply'
    return {
      id: r.feature,
      title: r.title ?? FEATURES[r.feature].label,
      text: isChain && chain > 1
        ? `Apply all ${chain} steps of your chain at once, with one undo, then run it on your next file.`
        : r.text,
      free: r.free,
      inPlan: isChain ? chain > 1 : used.has(r.effect),
    }
  })
  const [chainRow, ...effects] = rows
  return {
    pro: [chainRow, ...effects.filter(r => r.inPlan), ...effects.filter(r => !r.inPlan)],
    free: FREE_ROWS.map(({ id, title, text }) => ({ id, title, text })),
  }
}
