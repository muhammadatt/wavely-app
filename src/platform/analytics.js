/**
 * Aggregate site analytics (Plausible): pageviews, referrers and two goals.
 *
 * The script is added to every page at BUILD time by the `plausibleTag` plugin
 * in vite.config.js, and only when `VITE_PLAUSIBLE_SRC` is set — so dev,
 * previews and staging send nothing unless their env says so. Plausible sets
 * no cookies and stores nothing on the device; visitors are counted with a
 * daily-rotating hash it never shows us.
 *
 * Goals sent from the code (create both under the site's Goals in Plausible,
 * as custom events with these exact names):
 *   Signup   a new account's first sign-in (src/auth/authStore.js)
 *   Upgrade  a completed Stripe checkout, prop `plan` (src/auth/billing.js)
 *
 * Never send personal data as a prop: no email, user id or file name.
 *
 * Privacy policy: src/content/legal/privacy.md (§3, §5).
 */

export const ANALYTICS_EVENTS = Object.freeze({ signup: 'Signup', upgrade: 'Upgrade' })

/** Longest a caller waiting on a goal (a tab about to close) waits. */
export const TRACK_TIMEOUT_MS = 2000

/**
 * Send a goal. A no-op without the script (dev, a blocker, an env without
 * Plausible); never throws. The page's inline stub queues calls made before
 * the script has loaded.
 *
 * Resolves once Plausible reports the event sent (its `callback`), at once
 * without the script, or after TRACK_TIMEOUT_MS — so a tab that closes itself
 * can wait for it first. Never rejects.
 */
export function trackEvent(name, props = null, win = globalThis, timeoutMs = TRACK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      const plausible = win?.plausible
      if (typeof plausible !== 'function') return resolve()
      const timer = setTimeout(resolve, timeoutMs)
      const done = () => { clearTimeout(timer); resolve() }
      plausible(name, props ? { props, callback: done } : { callback: done })
    } catch {
      resolve() // analytics must never break the page
    }
  })
}
