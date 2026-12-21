/**
 * The invite trial and the offers that go with it — ONE table, read by the
 * browser and the API server alike (like src/auth/plans.js).
 *
 *   TRIAL    someone who signs up through a personal invite link (`/hi/@…`)
 *            gets INVITE_TRIAL_DAYS of Pro, no card, nothing to cancel: a row
 *            in `plan_grants` that simply runs out. Granted by the database
 *            (`claim_invite_trial`, supabase/migrations/…_invite_trial.sql),
 *            whether or not they finish the survey funnel.
 *   OFFER    while that trial runs, the first year of Pro is OFFER_PERCENT
 *            off. The deadline is the trial's own end — a real one, never a
 *            countdown that resets. In Stripe it is ONE coupon (`couponEnv`),
 *            applied at checkout by the server only while the user's grant
 *            says the offer is still open, so the discount cannot be shared.
 *
 * ⚠ The SQL function hard-codes the trial length and the offer id; a test
 * pins them to these constants (test/ui/inviteTrial.test.js).
 */

/** Days of Pro an invite signup gets. */
export const INVITE_TRIAL_DAYS = 7

/** Where a grant came from: the `plan_grants.source` of an invite trial. */
export const INVITE_GRANT_SOURCE = 'invite'

/** The offer an invite trial carries. */
export const INVITE_OFFER_ID = 'invite_year_50'

/**
 * id -> { plan, interval, percentOff, couponEnv, label }
 *
 *   interval    the only billing period it applies to
 *   percentOff  what the Stripe coupon must take off; the server refuses to
 *               apply (and does not advertise) a coupon whose percent_off
 *               differs, so the page can never promise one number and charge
 *               another
 *   couponEnv   the environment variable naming the Stripe coupon (duration
 *               `once`: the first invoice — a year — only)
 */
export const OFFERS = Object.freeze({
  [INVITE_OFFER_ID]: Object.freeze({
    plan: 'pro',
    interval: 'yearly',
    percentOff: 50,
    couponEnv: 'STRIPE_COUPON_INVITE_YEAR_50',
    label: '50% off your first year',
  }),
})

/** Milliseconds in a day. */
const DAY_MS = 86_400_000

/**
 * The trial in effect on an /api/me account, or null:
 *   { endsAt: Date, daysLeft: number }  daysLeft rounds UP (6.2 days → 7), so
 *   the last day reads "1 day left", never "0".
 * A paid subscription outranks a trial: with one, there is no trial to show.
 */
export function activeTrial(account, now = Date.now()) {
  const t = account?.trial
  if (!t?.endsAt || account?.subscription) return null
  const ends = new Date(t.endsAt)
  const left = ends.getTime() - now
  if (!(left > 0)) return null
  return { endsAt: ends, daysLeft: Math.max(1, Math.ceil(left / DAY_MS)) }
}

/**
 * The offer an /api/me account can still take, with its terms, or null:
 *   { id, endsAt: Date, daysLeft, plan, interval, percentOff, label }
 */
export function activeOffer(account, now = Date.now()) {
  const o = account?.offer
  const terms = o && OFFERS[o.id]
  if (!terms || !o.endsAt || account?.subscription) return null
  const ends = new Date(o.endsAt)
  const left = ends.getTime() - now
  if (!(left > 0)) return null
  return { id: o.id, endsAt: ends, daysLeft: Math.max(1, Math.ceil(left / DAY_MS)), ...terms }
}

/** A price in minor units after `percentOff`, rounded to a whole minor unit. */
export function discountedAmount(amount, percentOff) {
  return Math.round(amount * (100 - percentOff) / 100)
}

/** "Friday" when the date is within the week, else "28 Dec". */
export function deadlineLabel(date, now = Date.now(), locale = undefined) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const days = (d.getTime() - now) / DAY_MS
  return days < 6.5
    ? d.toLocaleDateString(locale, { weekday: 'long' })
    : d.toLocaleDateString(locale, { day: 'numeric', month: 'short' })
}

/**
 * The open offer priced, for a page to show — or null when there is nothing
 * honest to show: no open offer on the account, the server not advertising it
 * (`available`, /api/billing/prices' `offers`: its Stripe coupon is missing or
 * does not match), or no price for its plan and interval.
 *
 *   { ...activeOffer(), currency, regular, first, firstPerMonth, regularPerMonth }
 *   amounts in minor units; `first` is what the first year costs.
 */
export function pricedOffer(prices, available, account, now = Date.now()) {
  const offer = activeOffer(account, now)
  if (!offer || !(available ?? []).some(a => a.id === offer.id)) return null
  const price = (prices ?? []).find(p => p.plan === offer.plan && p.interval === offer.interval)
  if (!price || !Number.isFinite(price.amount)) return null
  const first = discountedAmount(price.amount, offer.percentOff)
  const months = offer.interval === 'yearly' ? 12 : 1
  return {
    ...offer,
    currency: price.currency,
    regular: price.amount,
    first,
    firstPerMonth: Math.round(first / months),
    regularPerMonth: Math.round(price.amount / months),
  }
}
