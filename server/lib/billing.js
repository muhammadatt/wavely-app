/**
 * Stripe billing: checkout, the customer portal, and keeping `subscriptions`
 * in step with Stripe.
 *
 * ONE WAY IN FOR SUBSCRIPTION STATE. Every path that learns about a
 * subscription — a webhook, the browser coming back from Checkout — calls
 * `syncSubscription(id)`, which RE-FETCHES it from Stripe and upserts the row.
 * Webhooks arrive out of order and more than once; a handler that applied each
 * event's payload would let a late `customer.subscription.updated` overwrite a
 * newer `deleted`. Reading the current object makes every delivery idempotent
 * and order-free: the last write is always Stripe's present state. Syncs of one
 * subscription run one at a time, or a slow early read could be written last.
 *
 * WHO OWNS A SUBSCRIPTION is fixed at Checkout: the session carries the user
 * id as `client_reference_id` and in `subscription_data.metadata.user_id`, and
 * the Stripe customer is created once per user (profiles.stripe_customer_id).
 * The metadata is read first; the customer id is the fallback for a
 * subscription created some other way (in the Stripe dashboard, say).
 *
 * The plan a price grants comes from configuration (`prices`), never from the
 * Stripe object: a price this server does not know is stored as 'unknown',
 * which `resolvePlan` ignores — a misconfigured product grants nothing.
 */

import { ENTITLED_STATUSES, PAID_PLANS, openOffer } from './plans.js'
import { OFFERS, couponMatches } from '../../src/auth/offers.js'
import { isMissingTable } from './supabaseAdmin.js'

export const UNKNOWN_PLAN = 'unknown'

/** The longest a sync waits on Stripe (per try, two tries), then on the database. */
const SYNC_TIMEOUT_MS = 8_000

/** Webhook events that mean "a subscription may have changed". */
export const SUBSCRIPTION_EVENTS = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
])

/**
 * Billing settings from the environment. Prices are named per plan and
 * interval, so adding a tier is new variables and a PLAN_ORDER entry:
 *
 *   STRIPE_PRICE_PRO_MONTHLY=price_…
 *   STRIPE_PRICE_PRO_YEARLY=price_…
 *
 * and an offer's coupons, one per billing period, by the variables its OFFERS
 * entry names:
 *
 *   STRIPE_COUPON_INVITE_YEAR_50=…    (percent_off 50, duration once)
 *   STRIPE_COUPON_INVITE_MONTH_50=…   (percent_off 50, duration repeating, 12 months)
 */
export function readBillingConfig(env = process.env) {
  const prices = []
  for (const plan of PAID_PLANS) {
    for (const interval of ['monthly', 'yearly']) {
      const id = (env[`STRIPE_PRICE_${plan.toUpperCase()}_${interval.toUpperCase()}`] ?? '').trim()
      if (id) prices.push({ id, plan, interval })
    }
  }
  // Offers (src/auth/offers.js): each billing period names the variable
  // holding its coupon. coupons = { offerId: { yearly?, monthly? } }
  const coupons = {}
  for (const [id, offer] of Object.entries(OFFERS)) {
    for (const [interval, terms] of Object.entries(offer.intervals)) {
      const coupon = (env[terms.couponEnv] ?? '').trim()
      if (coupon) (coupons[id] ??= {})[interval] = coupon
    }
  }
  return {
    secretKey: (env.STRIPE_SECRET_KEY ?? '').trim() || null,
    webhookSecret: (env.STRIPE_WEBHOOK_SECRET ?? '').trim() || null,
    prices,
    coupons,
  }
}

/** Epoch seconds → ISO string, or null. */
function isoOrNull(seconds) {
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null
}

/**
 * The `subscriptions` row for a Stripe subscription object.
 *
 * ⚠ `current_period_end` lives on the subscription ITEMS since the 2025 API
 * versions (a subscription can mix billing periods); the top-level field is
 * read only as a fallback for older payloads. A cancellation scheduled from the
 * portal may arrive as `cancel_at` rather than `cancel_at_period_end`; both
 * mean "ends at a known date".
 */
export function subscriptionRow(sub, userId, priceToPlan) {
  const item = sub.items?.data?.[0] ?? null
  const priceId = item?.price?.id ?? null
  return {
    id: sub.id,
    user_id: userId,
    plan: priceToPlan.get(priceId) ?? UNKNOWN_PLAN,
    status: sub.status,
    stripe_price_id: priceId,
    current_period_end: isoOrNull(item?.current_period_end ?? sub.current_period_end),
    cancel_at_period_end: !!sub.cancel_at_period_end || sub.cancel_at != null,
  }
}

export class BillingError extends Error {
  constructor(message, status = 400, code = 'billing_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * @param {object}   deps
 * @param {object}   deps.stripe          a Stripe client
 * @param {object}   deps.admin           Supabase service-key client
 * @param {Array}    deps.prices          [{ id, plan, interval }]
 * @param {Function} [deps.onPlanChanged] (userId) => void — drop cached plans
 * @param {number}   [deps.syncTimeoutMs] see SYNC_TIMEOUT_MS
 */
export function createBilling({ stripe, admin, prices, coupons = {}, onPlanChanged = () => {}, now = Date.now, syncTimeoutMs = SYNC_TIMEOUT_MS }) {
  const priceToPlan = new Map(prices.map(p => [p.id, p.plan]))

  async function customerIdFor(userId) {
    const { data, error } = await admin
      .from('profiles')
      .select('stripe_customer_id')
      .eq('id', userId)
      .maybeSingle()
    if (error) throw error
    return data?.stripe_customer_id ?? null
  }

  /**
   * The user's Stripe customer, created on first need.
   *
   * ⚠ Two concurrent first checkouts must not make two customers. The create
   * carries an idempotency key per user (Stripe returns the same customer for
   * 24 h), and the profile write is conditional (`stripe_customer_id is null`)
   * so that past that window only one id sticks; a loser deletes its stray.
   */
  async function ensureCustomer(user) {
    const existing = await customerIdFor(user.id)
    if (existing) return existing

    const customer = await stripe.customers.create({
      email: user.email ?? undefined,
      metadata: { user_id: user.id },
    }, { idempotencyKey: `customer-for-${user.id}` })

    const { data, error } = await admin
      .from('profiles')
      .update({ stripe_customer_id: customer.id })
      .eq('id', user.id)
      .is('stripe_customer_id', null)
      .select('stripe_customer_id')
    if (error) throw error
    if (data?.length) return customer.id

    const winner = await customerIdFor(user.id)
    if (winner && winner !== customer.id) {
      await stripe.customers.del(customer.id).catch(() => {})
      return winner
    }
    if (!winner) throw new BillingError('No profile for this account', 409, 'no_profile')
    return winner
  }

  async function userIdForSubscription(sub, signal) {
    const fromMetadata = sub.metadata?.user_id
    if (fromMetadata) return fromMetadata
    const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id
    if (!customerId) return null
    const { data, error } = await admin
      .from('profiles')
      .select('id')
      .eq('stripe_customer_id', customerId)
      .abortSignal(signal)
      .maybeSingle()
    if (error) throw error
    return data?.id ?? null
  }

  /**
   * Re-fetch a subscription from Stripe and upsert its row. Returns the row,
   * or null when the subscription belongs to no known user (logged, ignored —
   * retrying it would never succeed).
   *
   * ⚠ ONE AT A TIME PER SUBSCRIPTION. Stripe sends several events at once at
   * purchase and the Checkout return syncs too; overlapping, a call that read
   * `incomplete` could write it over another's `active`. Each call waits for
   * the one before it, then reads. In this process only, which is enough while
   * one server runs. Every call inside has a time limit (`syncTimeoutMs`), or a
   * stalled sync would hold up all the later ones; a webhook that fails so is
   * sent again by Stripe.
   */
  const syncing = new Map() // subscription id → the last queued sync
  function syncSubscription(subscriptionId) {
    const run = (syncing.get(subscriptionId) ?? Promise.resolve())
      .catch(() => {}) // the earlier caller reports its own failure
      .then(() => readAndSave(subscriptionId))
      .finally(() => { if (syncing.get(subscriptionId) === run) syncing.delete(subscriptionId) })
    syncing.set(subscriptionId, run)
    return run
  }

  async function readAndSave(subscriptionId) {
    const sub = await stripe.subscriptions.retrieve(subscriptionId, undefined, {
      timeout: syncTimeoutMs, maxNetworkRetries: 1,
    })
    const signal = AbortSignal.timeout(syncTimeoutMs) // both database calls share it
    const userId = await userIdForSubscription(sub, signal)
    if (!userId) {
      console.warn(`[billing] subscription ${sub.id} has no matching user; ignored`)
      return null
    }
    const row = subscriptionRow(sub, userId, priceToPlan)
    const { error } = await admin.from('subscriptions').upsert(row, { onConflict: 'id' }).abortSignal(signal)
    if (error) throw error
    onPlanChanged(userId)
    return row
  }

  /**
   * A verified webhook event → sync whatever subscription it is about.
   *
   * An event destination sends one of two payload styles, chosen in Stripe:
   * SNAPSHOT (`customer.subscription.updated`, the object in `data.object`) or
   * THIN (`object: 'v2.core.event'`, `v1.customer.subscription.updated`, only
   * the object's id in `related_object`). A subscription's id is all we need;
   * a thin checkout session is fetched, for its mode and subscription.
   */
  async function handleEvent(event) {
    const thin = event.object === 'v2.core.event'
    const type = thin ? event.type.replace(/^v1\./, '') : event.type
    let obj = (thin ? event.related_object : event.data?.object) ?? {}
    if (SUBSCRIPTION_EVENTS.has(type)) {
      return syncSubscription(obj.id)
    }
    if (type !== 'checkout.session.completed') return null // acknowledged, so Stripe stops retrying
    if (thin) obj = await stripe.checkout.sessions.retrieve(obj.id)
    if (obj.mode === 'subscription' && obj.subscription) {
      return syncSubscription(typeof obj.subscription === 'string' ? obj.subscription : obj.subscription.id)
    }
    return null
  }

  /** Does this user already have a subscription that grants a plan? */
  async function hasEntitledSubscription(userId) {
    const { data, error } = await admin
      .from('subscriptions')
      .select('status, plan')
      .eq('user_id', userId)
    if (error) throw error
    return (data ?? []).some(s => ENTITLED_STATUSES.has(s.status) && s.plan !== UNKNOWN_PLAN)
  }

  /**
   * A Checkout session for `plan` billed `interval`; resolves its URL.
   * `returnUrl` must already be validated by the caller (an allowed origin).
   */
  async function createCheckout(user, { plan = 'pro', interval, returnUrl, offer = null }) {
    const price = prices.find(p => p.plan === plan && p.interval === interval)
    if (!price) throw new BillingError(`No ${interval} price is configured for ${plan}`, 400, 'unknown_price')
    // A second subscription would bill twice; send them to the portal instead.
    if (await hasEntitledSubscription(user.id)) {
      throw new BillingError('You already have an active subscription — manage it from the billing portal', 409, 'already_subscribed')
    }
    const coupon = offer ? await couponFor(user.id, offer, { plan, interval }) : null
    const customer = await ensureCustomer(user)
    const session = await stripe.checkout.sessions.create({
      // The Checkout Studio parameters (SDK >= 21 names the hosted page `hosted_page`)
      ui_mode: 'hosted_page',
      billing_address_collection: 'auto',
      phone_number_collection: { enabled: false },
      automatic_tax: { enabled: false },
      // Stripe takes discounts OR allow_promotion_codes, never both.
      ...(coupon ? { discounts: [{ coupon }] } : { allow_promotion_codes: false }),
      payment_method_collection: 'always',
      submit_type: 'auto',
      integration_identifier: 'hosted_web_0001',
      origin_context: 'web',
      mode: 'subscription',
      customer,
      client_reference_id: user.id,
      line_items: [{ price: price.id, quantity: 1 }],
      subscription_data: { metadata: { user_id: user.id, ...(coupon ? { offer } : {}) } },
      success_url: withParams(returnUrl, { checkout: 'success', session_id: '{CHECKOUT_SESSION_ID}' }),
      cancel_url: withParams(returnUrl, { checkout: 'cancel' }),
    })
    return session.url
  }

  /**
   * After the browser returns from Checkout: sync the session's subscription
   * NOW rather than waiting on the webhook, so the plan is right on the first
   * /api/me. The session must belong to the caller.
   */
  async function completeCheckout(user, sessionId) {
    const session = await stripe.checkout.sessions.retrieve(sessionId)
    if (session.client_reference_id !== user.id) {
      throw new BillingError('That checkout belongs to another account', 403, 'forbidden')
    }
    if (!session.subscription) return null
    return syncSubscription(typeof session.subscription === 'string' ? session.subscription : session.subscription.id)
  }

  /** A Billing Portal session (change card, switch interval, cancel); resolves its URL. */
  async function createPortal(user, { returnUrl }) {
    const customer = await customerIdFor(user.id)
    if (!customer) throw new BillingError('No billing account yet — subscribe first', 404, 'no_customer')
    // The marker tells the returning tab to refresh the account and close itself.
    const session = await stripe.billingPortal.sessions.create({
      customer, return_url: withParams(returnUrl, { billing: 'portal' }),
    })
    return session.url
  }

  /**
   * The Stripe coupon for `offerId`, after checking the user may have it NOW:
   * the offer exists, fits this plan and interval, has a coupon configured,
   * and one of the user's plan grants still holds it open. Anything else is
   * refused (403 / 400), never quietly charged at full price — the page the
   * user clicked promised the discount.
   */
  async function couponFor(userId, offerId, { plan, interval }) {
    const terms = OFFERS[offerId]
    if (!terms || !coupons[offerId]) throw new BillingError('That offer is not available', 400, 'unknown_offer')
    const coupon = coupons[offerId][interval]
    if (terms.plan !== plan || !terms.intervals[interval] || !coupon) {
      throw new BillingError(`That offer is not available for ${interval} ${plan}`, 400, 'offer_mismatch')
    }
    const { data, error } = await admin
      .from('plan_grants')
      .select('offer, offer_ends_at')
      .eq('user_id', userId)
    if (error && !isMissingTable(error)) throw error
    const open = openOffer((data ?? []).filter(g => g.offer === offerId), now())
    if (!open) throw new BillingError('That offer has ended', 403, 'offer_expired')
    return coupon
  }

  /**
   * Offers this server can apply, for the page to show, one entry per billing
   * period: only those whose Stripe coupon really takes off what OFFERS says
   * (percent_off and duration). A coupon that drifted from the table is left
   * out, not advertised wrongly.
   */
  let offerCache = null
  async function listOffers({ ttlMs = 10 * 60_000 } = {}) {
    if (offerCache && now() - offerCache.at < ttlMs) return offerCache.list
    const list = []
    let failed = false
    for (const [id, byInterval] of Object.entries(coupons)) {
      const terms = OFFERS[id]
      if (!terms) continue
      for (const [interval, coupon] of Object.entries(byInterval)) {
        try {
          const c = await stripe.coupons.retrieve(coupon)
          if (couponMatches(c, id, interval)) {
            list.push({ id, plan: terms.plan, interval, percentOff: terms.percentOff })
          } else {
            console.warn(`[billing] ${interval} coupon for ${id} does not match OFFERS; not shown`)
          }
        } catch (err) {
          console.warn(`[billing] ${interval} coupon for ${id} could not be read: ${err?.message ?? err}`)
          failed = true
        }
      }
    }
    // A lookup that failed (a network blip) is retried on the next request
    // rather than hiding the offer from everyone for the whole TTL.
    if (!failed) offerCache = { list, at: now() }
    return list
  }

  /** Public price list for the upgrade prompt, read from Stripe and cached. */
  let priceCache = null
  async function listPrices({ ttlMs = 10 * 60_000 } = {}) {
    if (priceCache && now() - priceCache.at < ttlMs) return priceCache.list
    const list = await Promise.all(prices.map(async ({ id, plan, interval }) => {
      const p = await stripe.prices.retrieve(id)
      return { plan, interval, amount: p.unit_amount, currency: p.currency }
    }))
    priceCache = { list, at: now() }
    return list
  }

  return {
    ensureCustomer, syncSubscription, handleEvent,
    createCheckout, completeCheckout, createPortal, listPrices, listOffers,
  }
}

/** Append query params, leaving `{CHECKOUT_SESSION_ID}` unescaped for Stripe to fill. */
export function withParams(url, params) {
  const u = new URL(url)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  return u.toString().replace(encodeURIComponent('{CHECKOUT_SESSION_ID}'), '{CHECKOUT_SESSION_ID}')
}
