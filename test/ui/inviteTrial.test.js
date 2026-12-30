/**
 * The invite trial and its offer (src/auth/offers.js): the helpers the pages
 * read, and the migration's hard-coded numbers kept in step with them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  INVITE_TRIAL_DAYS, INVITE_OFFER_ID, INVITE_GRANT_SOURCE, OFFERS,
  activeTrial, activeOffer, pricedOffer, couponMatches, discountedAmount, deadlineLabel,
} from '../../src/auth/offers.js'
import { planSummary, trialLine } from '../../src/auth/accountSummary.js'
import { ENTITLED_STATUSES, PAID_PLANS, activeGrant } from '../../server/lib/plans.js'

const SQL = readFileSync(new URL('../../supabase/migrations/20261221000000_invite_trial.sql', import.meta.url), 'utf8')
const NOW = Date.parse('2026-12-21T12:00:00Z')
const DAY = 86_400_000
const account = (over = {}) => ({
  plan: 'pro', subscription: null,
  trial: { plan: 'pro', source: 'invite', endsAt: new Date(NOW + 6.2 * DAY).toISOString() },
  offer: { id: INVITE_OFFER_ID, endsAt: new Date(NOW + 6.2 * DAY).toISOString() },
  ...over,
})

test('the migration grants exactly what offers.js says', () => {
  assert.match(SQL, new RegExp(`now\\(\\) \\+ interval '${INVITE_TRIAL_DAYS} days'`))
  assert.match(SQL, new RegExp(`'pro', '${INVITE_GRANT_SOURCE}', trial_end, '${INVITE_OFFER_ID}', trial_end`))
  // The offer ends with the trial, and the trial is Pro.
  assert.equal(OFFERS[INVITE_OFFER_ID].plan, 'pro')
  assert.equal(couponMatches({ percent_off: 50, duration: 'once' }, INVITE_OFFER_ID, 'yearly'), true)
  assert.equal(couponMatches({ percent_off: 50, duration: 'repeating', duration_in_months: 12 }, INVITE_OFFER_ID, 'monthly'), true)
  assert.equal(couponMatches({ percent_off: 50, duration: 'once' }, INVITE_OFFER_ID, 'monthly'), false)
  // Only new accounts, never anonymous callers, one grant per source.
  assert.match(SQL, /created < now\(\) - interval '3 days'/)
  assert.match(SQL, /revoke all on function public\.claim_invite_trial\(text\) from public, anon/)
  assert.match(SQL, /unique \(user_id, source\)/)
  assert.match(SQL, /revoke insert, update, delete on public\.plan_grants from anon, authenticated/)
})

test('the migration’s has_paid_plan still matches the server, grants included', () => {
  const statuses = /s\.status in \(([^)]*)\)/.exec(SQL)[1].match(/'([^']+)'/g).map(s => s.slice(1, -1))
  assert.deepEqual(new Set(statuses), ENTITLED_STATUSES)
  assert.deepEqual([...SQL.matchAll(/s\.plan = '([^']+)'/g)].map(m => m[1]), PAID_PLANS)
  assert.match(SQL, /g\.starts_at <= now\(\)\s+and g\.ends_at > now\(\)/)
  // The server's reading of a grant agrees at the edges.
  const g = { plan: 'pro', starts_at: '2026-12-20T00:00:00Z', ends_at: '2026-12-27T00:00:00Z' }
  assert.equal(activeGrant(g, Date.parse('2026-12-20T00:00:00Z')), true)
  assert.equal(activeGrant(g, Date.parse('2026-12-27T00:00:00Z')), false)
})

test('activeTrial: days left round up, a subscription hides the trial, an ended one is gone', () => {
  assert.equal(activeTrial(account(), NOW).daysLeft, 7)
  assert.equal(activeTrial(account({ trial: { endsAt: new Date(NOW + 3 * 3600e3).toISOString() } }), NOW).daysLeft, 1, 'the last day reads 1, never 0')
  assert.equal(activeTrial(account({ subscription: { status: 'active' } }), NOW), null)
  assert.equal(activeTrial(account({ trial: { endsAt: new Date(NOW - 1).toISOString() } }), NOW), null)
  assert.equal(activeTrial(null, NOW), null)
})

test('activeOffer and pricedOffer: only a real, advertised, priced offer', () => {
  const o = activeOffer(account(), NOW)
  assert.equal(o.id, INVITE_OFFER_ID)
  assert.equal(o.percentOff, 50)
  assert.equal(activeOffer(account({ offer: { id: 'nope', endsAt: account().offer.endsAt } }), NOW), null)
  assert.equal(activeOffer(account({ subscription: { status: 'active' } }), NOW), null)

  const prices = [{ plan: 'pro', interval: 'monthly', amount: 900, currency: 'usd' }, { plan: 'pro', interval: 'yearly', amount: 7200, currency: 'usd' }]
  const yearlyOnly = [{ id: INVITE_OFFER_ID, plan: 'pro', interval: 'yearly', percentOff: 50 }]
  const p = pricedOffer(prices, yearlyOnly, account(), NOW)
  assert.equal(p.yearly.regular, 7200)
  assert.equal(p.yearly.first, 3600)
  assert.equal(p.yearly.firstPerMonth, 300)
  assert.equal(p.yearly.regularPerMonth, 600)
  assert.equal(p.yearly.firstYear, 3600)
  assert.equal(p.monthly, null, 'monthly not advertised: not offered')
  assert.equal(p.currency, 'usd')
  assert.equal(p.refundDays, 30)

  const both = pricedOffer(prices, [...yearlyOnly, { id: INVITE_OFFER_ID, plan: 'pro', interval: 'monthly', percentOff: 50 }], account(), NOW)
  assert.deepEqual(both.options.map(o => o.interval), ['yearly', 'monthly'])
  assert.equal(both.monthly.first, 450)
  assert.equal(both.monthly.firstPerMonth, 450)
  assert.equal(both.monthly.regularPerMonth, 900)
  assert.equal(both.monthly.discountMonths, 12)
  assert.equal(both.monthly.firstYear, 5400)

  assert.equal(pricedOffer(prices, [], account(), NOW), null, 'not advertised by the server: no promise')
  assert.equal(pricedOffer(prices.slice(0, 1), yearlyOnly, account(), NOW), null, 'no yearly price')
  assert.equal(pricedOffer(prices, yearlyOnly, account({ offer: null }), NOW), null)
  assert.equal(discountedAmount(999, 50), 500)
})

test('deadlineLabel: a weekday within the week, a date beyond it', () => {
  const soon = deadlineLabel(new Date(NOW + 3 * DAY), NOW, 'en-GB')
  assert.match(soon, /^[A-Z][a-z]+day$/)
  assert.match(deadlineLabel(new Date(NOW + 20 * DAY), NOW, 'en-GB'), /^\d+ [A-Z][a-z]{2}/)
  assert.equal(deadlineLabel('nope', NOW), '')
})

test('the account card and menu line describe the trial plainly', () => {
  const trial = activeTrial(account(), NOW)
  assert.equal(trialLine(trial), 'Trial · 7 days left')
  assert.equal(trialLine({ daysLeft: 1 }), 'Trial · 1 day left')
  const s = planSummary('pro', null, 'en-GB', trial)
  assert.equal(s.state, 'trialing')
  assert.equal(s.paid, true)
  assert.equal(s.canManage, false, 'nothing in Stripe to manage')
  assert.match(s.status, /^Free trial — Pro until /)
  assert.match(s.detail, /nothing to cancel/)
  // Without a trial a Pro plan with no subscription still reads as free (unchanged).
  assert.equal(planSummary('pro', null, 'en-GB').state, 'free')
})

test('offer moments: after the first chain Apply, then in the last two days, each once', async () => {
  const { offerMoment, offerMomentText, readSeen, markSeen, ENDING_WINDOW_MS } = await import('../../src/auth/offerMoments.js')
  const early = activeOffer(account(), NOW)
  assert.equal(offerMoment(early, 'chainApplied', {}, NOW), 'chain')
  assert.equal(offerMoment(early, 'chainApplied', { chain: true }, NOW), null, 'once')
  assert.equal(offerMoment(early, 'check', {}, NOW), null, 'six days left: not yet')
  const late = activeOffer(account({ offer: { id: INVITE_OFFER_ID, endsAt: new Date(NOW + ENDING_WINDOW_MS - 1).toISOString() } }), NOW)
  assert.equal(offerMoment(late, 'check', {}, NOW), 'ending')
  assert.equal(offerMoment(late, 'chainApplied', { chain: true }, NOW), 'ending', 'a chain Apply near the end still reaches it')
  assert.equal(offerMoment(late, 'check', { ending: true }, NOW), null)
  assert.equal(offerMoment(null, 'chainApplied', {}, NOW), null, 'nothing open, nothing shown')

  const mem = new Map()
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) }
  markSeen(storage, 'u1', 'chain')
  assert.deepEqual(readSeen(storage, 'u1'), { chain: true })
  assert.deepEqual(readSeen(storage, 'u2'), {}, 'per account')
  assert.deepEqual(readSeen({ getItem: () => '{oops' }, 'u1'), {})

  const t = offerMomentText('ending', { percentOff: 50, cheapest: '$3', deadline: 'Friday' })
  assert.equal(t.title, 'Your Pro trial ends Friday')
  assert.match(t.body, /50% off your first year, from \$3\/mo/)
  // Both cards sell Pro as a whole, not only the chain, with the onboarding offer's button.
  for (const moment of ['chain', 'ending']) {
    const words = offerMomentText(moment, { percentOff: 50, cheapest: '$3', deadline: 'Friday' })
    assert.equal(words.action, 'Get Pro for 50% off')
    assert.match(words.body, /Effect Chain.*VoxPressor, DeReverb and more/)
  }
})

test('money-back guarantee: every first payment, offer or not', async () => {
  const { guaranteeLine, guaranteeDays, REFUND_DAYS } = await import('../../src/auth/offers.js')
  assert.equal(REFUND_DAYS, 30)
  assert.equal(guaranteeLine(null), '30-day money-back guarantee')
  assert.equal(guaranteeDays(undefined), 30)
  assert.equal(guaranteeLine({ refundDays: 14 }), '14-day money-back guarantee')
})
