/**
 * The invite a sign-up is on its way back to, remembered in this browser.
 *
 * The auth emails and OAuth ask Supabase to return to the invite page
 * (`/hi/@<handle>`), but Supabase only honours an address on the project's
 * Redirect URLs list; anything else lands on the Site URL — the EDITOR — with
 * no error, and the visitor skips onboarding and the trial. So the invite page
 * notes its path as it asks, and the editor's entry (src/main.js) forwards an
 * auth return to it, `?code=` and all, before anything can spend the code.
 *
 * This browser only, which costs nothing: a PKCE code can only be exchanged in
 * the browser that asked for it. Kept until somebody is signed in on the invite
 * page (an expired link is often followed by a good one), until the editor asks
 * for a link of its own (useAuth.js), or for a day.
 */
import { inviteFromPath } from './route.js'
import { isAuthErrorHash } from '../auth/linkProblem.js'

export const PENDING_INVITE_KEY = 'wavely:pending-invite'
export const PENDING_INVITE_MS = 24 * 60 * 60 * 1000

function defaultStorage() {
  try { return globalThis.localStorage ?? null } catch { return null }
}

/** Note the invite page's path, just before leaving for an email link or a provider. Never throws. */
export function rememberInvite(path, { storage = defaultStorage(), now = Date.now() } = {}) {
  if (!inviteFromPath(path)) return
  try { storage?.setItem(PENDING_INVITE_KEY, JSON.stringify({ path, at: now })) } catch { /* storage blocked */ }
}

export function forgetInvite(storage = defaultStorage()) {
  try { storage?.removeItem(PENDING_INVITE_KEY) } catch { /* storage blocked */ }
}

/**
 * Where an auth return that landed on `href` should go instead: the pending
 * invite's path with the return's own query and hash, or null to stay. Only an
 * auth return is moved (a `code` or an `error`), never an ordinary visit.
 */
export function inviteForward(href, { storage = defaultStorage(), now = Date.now() } = {}) {
  let url
  try { url = new URL(href) } catch { return null }
  if (!['code', 'error', 'error_code'].some(k => url.searchParams.has(k)) && !isAuthErrorHash(url.hash)) return null
  let pending
  try { pending = JSON.parse(storage?.getItem(PENDING_INVITE_KEY) ?? 'null') } catch { pending = null }
  if (!pending) return null
  const age = now - pending.at
  // Checked again on the way out: storage is not a place to take a URL from.
  if (!(age >= 0 && age <= PENDING_INVITE_MS) || !inviteFromPath(pending.path)) {
    forgetInvite(storage)
    return null
  }
  return `${pending.path}${url.search}${url.hash}`
}
