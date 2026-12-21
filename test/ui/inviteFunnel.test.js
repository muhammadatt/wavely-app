/**
 * The invite survey funnel (src/invite/funnel.js): the path through the
 * screens, the plan it writes from the answers, and its links to the rest of
 * the product (effects that ship, clips that exist, plan features).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  screensFor, nextScreen, previousScreen, optionsFor, topPain, pickedPains, questionCount, replyFor, recommend, leadEffect,
  planTitle, planLead, painPhrase, toolLine, buildSteps, perItemLine, storedAnswers,
  MAKING, ROOMS, PAINS, TOOLS, CADENCES, ACX, PRO_EFFECTS, FIX_ORDER, ACX_CARD,
} from '../../src/invite/funnel.js'
import { FEATURES, requiredPlan } from '../../src/auth/plans.js'
import { MARKETING, publishedMarketingIds } from '../../src/content/marketing/index.js'

const ids = screens => screens.map(s => s.id)

test('the path: five questions, a sixth for audiobooks, and no proof without a clip', () => {
  assert.deepEqual(ids(screensFor({})), ['making', 'room', 'pains', 'proof', 'tool', 'cadence', 'build', 'plan'])
  assert.deepEqual(ids(screensFor({ making: 'audiobook' })), ['making', 'room', 'pains', 'proof', 'tool', 'acx', 'cadence', 'build', 'plan'])
  assert.deepEqual(ids(screensFor({}, { hasProof: false })), ['making', 'room', 'pains', 'tool', 'cadence', 'build', 'plan'])
  // Several problems: which matters most, before the proof.
  assert.deepEqual(ids(screensFor({ pains: ['noise', 'hum'] })), ['making', 'room', 'pains', 'top', 'proof', 'tool', 'cadence', 'build', 'plan'])
  assert.equal(ids(screensFor({ pains: ['noise'] })).includes('top'), false)
  assert.equal(questionCount({ pains: ['noise', 'hum'] }), 6)
  assert.equal(questionCount({}), 5)
  assert.equal(questionCount({ making: 'audiobook' }), 6)
  assert.equal(nextScreen('tool', { making: 'audiobook' }), 'acx')
  assert.equal(nextScreen('tool', { making: 'podcast' }), 'cadence')
  assert.equal(nextScreen('pains', {}, { hasProof: false }), 'tool')
  assert.equal(nextScreen('plan', {}), null)
  // Back skips the building pause and never goes before the first question.
  assert.equal(previousScreen('plan', {}), 'cadence')
  assert.equal(previousScreen('making', {}), null)
})

test('every answer list has unique ids, and the reply lines are where they should be', () => {
  for (const list of [MAKING, ROOMS, PAINS, TOOLS, CADENCES, ACX]) {
    assert.equal(new Set(list.map(o => o.id)).size, list.length)
  }
  for (const r of ROOMS) assert.equal(replyFor('room', r.id), '', r.id)
  for (const a of ACX) assert.ok(replyFor('acx', a.id), a.id)
  assert.equal(replyFor('making', 'podcast'), '', 'a plain answer moves on by itself')
})

test('every pain points at an effect that ships, and at clips that page has', () => {
  const published = publishedMarketingIds(false)
  for (const p of PAINS) {
    if (!p.effect) continue
    assert.ok(published.includes(p.effect), `${p.id} → ${p.effect} is not published`)
    const clips = new Set((MARKETING[p.effect].samples ?? []).map(s => s.id))
    for (const list of Object.values(p.samples)) for (const id of list) assert.ok(clips.has(id), `${p.effect} has no clip ${id}`)
  }
})

test('PRO_EFFECTS agrees with plans.js', () => {
  for (const [windowId, feature] of Object.entries(PRO_EFFECTS)) {
    assert.ok(FEATURES[feature], `${windowId}: ${feature}`)
    assert.equal(requiredPlan(feature), 'pro')
  }
  // The other pains' effects are free to apply (no plan feature names them).
  const named = new Set(Object.keys(PRO_EFFECTS))
  for (const p of PAINS) if (p.effect && !named.has(p.effect)) assert.ok(!['vox-pressor', 'dereverb'].includes(p.effect))
})

test('FIX_ORDER names every pain once', () => {
  assert.deepEqual([...FIX_ORDER].sort(), PAINS.map(p => p.id).sort())
})

test('recommend: the gift leads, pains follow in order, no repeats, at most three', () => {
  const cards = recommend({ making: 'podcast', pains: ['sibilance', 'noise', 'echo', 'levels'] }, { gift: 'spectral-denoise' })
  // Gift first, then the order to use them: DeReverb before the denoiser and de-esser.
  assert.deepEqual(cards.map(c => c.effect), ['spectral-denoise', 'dereverb', 'de-esser'])
  assert.deepEqual(recommend({ pains: ['dull', 'noise', 'echo'] }).map(c => c.effect), ['dereverb', 'spectral-denoise', 'air-band'])
  assert.equal(cards[0].gift, true)
  assert.equal(cards.find(c => c.effect === 'dereverb').pro, true)
  assert.equal(cards.find(c => c.effect === 'de-esser').pro, false)
  assert.deepEqual(recommend({ making: 'audiobook', pains: ['noise'] })[0].sampleIds, ['female', 'viking'])
  // The chain is a card of its own.
  assert.deepEqual(recommend({ pains: ['slow'] }).map(c => [c.effect, c.pro]), [[null, true]])
  assert.equal(leadEffect(recommend({ pains: ['slow', 'hum'] })), 'hum-remover')
  // Nothing picked: a default per segment.
  assert.equal(recommend({ making: 'podcast', pains: [] })[0].effect, 'vox-pressor')
  assert.equal(recommend({}).length, 3)
})

test('the biggest problem: asked only with several, and it leads the proof', () => {
  const a = { pains: ['sibilance', 'noise', 'hum'] }
  assert.deepEqual(pickedPains(a), ['noise', 'sibilance', 'hum'])
  assert.deepEqual(optionsFor('top', a).map(o => o.id), ['noise', 'sibilance', 'hum'])
  assert.equal(optionsFor('making', a).length > 0, true)
  assert.equal(topPain(a), null)
  assert.equal(topPain({ pains: ['hum'] }), 'hum')
  assert.equal(topPain({ ...a, top: 'echo' }), null) // not one they picked
  // Listed in the order to use them, but the proof plays the one that bothers them most.
  const cards = recommend({ ...a, top: 'sibilance' })
  assert.deepEqual(cards.map(c => c.effect), ['hum-remover', 'spectral-denoise', 'de-esser'])
  assert.equal(leadEffect(cards), 'de-esser')
  assert.equal(cards.find(c => c.top).painId, 'sibilance')
  // More picked than fit: the biggest problem is never the one cut.
  const many = recommend({ pains: ['echo', 'hum', 'noise', 'dull'], top: 'dull' })
  assert.deepEqual(many.map(c => c.effect), ['dereverb', 'hum-remover', 'air-band'])
  assert.equal(leadEffect(many), 'air-band')
  // A gift leads the plan, but not the proof, once they have named a problem.
  const gifted = recommend({ ...a, top: 'hum' }, { gift: 'opto-smooth' })
  assert.equal(gifted[0].gift, true)
  assert.equal(leadEffect(gifted), 'hum-remover')
  // The gift IS their top problem's fix: it carries the mark.
  assert.equal(leadEffect(recommend({ pains: ['noise', 'hum'], top: 'noise' }, { gift: 'spectral-denoise' })), 'spectral-denoise')
  // Their biggest problem is slow editing: the chain, which has no clip.
  assert.equal(leadEffect(recommend({ pains: ['slow', 'hum'], top: 'slow' })), null)
  assert.match(planLead({ making: 'podcast', pains: ['noise', 'hum'], top: 'hum' }), /hum most of all\./)
})

test('an audiobook plan always ends on Loudness Normalize at the ACX target, a published free effect', () => {
  const cards = recommend({ making: 'audiobook', pains: ['sibilance', 'noise', 'echo'] })
  assert.deepEqual(cards.map(c => c.effect), ['dereverb', 'spectral-denoise', 'de-esser', 'loudness'])
  assert.equal(cards.at(-1).forLine, 'For ACX')
  assert.ok(publishedMarketingIds(false).includes(ACX_CARD.effect))
  assert.ok(MARKETING[ACX_CARD.effect].samples.some(s => s.id === 'audiobook'))
  assert.equal(recommend({ making: 'podcast', pains: ['noise'] }).some(c => c.effect === 'loudness'), false)
})

test('the plan speaks their words', () => {
  assert.equal(planTitle({ making: 'audiobook', room: 'home' }), 'Your setup for audiobooks recorded at home')
  assert.equal(planTitle({ making: 'podcast' }), 'Your setup for podcasts')
  assert.equal(planTitle({}), 'Your setup')
  assert.equal(painPhrase(['sibilance', 'noise']), 'background noise and harsh S sounds', 'listed in PAINS order')
  assert.equal(painPhrase(['noise', 'echo', 'hum']), 'background noise, room echo and hum')
  assert.equal(planLead({ making: 'audiobook', pains: ['noise'] }), 'You said background noise gets in the way of your chapters. Here’s what fixes it, in the order to use it.')
  assert.match(planLead({ pains: ['noise', 'hum'] }), /^You said background noise and hum get in the way of your recordings\. Here’s what fixes them/)
  assert.match(planLead({}), /your recordings/)
  assert.match(toolLine({ tool: 'rx' }), /RX/)
  assert.equal(toolLine({}), '')
  assert.deepEqual(buildSteps({ making: 'audiobook', room: 'home', pains: ['noise'] }), [
    'Matching fixes for background noise', 'Noting where you record', 'Adding the ACX loudness target', 'Unlocking your week of Pro',
  ])
})

test('perItemLine prices the offer per thing they publish, and only for regular publishers', () => {
  const fmt = (m) => `$${(m / 100).toFixed(2)}`
  assert.equal(perItemLine({ making: 'podcast', cadence: 'weekly' }, 300, 'usd', fmt), 'At four episodes a month, that’s about $0.75 per episode.')
  assert.equal(perItemLine({ making: 'audiobook', cadence: 'monthly' }, 301, 'usd', fmt), 'At two chapters a month, that’s about $1.51 per chapter.')
  assert.equal(perItemLine({ making: 'podcast', cadence: 'sometimes' }, 300, 'usd', fmt), '')
  assert.equal(perItemLine({ cadence: 'weekly' }, 300, 'usd', fmt), '')
})

test('storedAnswers keeps known keys and marks completed or skipped', () => {
  const at = new Date('2026-12-21T00:00:00Z')
  assert.deepEqual(storedAnswers({ making: 'podcast', pains: ['noise', 'bogus'], extra: 1 }, { now: at }), {
    making: 'podcast', pains: ['noise'], completedAt: at.toISOString(),
  })
  assert.deepEqual(storedAnswers({}, { skipped: true, now: at }), { skippedAt: at.toISOString() })
  assert.equal(storedAnswers({ pains: ['noise', 'hum'], top: 'hum' }, { now: at }).top, 'hum')
})

test('the funnel makes up nothing: no invented numbers on any screen', () => {
  const src = readFileSync(new URL('../../src/invite/funnel.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../../src/invite/InviteFunnel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /\b\d+[,.]?\d*\s*(competitors|users like you|narrators use|% of (people|users))/i)
})
