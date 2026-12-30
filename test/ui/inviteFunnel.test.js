/**
 * The invite survey funnel (src/invite/funnel.js): the path through the
 * screens, the plan it writes from the answers, and its links to the rest of
 * the product (effects that ship, clips that exist, plan features).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  screensFor, nextScreen, previousScreen, questionCount, replyFor, recommend, chainPayload, chainName,
  planTitle, planLead, painPhrase, toolLine, buildSteps, perItemLine, storedAnswers,
  MAKING, ROOMS, PAINS, TOOLS, CADENCES, ACX, CHAINABLE, ACX_STEP,
} from '../../src/invite/funnel.js'
import { encodeShare, decodeShare } from '../../src/audio/shareLink.js'
import { MARKETING, publishedMarketingIds } from '../../src/content/marketing/index.js'

const ids = screens => screens.map(s => s.id)

test('the path: five questions, a sixth for audiobooks, and no before / after in the middle', () => {
  assert.deepEqual(ids(screensFor({})), ['making', 'room', 'pains', 'tool', 'cadence', 'build', 'plan'])
  assert.deepEqual(ids(screensFor({ making: 'audiobook' })), ['making', 'room', 'pains', 'tool', 'acx', 'cadence', 'build', 'plan'])
  assert.deepEqual(ids(screensFor({ pains: ['noise', 'hum'] })), ids(screensFor({})))
  assert.equal(questionCount({}), 5)
  assert.equal(questionCount({ making: 'audiobook' }), 6)
  assert.equal(nextScreen('pains', {}), 'tool')
  assert.equal(nextScreen('tool', { making: 'audiobook' }), 'acx')
  assert.equal(nextScreen('tool', { making: 'podcast' }), 'cadence')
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

test('CHAINABLE is the registry\'s chain: true list', () => {
  // The registry imports every faceplate, so read it as text: each entry's id,
  // and whether a `chain: true` comes before the next entry.
  const src = readFileSync(new URL('../../src/ui/registry.js', import.meta.url), 'utf8')
  const found = new Set()
  const re = /\n    id: '([^']+)'([\s\S]*?)(?=\n    id: '|$)/g
  for (const m of src.matchAll(re)) if (/\n    chain: true,/.test(m[2])) found.add(m[1])
  assert.deepEqual([...CHAINABLE].sort(), [...found].sort())
})

test('the plan is a chain: each problem’s fix once, in the order the audio goes through', () => {
  // DeReverb before the denoiser, cleanup before de-essing, dynamics, then tone.
  assert.deepEqual(recommend({ pains: ['dull', 'sibilance', 'noise', 'echo', 'levels'] }).map(c => c.effect),
    ['dereverb', 'spectral-denoise', 'de-esser', 'vox-pressor', 'air-band'])
  assert.ok(recommend({ pains: ['noise', 'hum'] }).every(c => c.stage === 'chain'))
  assert.deepEqual(recommend({ making: 'audiobook', pains: ['noise'] })[0].sampleIds, ['female', 'viking'])
  // No cap: every problem picked gets its fix.
  assert.equal(recommend({ pains: PAINS.map(p => p.id) }).length, 6)
  // Uneven loudness and a studio sound are both VoxPressor: one step.
  const both = recommend({ pains: ['levels', 'polish'] })
  assert.deepEqual(both.map(c => c.effect), ['vox-pressor'])
  assert.deepEqual(both[0].painIds, ['levels', 'polish'])
  assert.deepEqual(recommend({ pains: ['polish'] }).map(c => c.effect), ['vox-pressor'])
  // "Editing takes too long" is what the chain itself fixes: no step of its own.
  assert.deepEqual(recommend({ pains: ['slow', 'hum'] }).map(c => c.effect), ['hum-remover'])
  // Only that picked: the default fixes, never an empty plan under a chain headline.
  assert.deepEqual(recommend({ pains: ['slow'] }).map(c => c.effect), recommend({}).map(c => c.effect))
  assert.ok(recommend({ pains: ['slow'] }).length > 0)
  // Nothing picked: a default per segment, in chain order.
  assert.deepEqual(recommend({ making: 'podcast', pains: [] }).map(c => c.effect), ['spectral-denoise', 'de-esser', 'vox-pressor'])
  assert.equal(recommend({}).length, 3)
})

test('the gift takes its place in the chain, or a step outside it', () => {
  const steps = recommend({ making: 'podcast', pains: ['sibilance', 'echo'] }, { gift: 'air-band' })
  assert.deepEqual(steps.map(c => c.effect), ['dereverb', 'de-esser', 'air-band'])
  assert.equal(steps.at(-1).gift, true)
  // The gift IS one of their fixes: one step, still the gift, now for that problem.
  const same = recommend({ pains: ['noise', 'hum'] }, { gift: 'spectral-denoise' })
  assert.deepEqual(same.map(c => [c.effect, !!c.gift, c.painIds]), [['hum-remover', false, ['hum']], ['spectral-denoise', true, ['noise']]])
  // An offline process cannot be a slot: it runs before the chain.
  const nr = recommend({ pains: ['sibilance'] }, { gift: 'noise-reduction' })
  assert.deepEqual(nr.map(c => [c.effect, c.stage]), [['noise-reduction', 'before'], ['de-esser', 'chain']])
})

test('an audiobook plan always ends on Loudness Normalize at the ACX target, after the chain', () => {
  const steps = recommend({ making: 'audiobook', pains: ['sibilance', 'noise', 'echo'] })
  assert.deepEqual(steps.map(c => [c.effect, c.stage]), [['dereverb', 'chain'], ['spectral-denoise', 'chain'], ['de-esser', 'chain'], ['loudness', 'after']])
  assert.equal(steps.at(-1).forLine, 'For ACX')
  assert.ok(publishedMarketingIds(false).includes(ACX_STEP.effect))
  assert.ok(MARKETING[ACX_STEP.effect].samples.some(s => s.id === 'audiobook'))
  assert.equal(CHAINABLE.has(ACX_STEP.effect), false)
  assert.equal(recommend({ making: 'podcast', pains: ['noise'] }).some(c => c.effect === 'loudness'), false)
})

test('the chain link: the chain steps alone, in order, at their defaults, and it encodes', async () => {
  const answers = { making: 'audiobook', pains: ['sibilance', 'echo'] }
  const payload = chainPayload(recommend(answers), answers)
  assert.deepEqual(payload, {
    v: 1, kind: 'chain', from: 'setup', name: 'Setup for audiobooks',
    params: { slots: [{ plugin: 'dereverb', active: true, settings: {} }, { plugin: 'de-esser', active: true, settings: {} }] },
  })
  assert.equal(chainName({}), 'My crisp.fm setup')
  assert.equal(chainPayload([], {}), null)
  assert.deepEqual(await decodeShare(await encodeShare(payload)), payload)
  // The "Your setup" label survives the link; any other value is dropped.
  assert.equal(payload.from, 'setup')
  const forged = await decodeShare(await encodeShare({ ...payload, from: '<b>x</b>' }))
  assert.equal(forged.from, undefined)
})

test('the plan speaks their words', () => {
  assert.equal(planTitle({ making: 'audiobook', room: 'home' }), 'Your setup for audiobooks recorded at home')
  assert.equal(planTitle({ making: 'podcast' }), 'Your setup for podcasts')
  assert.equal(planTitle({}), 'Your setup')
  assert.equal(painPhrase(['sibilance', 'noise']), 'background noise and harsh S sounds', 'listed in PAINS order')
  assert.equal(painPhrase(['noise', 'echo', 'hum']), 'background noise, room echo and hum')
  assert.equal(planLead({ making: 'audiobook', pains: ['levels', 'noise', 'sibilance'] }),
    'We’ve built you a custom audio chain for treating audiobooks with background noise, harsh S sounds and uneven loudness. Your audio goes through each effect from top to bottom.')
  assert.equal(planLead({ making: 'podcast', pains: ['polish', 'slow'] }),
    'We’ve built you a custom audio chain for treating podcasts with a sound that isn’t studio quality yet. Your audio goes through each effect from top to bottom.')
  assert.equal(planLead({ pains: ['slow'] }), 'We’ve built you a custom audio chain for recordings. Your audio goes through each effect from top to bottom.')
  assert.match(toolLine({ tool: 'rx' }), /RX/)
  assert.equal(toolLine({}), '')
  assert.deepEqual(buildSteps({ making: 'audiobook', room: 'home', pains: ['noise'] }), [
    'Matching fixes for background noise', 'Putting them in order as one chain', 'Adding the ACX loudness target', 'Unlocking your week of Pro',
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
})

test('the funnel makes up nothing: no invented numbers on any screen', () => {
  const src = readFileSync(new URL('../../src/invite/funnel.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../../src/invite/InviteFunnel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /\b\d+[,.]?\d*\s*(competitors|users like you|narrators use|% of (people|users))/i)
})

test('the plan tags each step Free or Pro', async () => {
  const { planTag } = await import('../../src/invite/funnel.js')
  assert.equal(planTag({ plan: 'free' }).label, 'Free')
  assert.deepEqual(planTag({ plan: 'pro', offline: false }), { label: 'Pro', title: 'Free to hear, Pro to apply' })
  assert.equal(planTag({ plan: 'pro', offline: true }).title, 'Pro, included in your trial')
})

test('the offer lists every Pro feature that ships, with the true Free side', async () => {
  const { PRO_ROWS, FREE_ROWS, offerTable } = await import('../../src/invite/funnel.js')
  const { FEATURES, isOffline, requiredPlan } = await import('../../src/auth/plans.js')
  // Pro in plans.js but not offered: the Sibilance Editor is dev-only, and the
  // server spot effects have no window of their own. Before / after links are
  // left off by choice (owner, December 2026).
  const notOffered = new Set(['sibilanceEditor', 'spotEffects', 'shareListen'])
  const pro = Object.keys(FEATURES).filter(id => requiredPlan(id) === 'pro' && !notOffered.has(id))
  assert.deepEqual(PRO_ROWS.map(r => r.feature).sort(), pro.sort())
  const published = publishedMarketingIds(false)
  for (const r of PRO_ROWS) {
    if (isOffline(r.feature)) assert.equal(r.free, 'none', r.feature)
    if (r.effect) {
      assert.ok(published.includes(r.effect), r.effect)
      assert.equal(MARKETING[r.effect].feature, r.feature)
    }
  }
  for (const r of FREE_ROWS) if (r.feature) assert.equal(requiredPlan(r.feature), 'free')
  // "All the other effects" are free: no published effect is Pro without a row.
  for (const id of published) {
    const f = MARKETING[id].feature
    if (f && requiredPlan(f) === 'pro') assert.ok(PRO_ROWS.some(r => r.effect === id), id)
  }

  // Their plan's rows come first, tagged.
  const t = offerTable([{ effect: 'dereverb', stage: 'chain' }, { effect: 'de-esser', stage: 'chain' }])
  assert.deepEqual(t.pro.slice(0, 2).map(r => r.id), ['pluginChainApply', 'dereverb'])
  assert.equal(t.pro[0].text, 'Apply multiple effects at once.')
  assert.deepEqual(t.pro.filter(r => r.inPlan).map(r => r.id), ['pluginChainApply', 'dereverb'])
  assert.equal(t.pro.length, PRO_ROWS.length)
  // One line each on desktop, two at most on a phone.
  for (const r of [...t.pro, ...t.free]) assert.ok(r.text.length <= 45, `${r.id}: ${r.text.length} characters`)
  // One step is no chain.
  const one = offerTable([{ effect: 'de-esser', stage: 'chain' }])
  assert.equal(one.pro.some(r => r.inPlan), false)
})
