/**
 * The personal invite link: `/hi/@<handle>`, optionally `/hi/@<handle>/<effect>`.
 *
 * Short on purpose. YouTube does not make links clickable in Shorts comments,
 * so a reply carries `crisp.fm/hi/@user4567` for the viewer to copy by hand.
 *
 * NOTHING IS LOOKED UP: the page is one reusable page, personalised by the
 * handle alone, so a reply needs no setup per commenter. The optional second
 * segment is an effect page's slug (`room-denoise`, the `/effects/<slug>/`
 * one) for a post about one plugin; it is resolved in the build, never from a
 * database (src/invite/gift.js).
 *
 * Pure, so the test can pin every spelling a person might type: with or
 * without the @, a trailing slash, mixed case, `%40` for the @.
 */

/** Characters a handle may hold on YouTube, X, Instagram and TikTok. */
export const HANDLE_RE = /^[a-z0-9._-]{1,30}$/i
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

/**
 * What an invite path asks for, or null when it is not an invite path or the
 * handle could not be one:
 *   { handle: 'user4567' (lower case),
 *     display: '@User4567' (as typed, for the greeting),
 *     slug: 'room-denoise' | null }
 */
export function inviteFromPath(pathname) {
  const m = /^\/hi\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname || '')
  if (!m) return null
  let raw = m[1]
  let slug = m[2] ?? null
  try {
    raw = decodeURIComponent(raw)
    if (slug) slug = decodeURIComponent(slug)
  } catch { return null }
  const typed = raw.trim().replace(/^@/, '')
  if (!HANDLE_RE.test(typed)) return null
  slug = slug ? slug.trim().toLowerCase() : null
  if (slug && !SLUG_RE.test(slug)) slug = null
  return { handle: typed.toLowerCase(), display: `@${typed}`, slug }
}

/** The link for a handle (and effect slug), as a path; prefix the origin to share it. */
export function invitePath(handle, slug = null) {
  const h = String(handle ?? '').trim().replace(/^@/, '').toLowerCase()
  if (!HANDLE_RE.test(h)) throw new Error(`invitePath: not a handle: ${handle}`)
  if (slug != null && !SLUG_RE.test(slug)) throw new Error(`invitePath: not an effect slug: ${slug}`)
  return `/hi/@${h}${slug ? `/${slug}` : ''}`
}
