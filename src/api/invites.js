/**
 * Personal invites (`/hi/@handle`), read through the two database functions in
 * supabase/migrations/…_invites.sql. The client is passed in so the tests can
 * use a fake one.
 *
 * Everything that comes back is UNTRUSTED (the rows are ours, but the page
 * treats the answer like any other input): `normalizeInvite` keeps only the
 * fields the page draws, in the shapes it expects, and the chain is re-checked
 * by every plugin's own whitelist when the editor loads it.
 */

const PLATFORMS = new Set(['youtube', 'x', 'instagram', 'tiktok', 'other'])
const PLATFORM_LABELS = { youtube: 'YouTube', x: 'X', instagram: 'Instagram', tiktok: 'TikTok' }

const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** The invite's shape, or null when it offers nothing this page can show. */
export function normalizeInvite(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const g = raw.gift
  if (!g || typeof g !== 'object') return null
  const title = text(g.title, 60)
  if (!title) return null
  let gift
  if (g.kind === 'plugin') {
    const pluginId = typeof g.plugin_id === 'string' && /^[a-z0-9-]{1,48}$/.test(g.plugin_id) ? g.plugin_id : null
    if (!pluginId) return null
    gift = { kind: 'plugin', pluginId }
  } else if (g.kind === 'chain') {
    const slots = g.chain?.slots
    if (!Array.isArray(slots) || !slots.length) return null
    gift = { kind: 'chain', chain: { slots } }
  } else {
    return null
  }
  return {
    handle: text(raw.handle, 30),
    platform: PLATFORMS.has(raw.platform) ? raw.platform : null,
    claimed: raw.claimed === true,
    gift: { ...gift, code: text(g.code, 32), title, blurb: text(g.blurb, 200) },
  }
}

/** "YouTube" for 'youtube'; null for none / other. */
export function platformLabel(platform) {
  return PLATFORM_LABELS[platform] ?? null
}

/**
 * @param {object|null} client  a Supabase client, null with accounts off
 */
export function createInviteApi(client) {
  async function call(fn, handle, code) {
    if (!client) return { invite: null, error: 'unavailable' }
    try {
      const { data, error } = await client.rpc(fn, { p_handle: handle, p_code: code ?? null })
      if (error) return { invite: null, error: error.message || 'failed' }
      return { invite: normalizeInvite(data), error: null }
    } catch (err) {
      return { invite: null, error: err?.message || 'failed' }
    }
  }
  return {
    /** The invite for a handle (anyone): `{ invite | null, error | null }`. */
    get: (handle, code) => call('get_invite', handle, code),
    /** Record the signed-in user against the invite; same answer as `get`. */
    claim: (handle, code) => call('claim_invite', handle, code),
  }
}
