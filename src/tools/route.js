/**
 * Which task page a URL asks for: `/tools/` is the index and `/tools/<slug>/`
 * a page. Returns the slug, or null for the index; an unknown slug is the
 * page's to report as not found. Pure, so the test can pin it.
 */
export function toolSlugFromPath(pathname) {
  const m = /^\/tools\/?([^/]*)\/?$/.exec(pathname || '')
  if (!m) return null
  let slug = m[1] || ''
  try { slug = decodeURIComponent(slug) } catch { /* keep the raw segment */ }
  return slug || null
}
