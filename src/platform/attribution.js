/**
 * Signup attribution: where a visitor came from, kept for the length of the
 * visit and written to their profile only if they create an account.
 *
 * What is kept is deliberately COARSE, so it identifies a channel and never a
 * person or a page they read elsewhere:
 *
 *   referrer   the referring site's HOSTNAME only (`news.ycombinator.com`),
 *              never its path or query
 *   source     utm_source, else the `ref` / `source` parameters many sites add
 *              on their own (Product Hunt adds `?ref=producthunt`)
 *   medium     utm_medium
 *   campaign   utm_campaign
 *   landing    the first page's PATH, no query string
 *   firstSeen  when that page loaded (ms since the epoch)
 *
 * No IP, no user agent, no click ids (gclid / fbclid carry a per-click id and
 * are never read), no identifier of any kind. It lives in sessionStorage — one
 * tab, gone when the tab closes — and is FIRST TOUCH: the first page of the
 * visit sets it and later pages never overwrite it. A page reached from our
 * own site (the referrer is this host) is a continuation, not an arrival.
 *
 * At signup it reaches the profile two ways (see
 * supabase/migrations/20261201000000_signup_attribution.sql):
 *   - email and magic-link signups send it in the signup call's user metadata,
 *     because the confirmation link can open in a different tab, which has no
 *     sessionStorage;
 *   - provider (OAuth) signups cannot carry metadata, so the tab that started
 *     the sign-in records it through an RPC once the session lands. The RPC
 *     only fills a profile that is under an hour old and has none yet.
 *
 * Privacy policy: src/content/legal/privacy.md (§2, §3, §7) describes this.
 * A change to what is kept is a change there.
 */

export const ATTRIBUTION_STORAGE_KEY = 'wavely:attribution'

/** Longest value kept per field; the database enforces the same limits. */
export const ATTRIBUTION_MAX = { referrer: 253, source: 100, medium: 100, campaign: 150, landing: 300 }

/**
 * Referrers that are a step in OUR flows, not an arrival: a Stripe checkout or
 * portal return, a provider's sign-in page, Supabase's auth redirect.
 */
const IGNORED_REFERRER = [
  /(^|\.)stripe\.com$/,
  /(^|\.)supabase\.co$/,
  /^accounts\.google\.[a-z.]+$/,
]

function clean(value, max) {
  if (typeof value !== 'string') return null
  const v = value.trim()
  return v ? v.slice(0, max) : null
}

/** A referrer URL's hostname, lowercased, without `www.`; null if unusable. */
export function referrerHost(referrer) {
  if (!referrer) return null
  try {
    const host = new URL(referrer).hostname.toLowerCase().replace(/^www\./, '')
    return host || null
  } catch {
    return null
  }
}

/**
 * The attribution for a page load, or null when the page continues a visit
 * (reached from our own host) or is one of our own flows' returns.
 *
 * @param {object} page
 * @param {string} page.href      the page's URL
 * @param {string} page.referrer  document.referrer ('' when none)
 * @param {number} page.now       Date.now()
 */
export function readTouch({ href, referrer, now }) {
  let url
  try { url = new URL(href) } catch { return null }

  const refHost = referrerHost(referrer)
  const ownHost = url.hostname.toLowerCase().replace(/^www\./, '')
  if (refHost && refHost === ownHost) return null
  if (refHost && IGNORED_REFERRER.some((re) => re.test(refHost))) return null

  const q = url.searchParams
  return {
    referrer: clean(refHost, ATTRIBUTION_MAX.referrer),
    source: clean(q.get('utm_source') ?? q.get('ref') ?? q.get('source'), ATTRIBUTION_MAX.source),
    medium: clean(q.get('utm_medium'), ATTRIBUTION_MAX.medium),
    campaign: clean(q.get('utm_campaign'), ATTRIBUTION_MAX.campaign),
    landing: clean(url.pathname, ATTRIBUTION_MAX.landing),
    firstSeen: Math.floor(now),
  }
}

function defaultStorage() {
  try { return globalThis.sessionStorage ?? null } catch { return null }
}

/**
 * Record this page load's attribution unless the visit already has one.
 * Call once at the top of every entry point. Never throws.
 */
export function captureAttribution({
  storage = defaultStorage(),
  href = globalThis.location?.href,
  referrer = globalThis.document?.referrer ?? '',
  now = Date.now(),
} = {}) {
  if (!storage || !href) return null
  try {
    const existing = storage.getItem(ATTRIBUTION_STORAGE_KEY)
    if (existing) {
      try {
        return JSON.parse(existing)
      } catch {
        // Corrupt: drop it and record this page instead of losing the visit.
        storage.removeItem(ATTRIBUTION_STORAGE_KEY)
      }
    }
    const touch = readTouch({ href, referrer, now })
    if (touch) storage.setItem(ATTRIBUTION_STORAGE_KEY, JSON.stringify(touch))
    return touch
  } catch {
    return null
  }
}

/** The visit's attribution, or null. Never throws. */
export function readAttribution(storage = defaultStorage()) {
  if (!storage) return null
  try {
    const raw = storage.getItem(ATTRIBUTION_STORAGE_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** Forget the visit's attribution (after it reached an account). Never throws. */
export function clearAttribution(storage = defaultStorage()) {
  try { storage?.removeItem(ATTRIBUTION_STORAGE_KEY) } catch { /* storage blocked */ }
}

/**
 * The object sent to the database: always an object (possibly empty), because
 * its PRESENCE in an email signup's metadata is what tells the database the
 * signup was attributed — an empty one means "arrived direct", and stops a
 * later tab (the confirmation link's) from recording its own referrer instead.
 */
export function attributionPayload(attribution) {
  const a = attribution ?? {}
  const out = {}
  for (const key of ['referrer', 'source', 'medium', 'campaign', 'landing']) {
    const v = clean(a[key], ATTRIBUTION_MAX[key])
    if (v) out[key] = v
  }
  if (Number.isFinite(a.firstSeen)) out.first_seen = Math.floor(a.firstSeen)
  return out
}

/** The store's dependency: read and clear the browser's copy. */
export const browserAttribution = {
  read: () => readAttribution(),
  clear: () => clearAttribution(),
}
