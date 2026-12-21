/**
 * The invite onboarding's SURVEY FUNNEL: a few intent and segmentation
 * questions, then a plan written back in the visitor's own terms and the
 * trial's offer. Modelled on the survey funnels of consumer apps — one
 * question a screen, a line that answers each answer, a proof screen, a short
 * "building your setup" pause and a personal plan — kept short, and with a
 * Skip on every screen (skipping costs nothing: the invite trial is granted
 * at sign-up, src/auth/offers.js).
 *
 * ⚠ NOTHING HERE IS MADE UP. No "dozens of competitors analysed", no invented
 * stats or testimonials: the building screen lists what the plan really does
 * with the answers, and every claim is about our own effects.
 *
 * Pure (no Vue, no DOM), so the test drives every path.
 */

// ── The questions ──────────────────────────────────────────────────────────

/** What the visitor makes: sets the nouns every later screen uses. */
export const MAKING = Object.freeze([
  { id: 'audiobook', title: 'Audiobooks', noun: 'chapters', one: 'chapter', setup: 'audiobooks' },
  { id: 'podcast', title: 'Podcasts', noun: 'episodes', one: 'episode', setup: 'podcasts' },
  { id: 'voiceover', title: 'Voice-over', noun: 'takes', one: 'take', setup: 'voice-over' },
  { id: 'video', title: 'YouTube and video', noun: 'videos', one: 'video', setup: 'video voice' },
  { id: 'music', title: 'Music and vocals', noun: 'songs', one: 'song', setup: 'vocals' },
  { id: 'other', title: 'Something else', noun: 'recordings', one: 'recording', setup: 'recordings' },
])

/** Where they record: how much rescue the sound needs. */
export const ROOMS = Object.freeze([
  {
    id: 'booth', title: 'A treated booth', adjective: 'booth-recorded', build: 'Keeping the processing light for a treated booth',
    reply: 'Nice. A treated booth means the processing can stay light: polish, not rescue.',
  },
  {
    id: 'home', title: 'A home studio or closet', adjective: 'home-studio', build: 'Tuning them for a home studio',
    reply: 'Most of the voices we hear from record there. Foam and blankets get you most of the way; the last bit is what crisp.fm is for.',
  },
  {
    id: 'room', title: 'A regular room', adjective: 'everyday-room', build: 'Adding what an untreated room needs',
    reply: 'A plain room puts echo and background noise on everything. It’s also the most fixable thing on this list.',
  },
  {
    id: 'anywhere', title: 'Wherever I can', adjective: 'on-the-go', build: 'Choosing fixes that adapt to changing noise',
    reply: 'A different place means different noise every time, so you want fixes that adapt to it rather than one preset.',
  },
])

/**
 * What bothers them (several): each maps to the effect that fixes it.
 *   effect    a marketing page id (src/content/marketing), or null for the chain
 *   samples   which of that page's clips to play, best first, per MAKING id
 *             ('*' for everyone else)
 *   why       the plan card's line, in their words
 */
export const PAINS = Object.freeze([
  {
    id: 'noise', title: 'Hiss, fans or room noise', short: 'background noise',
    effect: 'spectral-denoise', samples: { audiobook: ['female', 'viking'], music: ['drums'], '*': ['fan', 'female'] },
    why: 'Learns the noise in your pauses and takes it out under the voice, live, while you listen.',
  },
  {
    id: 'echo', title: 'Room echo', short: 'room echo',
    effect: 'dereverb', samples: { '*': ['echo'] },
    why: 'Pulls the room off the voice so it sounds close to the mic, not across the room.',
  },
  {
    id: 'sibilance', title: 'Harsh S sounds', short: 'harsh S sounds',
    effect: 'de-esser', samples: { '*': ['narration', 'male'] },
    why: 'Softens each S on its own and leaves the rest of the word alone.',
  },
  {
    id: 'hum', title: 'Hum or buzz', short: 'hum',
    effect: 'hum-remover', samples: { '*': ['voice'] },
    why: 'Finds the mains hum and its harmonics and notches them out.',
  },
  {
    id: 'levels', title: 'Quiet and loud bits', short: 'uneven levels',
    effect: 'vox-pressor', samples: { audiobook: ['audiobook', 'audiobook-male'], podcast: ['podcast-female'], music: ['vocal'], '*': ['audiobook', 'podcast-female'] },
    why: 'Catches the peaks, levels the body and keeps the voice up front: a vocal chain in one window.',
  },
  {
    id: 'dull', title: 'Sounds thin or dull', short: 'a dull sound',
    effect: 'air-band', samples: { music: ['acapella', 'acapella-male'], '*': ['female'] },
    why: 'Opens up the top end so the voice sounds clear without getting harsh.',
  },
  {
    id: 'polish', title: 'Doesn’t sound “pro”', short: 'a sound that isn’t pro yet',
    effect: 'opto-smooth', samples: { music: ['acapella', 'music'], '*': ['soft', 'parallel'] },
    why: 'The smooth, even leveling studios put on voices, with a warm character of its own.',
  },
  {
    id: 'slow', title: 'Editing takes too long', short: 'slow editing',
    effect: null, samples: {},
    why: 'Stack your fixes once in the Effect Chain and run the whole chain on every file in one go.',
  },
])

/**
 * The order the plan lists fixes in — the order to USE them, which is not the
 * order the question shows them: DeReverb models a fixed room and goes before
 * a denoiser's moving gains, cleanup before tone, the chain last
 * (CLAUDE.md, DeReverb: "run it before Spectral Denoise and compression").
 */
export const FIX_ORDER = Object.freeze(['echo', 'hum', 'noise', 'sibilance', 'levels', 'polish', 'dull', 'slow'])

/** What they use now: the plan compares against it. */
export const TOOLS = Object.freeze([
  { id: 'audacity', title: 'Audacity', line: 'Coming from Audacity? Same idea: open, fix, export. But every effect plays live while you turn the knob, so you hear it before you commit.' },
  { id: 'daw', title: 'A DAW (Reaper, Logic, Audition…)', line: 'Keep your DAW for the edit. Use crisp.fm for the cleanup and the voice chain, then take the file back.' },
  { id: 'rx', title: 'iZotope RX', line: 'If you know RX, Room Denoise and DeReverb will feel familiar, in a browser tab and at a fraction of the price.' },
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
    reply: 'That’s common. Most rejections come down to background noise and the level, and your setup below covers the level for ACX.',
  },
  { id: 'no', title: 'No, all passed', reply: 'Good. Then this is about sounding better, not just passing.' },
  { id: 'notyet', title: 'Not submitted yet', reply: 'Then you can get it right before the first upload.' },
])

/**
 * The screens, in order. `kind`:
 *   single  one answer, which moves on by itself
 *   multi   several, then Continue
 *   proof   the before / after for their top problem
 *   build   the "building your setup" pause
 *   plan    the plan and the offer
 */
const SCREENS = [
  { id: 'making', kind: 'single', title: 'What are you making?', options: MAKING },
  { id: 'room', kind: 'single', title: 'Where do you record?', options: ROOMS },
  { id: 'pains', kind: 'multi', title: 'What gets in the way of a great sound?', sub: 'Pick all that apply.', options: PAINS },
  { id: 'proof', kind: 'proof' },
  { id: 'tool', kind: 'single', title: 'What do you use now?', options: TOOLS },
  { id: 'acx', kind: 'single', title: 'Has ACX ever sent a file back?', options: ACX, when: a => a.making === 'audiobook' },
  { id: 'cadence', kind: 'single', title: 'How often do you publish?', options: CADENCES },
  { id: 'build', kind: 'build' },
  { id: 'plan', kind: 'plan' },
]

/** The screens this visitor sees, given their answers so far. */
export function screensFor(answers = {}, { hasProof = true } = {}) {
  return SCREENS.filter(s => (s.when ? s.when(answers) : true) && (s.id !== 'proof' || hasProof))
}

/** The question screens among them (for the progress bar). */
export function questionCount(answers = {}) {
  return screensFor(answers).filter(s => s.kind === 'single' || s.kind === 'multi').length
}

/** The screen after `id` (null at the end). */
export function nextScreen(id, answers = {}, opts = {}) {
  const list = screensFor(answers, opts)
  const i = list.findIndex(s => s.id === id)
  return i >= 0 && i + 1 < list.length ? list[i + 1].id : null
}

/** The screen before `id` that can be gone back to (questions and the proof only). */
export function previousScreen(id, answers = {}, opts = {}) {
  const list = screensFor(answers, opts)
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

/** The reply line under a single-choice answer, or ''. */
export function replyFor(screenId, optionId) {
  const opt = byId(screen(screenId)?.options ?? [], optionId)
  return opt?.reply ?? ''
}

/** "Your setup for home-studio audiobooks" — the plan's headline. */
export function planTitle(answers = {}) {
  const making = byId(MAKING, answers.making)
  const room = byId(ROOMS, answers.room)
  if (!making && !room) return 'Your setup'
  return `Your setup for ${[room?.adjective, making?.setup ?? 'recordings'].filter(Boolean).join(' ')}`
}

/** "hiss and harsh S sounds", in the order they were listed. */
export function painPhrase(painIds = []) {
  const shorts = PAINS.filter(p => painIds.includes(p.id)).map(p => p.short)
  if (shorts.length <= 1) return shorts[0] ?? ''
  return `${shorts.slice(0, -1).join(', ')} and ${shorts.at(-1)}`
}

/** The plan's lead paragraph. */
export function planLead(answers = {}) {
  const pains = painPhrase(answers.pains)
  const making = byId(MAKING, answers.making)
  const what = making ? `your ${making.noun}` : 'your recordings'
  if (!pains) return `Here’s where to start with ${what}, and what your free week of Pro unlocks.`
  const many = (answers.pains ?? []).filter(id => PAINS.some(p => p.id === id)).length > 1
  return `You said ${pains} ${many ? 'get' : 'gets'} in the way of ${what}. Here’s what fixes ${many ? 'them' : 'it'}, in the order to use ${many ? 'them' : 'it'}.`
}

/** The line comparing against what they use now, or ''. */
export function toolLine(answers = {}) {
  return byId(TOOLS, answers.tool)?.line ?? ''
}

/**
 * Which windows are Pro to APPLY (src/auth/plans.js features). Kept here as a
 * table — the registry imports every faceplate, which this page must not —
 * and pinned to plans.js by test/ui/inviteFunnel.test.js.
 */
export const PRO_EFFECTS = Object.freeze({
  'vox-pressor': 'voxPressor',
  dereverb: 'dereverb',
  'noise-reduction': 'noiseReduction',
  'auto-leveler': 'autoLevel',
})

/**
 * Up to `max` plan cards for the answers, best first:
 *   { painId, effect (a window id or null for the chain), why, pro, sampleIds }
 * The linked gift (an effect named by the invite link) leads when given.
 * Effects are not repeated; with no pains, a sensible default per segment.
 */
export function recommend(answers = {}, { gift = null, max = 3 } = {}) {
  const out = []
  const seen = new Set()
  const add = (card) => {
    if (out.length >= max) return
    const key = card.effect ?? 'chain'
    if (seen.has(key)) return
    seen.add(key)
    out.push(card)
  }
  if (gift) add({ painId: null, effect: gift, why: null, pro: !!PRO_EFFECTS[gift], sampleIds: [], gift: true })
  const pains = FIX_ORDER.filter(id => (answers.pains ?? []).includes(id)).map(id => byId(PAINS, id))
  for (const p of pains) {
    add({
      painId: p.id, effect: p.effect, why: p.why,
      pro: p.effect ? !!PRO_EFFECTS[p.effect] : true,
      sampleIds: p.samples[answers.making] ?? p.samples['*'] ?? [],
    })
  }
  if (!pains.length) {
    // Nothing picked: the fixes nearly every voice wants.
    for (const id of DEFAULT_PAINS[answers.making] ?? DEFAULT_PAINS['*']) {
      const p = byId(PAINS, id)
      add({ painId: p.id, effect: p.effect, why: p.why, pro: !!PRO_EFFECTS[p.effect], sampleIds: p.samples[answers.making] ?? p.samples['*'] ?? [] })
    }
  }
  // Audiobooks always end on the ACX level: the step the reply to "Has ACX
  // ever sent a file back?" and the building screen promise. It comes last
  // (the order to use them) and on top of `max`.
  if (answers.making === 'audiobook' && !seen.has(ACX_CARD.effect)) out.push({ ...ACX_CARD })
  return out
}

/** The audiobook plan's last card: Loudness Normalize on the ACX target. */
export const ACX_CARD = Object.freeze({
  painId: null, effect: 'loudness', pro: false, sampleIds: ['audiobook'], forLine: 'For ACX',
  why: 'Sets each chapter to ACX’s loudness and keeps the peaks under its ceiling, measured the way ACX measures them.',
})

const DEFAULT_PAINS = {
  audiobook: ['noise', 'levels', 'sibilance'],
  podcast: ['levels', 'noise', 'sibilance'],
  music: ['polish', 'sibilance', 'dull'],
  '*': ['noise', 'levels', 'polish'],
}

/** The first effect a set of cards points at (for the proof and the editor), or null. */
export function leadEffect(cards = []) {
  return cards.find(c => c.effect)?.effect ?? null
}

/**
 * What the building screen lists — each a real step, from the answers.
 */
export function buildSteps(answers = {}) {
  const making = byId(MAKING, answers.making)
  const room = byId(ROOMS, answers.room)
  const pains = painPhrase(answers.pains)
  return [
    pains ? `Matching fixes for ${pains}` : 'Picking the fixes most voices need',
    room?.build ?? 'Setting up the effects',
    making?.id === 'audiobook' ? 'Adding the ACX loudness target' : `Lining them up for your ${making?.noun ?? 'recordings'}`,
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
