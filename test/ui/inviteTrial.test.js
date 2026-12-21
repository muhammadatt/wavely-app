/**
 * The invite trial and its offer (src/auth/offers.js): the helpers the pages
 * read, and the migration's hard-coded numbers kept in step with them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  INVITE_TRIAL_DAYS, INVITE_OFFER_ID, INVITE_GRANT_SOURCE, OFFERS,
  activeTrial, activeOffer, pricedOffer, discountedAmount, deadlineLabel,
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
  const available = [{ id: INVITE_OFFER_ID, plan: 'pro', interval: 'yearly', percentOff: 50 }]
  const p = pricedOffer(prices, available, account(), NOW)
  assert.equal(p.regular, 7200)
  assert.equal(p.first, 3600)
  assert.equal(p.firstPerMonth, 300)
  assert.equal(p.regularPerMonth, 600)
  assert.equal(p.currency, 'usd')
  assert.equal(pricedOffer(prices, [], account(), NOW), null, 'not advertised by the server: no promise')
  assert.equal(pricedOffer(prices.slice(0, 1), available, account(), NOW), null, 'no yearly price')
  assert.equal(pricedOffer(prices, available, account({ offer: null }), NOW), null)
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
