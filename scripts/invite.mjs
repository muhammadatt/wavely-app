#!/usr/bin/env node
/**
 * Make personal invite links (`/hi/@<handle>`, src/invite/) from the terminal.
 *
 *   # an offer, once per post: a plugin as it ships…
 *   npm run invite -- gift room-denoise --plugin spectral-denoise --title "Room Denoise"
 *   # …or a chain (a saved chain's JSON: { "slots": [...] }, e.g. copied from
 *   # the editor's saved chains), with a line for the page
 *   npm run invite -- gift vox-1 --chain chain.json --title "My vocal chain" --blurb "The exact chain from the video"
 *
 *   # then one invite per commenter; prints the link to paste in the reply
 *   npm run invite -- @user4567 room-denoise --platform youtube
 *   npm run invite -- @a @b @c vox-1 --platform instagram
 *
 * Writes with the service role (it bypasses RLS; clients cannot write these
 * tables): SUPABASE_URL and SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY,
 * the server's own variables. An existing invite for a handle is replaced.
 * `--dry-run` prints the rows and links without writing.
 *
 * No invite row is needed at all if the link carries the gift:
 * `/hi/@user4567/room-denoise` shows that gift to any handle.
 */
import { readFile } from 'node:fs/promises'
import { invitePath, HANDLE_RE, GIFT_CODE_RE } from '../src/invite/route.js'

const PLATFORMS = ['youtube', 'x', 'instagram', 'tiktok', 'other']

function parse(argv) {
  const opts = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') opts.dryRun = true
    else if (a.startsWith('--')) opts[a.slice(2)] = argv[++i]
    else opts._.push(a)
  }
  return opts
}

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

async function upsert(table, rows, { url, key, dryRun }) {
  if (dryRun) {
    console.log(`[dry run] ${table}:`, JSON.stringify(rows, null, 2))
    return
  }
  const res = await fetch(`${url}/rest/v1/${table}`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
  })
  if (!res.ok) fail(`Could not write ${table} (${res.status}): ${await res.text()}`)
}

const opts = parse(process.argv.slice(2))
const site = (process.env.SITE_URL || 'https://crisp.fm').replace(/\/+$/, '')
const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '')
const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
if (!opts.dryRun && (!url || !key)) fail('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY), or pass --dry-run.')
const ctx = { url, key, dryRun: !!opts.dryRun }

if (opts._[0] === 'gift') {
  const code = opts._[1]
  if (!code || !GIFT_CODE_RE.test(code)) fail('Give the gift a code: lower case letters, digits and -, e.g. room-denoise')
  if (!opts.title) fail('Give the gift a --title (what the page shows).')
  const row = { code, title: opts.title, blurb: opts.blurb ?? '', active: true }
  if (opts.plugin) {
    Object.assign(row, { kind: 'plugin', plugin_id: opts.plugin, chain: null })
  } else if (opts.chain) {
    const chain = JSON.parse(await readFile(opts.chain, 'utf8'))
    const params = chain?.params?.slots ? chain.params : chain
    if (!Array.isArray(params?.slots) || !params.slots.length) fail(`${opts.chain} holds no { "slots": [...] }`)
    Object.assign(row, { kind: 'chain', plugin_id: null, chain: { slots: params.slots } })
  } else {
    fail('A gift is a --plugin <id> or a --chain <file.json>.')
  }
  await upsert('invite_gifts', [row], ctx)
  console.log(`Gift ${code} saved. Any handle can open it at ${site}/hi/@<handle>/${code}`)
} else {
  const handles = opts._.filter(a => a.startsWith('@')).map(a => a.slice(1).toLowerCase())
  const code = opts._.find(a => !a.startsWith('@'))
  if (!handles.length || !code) fail('Usage: npm run invite -- @handle [@handle…] <gift-code> [--platform youtube]')
  const bad = handles.filter(h => !HANDLE_RE.test(h))
  if (bad.length) fail(`Not handles: ${bad.map(h => `@${h}`).join(', ')}`)
  const platform = opts.platform ?? null
  if (platform && !PLATFORMS.includes(platform)) fail(`--platform is one of ${PLATFORMS.join(', ')}`)
  await upsert('invites', handles.map(handle => ({ handle, platform, gift_code: code })), ctx)
  for (const h of handles) console.log(`${site.replace(/^https?:\/\//, '')}${invitePath(h)}`)
}
