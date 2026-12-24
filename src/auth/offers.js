/**
 * The invite trial and the offers that go with it — ONE table, read by the
 * browser and the API server alike (like src/auth/plans.js).
 *
 *   TRIAL    someone who signs up through a personal invite link (`/hi/@…`)
 *            gets INVITE_TRIAL_DAYS of Pro, no card, nothing to cancel: a row
 *            in `plan_grants` that simply runs out. Granted by the database
 *            (`claim_invite_trial`, supabase/migrations/…_invite_trial.sql),
 *            whether or not they finish the survey funnel.
 *   OFFER    while that trial runs, Pro is OFFER_PERCENT off for its first
 *            year, billed yearly OR monthly (owner, December 2026: the
 *            monthly plan too, so a narrator need not pay a year up front).
 *            The deadline is the trial's own end — a real one, never a
 *            countdown that resets. In Stripe it is one coupon PER BILLING
 *            PERIOD (`intervals[…].couponEnv`), applied at checkout by the
 *            server only while the user's grant says the offer is still open,
 *            so the discount cannot be shared.
 *   REFUND   a purchase made with the offer can be refunded in full within
 *            `refundDays` of its first payment, no questions (owner, December
 *            2026; the terms say so). Done by hand in Stripe's dashboard.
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
 * id -> { plan, percentOff, label, refundDays, intervals }
 *
 *   percentOff  what each Stripe coupon must take off; the server refuses to
 *               apply (and does not advertise) a coupon that differs, so the
 *               page can never promise one number and charge another
 *   intervals   billing period -> { couponEnv, duration, months? }: the
 *               environment variable naming that period's coupon and the
 *               Stripe duration it must have — yearly `once` (the first
 *               invoice IS the first year), monthly `repeating` for 12 months
 */
export const OFFERS = Object.freeze({
  [INVITE_OFFER_ID]: Object.freeze({
    plan: 'pro',
    percentOff: 50,
    label: '50% off your first year',
    refundDays: 30,
    intervals: Object.freeze({
      yearly: Object.freeze({ couponEnv: 'STRIPE_COUPON_INVITE_YEAR_50', duration: 'once' }),
      monthly: Object.freeze({ couponEnv: 'STRIPE_COUPON_INVITE_MONTH_50', duration: 'repeating', months: 12 }),
    }),
  }),
})

/** Whether a Stripe coupon takes off exactly what the offer promises for `interval`. */
export function couponMatches(coupon, offerId, interval) {
  const terms = OFFERS[offerId]
  const want = terms?.intervals?.[interval]
  if (!want || !coupon || coupon.valid === false) return false
  if (coupon.percent_off !== terms.percentOff || coupon.duration !== want.duration) return false
  return want.duration !== 'repeating' || coupon.duration_in_months === want.months
}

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
 *   { id, endsAt: Date, daysLeft, plan, percentOff, label, refundDays, intervals }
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
 * honest to show: no open offer on the account, or no billing period the
 * server advertises it for (/api/billing/prices' `offers`: a coupon missing or
 * not matching) with a price behind it.
 *
 *   { ...activeOffer(), currency, options: [option…], yearly?, monthly? }
 *   option = { interval, regular, first, firstPerMonth, regularPerMonth,
 *              firstYear, discountMonths }
 *     regular / first      what one invoice costs at full price / with the offer
 *     firstPerMonth        the first year's price per month (yearly: first / 12)
 *     firstYear            the first year in all
 *     discountMonths       monthly: how many invoices the discount covers
 *   amounts in minor units; options yearly first. `yearly` / `monthly` name
 *   the same objects.
 */
export function pricedOffer(prices, available, account, now = Date.now()) {
  const offer = activeOffer(account, now)
  if (!offer) return null
  const options = []
  for (const interval of ['yearly', 'monthly']) {
    const terms = offer.intervals[interval]
    if (!terms || !(available ?? []).some(a => a.id === offer.id && (a.interval ?? 'yearly') === interval)) continue
    const price = (prices ?? []).find(p => p.plan === offer.plan && p.interval === interval)
    if (!price || !Number.isFinite(price.amount)) continue
    const first = discountedAmount(price.amount, offer.percentOff)
    const yearly = interval === 'yearly'
    options.push({
      interval,
      currency: price.currency,
      regular: price.amount,
      first,
      firstPerMonth: yearly ? Math.round(first / 12) : first,
      regularPerMonth: yearly ? Math.round(price.amount / 12) : price.amount,
      firstYear: yearly ? first : first * terms.months,
      discountMonths: yearly ? null : terms.months,
    })
  }
  if (!options.length) return null
  return {
    ...offer,
    currency: options[0].currency,
    options,
    yearly: options.find(o => o.interval === 'yearly') ?? null,
    monthly: options.find(o => o.interval === 'monthly') ?? null,
  }
}

/**
 * One priced option as the pages show it, quoted per month (the SaaS
 * convention) with what is actually charged spelled out under it:
 *   { label, price, was, note }   `format(minor, currency)` makes "$4.50"
 */
export function offerOptionText(option, format) {
  const f = amount => format(amount, option.currency)
  if (option.interval === 'yearly') {
    return {
      label: 'Yearly',
      price: f(option.firstPerMonth),
      was: f(option.regularPerMonth),
      note: `${f(option.first)} for your first year, then ${f(option.regular)} a year`,
    }
  }
  return {
    label: 'Monthly',
    price: f(option.first),
    was: f(option.regular),
    note: `For your first ${option.discountMonths} months, then ${f(option.regular)} a month`,
  }
}

/**
 * Every account's FIRST paid payment can be refunded in full within this many
 * days, with or without an offer (owner, December 2026; terms §4 "Money-back
 * guarantee"). Refunds are done by hand in Stripe.
 */
export const REFUND_DAYS = 30

/** "30-day money-back guarantee": an offer's own window if it names one, else REFUND_DAYS. */
export function guaranteeDays(offer) {
  return offer?.refundDays || REFUND_DAYS
}
export function guaranteeLine(offer) {
  return `${guaranteeDays(offer)}-day money-back guarantee`
}
