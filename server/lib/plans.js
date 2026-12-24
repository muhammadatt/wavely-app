/**
 * Which plan a user is on, derived from their subscription rows.
 *
 * The plan ladder and what each rung unlocks live in the shared table
 * (src/auth/plans.js); this file only turns Stripe state into a rung.
 */

import { PLAN_ORDER } from '../../src/auth/plans.js'

export const FREE_PLAN = 'free'

/** Plan ids a subscription row may carry, ordered lowest to highest. */
export const PAID_PLANS = PLAN_ORDER.filter(p => p !== FREE_PLAN)

/**
 * Stripe statuses that grant the plan. `past_due` is included on purpose: it
 * is the dunning window while Stripe retries the card, and cutting a paying
 * user off on the first failed charge loses more customers than it protects.
 * Stripe moves the subscription to `unpaid` or `canceled` once retries run out.
 */
export const ENTITLED_STATUSES = new Set(['active', 'trialing', 'past_due'])

/**
 * The plan in effect, the subscription that grants it and the grant (a
 * plan_grants row — the invite trial) in effect, if any.
 *
 * With several entitled subscriptions (a mid-upgrade overlap) the highest plan
 * wins. Rows naming a plan this server does not know are ignored rather than
 * trusted — a typo in a webhook mapping must not hand out access.
 */
export function resolvePlan(subscriptions = [], grants = [], now = Date.now()) {
  let best = null
  for (const sub of subscriptions ?? []) {
    if (!sub || !ENTITLED_STATUSES.has(sub.status)) continue
    const rank = PAID_PLANS.indexOf(sub.plan)
    if (rank < 0) continue
    if (!best || rank > PAID_PLANS.indexOf(best.plan)) best = sub
  }
  // A grant (plan_grants: the invite trial) counts only while it is in effect,
  // and only when it is at least as high as what a subscription gives.
  let grant = null
  for (const g of grants ?? []) {
    if (!activeGrant(g, now)) continue
    const rank = PAID_PLANS.indexOf(g.plan)
    if (rank < 0) continue
    if (!grant || rank > PAID_PLANS.indexOf(grant.plan)) grant = g
  }
  const subRank = best ? PAID_PLANS.indexOf(best.plan) : -1
  const grantRank = grant ? PAID_PLANS.indexOf(grant.plan) : -1
  const plan = grantRank > subRank ? grant.plan : best ? best.plan : FREE_PLAN
  return { plan, subscription: best, grant }
}

/**
 * Is a plan_grants row in effect at `now`? ⚠ MIRRORS has_paid_plan in
 * supabase/migrations/20261221000000_invite_trial.sql.
 */
export function activeGrant(g, now = Date.now()) {
  if (!g?.ends_at) return false
  const start = g.starts_at ? Date.parse(g.starts_at) : -Infinity
  const end = Date.parse(g.ends_at)
  return start <= now && end > now
}

/**
 * The offer a user's grants still hold open at `now` (the newest), or null:
 * { offer, offer_ends_at }. An offer outlives nothing: once offer_ends_at
 * passes it is gone, whatever the grant says.
 */
export function openOffer(grants = [], now = Date.now()) {
  let best = null
  for (const g of grants ?? []) {
    if (!g?.offer || !g.offer_ends_at || !(Date.parse(g.offer_ends_at) > now)) continue
    if (!best || Date.parse(g.offer_ends_at) > Date.parse(best.offer_ends_at)) best = g
  }
  return best ? { offer: best.offer, offer_ends_at: best.offer_ends_at } : null
}
