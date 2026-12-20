/**
 * The personal invite link: `/hi/@<handle>`, optionally `/hi/@<handle>/<gift>`.
 *
 * Short on purpose. YouTube does not make links clickable in Shorts comments,
 * so a reply carries `crisp.fm/hi/@user4567` for the viewer to copy by hand;
 * the gift is looked up from the handle (supabase/migrations/…_invites.sql).
 * The optional second segment names a gift directly (`vox-1`), for posts where
 * nobody wants to record every commenter first.
 *
 * Pure, so the test can pin every spelling a person might type: with or
 * without the @, a trailing slash, mixed case, `%40` for the @.
 */

/** Characters a handle may hold on YouTube, X, Instagram and TikTok. */
export const HANDLE_RE = /^[a-z0-9._-]{1,30}$/i
export const GIFT_CODE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * What an invite path asks for, or null when it is not an invite path or the
 * handle could not be one:
 *   { handle: 'user4567' (lower case, the database's form),
 *     display: '@User4567' (as typed, for the greeting),
 *     code: 'vox-1' | null }
 */
export function inviteFromPath(pathname) {
  const m = /^\/hi\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname || '')
  if (!m) return null
  let raw = m[1]
  let code = m[2] ?? null
  try {
    raw = decodeURIComponent(raw)
    if (code) code = decodeURIComponent(code)
  } catch { return null }
  const typed = raw.trim().replace(/^@/, '')
  if (!HANDLE_RE.test(typed)) return null
  code = code ? code.trim().toLowerCase() : null
  if (code && !GIFT_CODE_RE.test(code)) code = null
  return { handle: typed.toLowerCase(), display: `@${typed}`, code }
}

/** The link for a handle (and gift), as a path; prefix the origin to share it. */
export function invitePath(handle, code = null) {
  const h = String(handle ?? '').trim().replace(/^@/, '').toLowerCase()
  if (!HANDLE_RE.test(h)) throw new Error(`invitePath: not a handle: ${handle}`)
  if (code != null && !GIFT_CODE_RE.test(code)) throw new Error(`invitePath: not a gift code: ${code}`)
  return `/hi/@${h}${code ? `/${code}` : ''}`
}
