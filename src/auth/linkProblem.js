/**
 * What went wrong with the email link (or provider sign-in) this page was
 * opened by, in words, or null. Read once Supabase has finished with the URL
 * and there is still no session, before the auth parameters are stripped.
 *
 *   `error…`   Supabase refused it. It writes the reason in the query, the
 *              fragment or both.
 *   `code`     still there with nobody signed in: this browser could not
 *              exchange it. A PKCE code only works in the browser that asked
 *              for it, and a link in a phone's mail app often opens elsewhere.
 */
export function linkProblem(href) {
  let url
  try { url = new URL(href) } catch { return null }
  const hash = new URLSearchParams(url.hash.slice(1))
  const get = k => url.searchParams.get(k) ?? hash.get(k)
  const code = get('error_code')
  if (code === 'otp_expired') return 'That link has expired or was already used. Log in, or ask for a new link.'
  if (code || get('error')) return 'That login didn’t go through. Try again.'
  if (url.searchParams.has('code')) {
    return 'We couldn’t log you in from that link. It may have opened in a different browser than the one you asked from. Log in here to continue.'
  }
  return null
}

/** Is `hash` Supabase's error fragment, rather than one of ours (`#share=…`)? */
export function isAuthErrorHash(hash) {
  const p = new URLSearchParams(String(hash ?? '').replace(/^#/, ''))
  return p.has('error') || p.has('error_code')
}
