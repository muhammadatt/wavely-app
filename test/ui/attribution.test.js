import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  readTouch, referrerHost, captureAttribution, readAttribution, clearAttribution,
  attributionPayload, ATTRIBUTION_STORAGE_KEY,
} from '../../src/platform/attribution.js'
import { createAuthStore } from '../../src/auth/authStore.js'

const NOW = 1_764_000_000_000

function memoryStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    map: m,
  }
}

test('referrerHost keeps the hostname only, lowercased, without www', () => {
  assert.equal(referrerHost('https://WWW.Example.com/some/post?id=1#x'), 'example.com')
  assert.equal(referrerHost('android-app://com.google.android.gm/'), 'com.google.android.gm')
  assert.equal(referrerHost(''), null)
  assert.equal(referrerHost('not a url'), null)
})

test('an untagged referral keeps the referring host and the landing path, never their queries', () => {
  const t = readTouch({
    href: 'https://crisp.fm/tools/de-ess-audio-online/?x=1',
    referrer: 'https://someaudioblog.com/2026/best-tools?utm_source=private',
    now: NOW,
  })
  assert.deepEqual(t, {
    referrer: 'someaudioblog.com', source: null, medium: null, campaign: null,
    landing: '/tools/de-ess-audio-online/', firstSeen: NOW,
  })
})

test('utm tags win over ref / source, which are read when untagged (Product Hunt)', () => {
  const tagged = readTouch({
    href: 'https://crisp.fm/?utm_source=reddit&utm_medium=social&utm_campaign=launch&ref=x',
    referrer: '', now: NOW,
  })
  assert.equal(tagged.source, 'reddit')
  assert.equal(tagged.medium, 'social')
  assert.equal(tagged.campaign, 'launch')

  const ph = readTouch({ href: 'https://crisp.fm/?ref=producthunt', referrer: 'https://www.producthunt.com/', now: NOW })
  assert.equal(ph.source, 'producthunt')
  assert.equal(ph.referrer, 'producthunt.com')

  assert.equal(readTouch({ href: 'https://crisp.fm/?source=newsletter', referrer: '', now: NOW }).source, 'newsletter')
})

test('click ids are never kept', () => {
  const t = readTouch({ href: 'https://crisp.fm/?gclid=abc123&fbclid=def456', referrer: '', now: NOW })
  assert.ok(!JSON.stringify(t).includes('abc123'))
  assert.ok(!JSON.stringify(t).includes('def456'))
})

test('a page reached from our own site or one of our flows is not an arrival', () => {
  assert.equal(readTouch({ href: 'https://crisp.fm/', referrer: 'https://crisp.fm/effects/x/', now: NOW }), null)
  assert.equal(readTouch({ href: 'https://www.crisp.fm/', referrer: 'https://crisp.fm/', now: NOW }), null)
  assert.equal(readTouch({ href: 'https://crisp.fm/', referrer: 'https://checkout.stripe.com/c/pay', now: NOW }), null)
  assert.equal(readTouch({ href: 'https://crisp.fm/', referrer: 'https://abcd.supabase.co/auth/v1/verify', now: NOW }), null)
  assert.equal(readTouch({ href: 'https://crisp.fm/', referrer: 'https://accounts.google.com/', now: NOW }), null)
})

test('a direct visit is recorded with no source', () => {
  const t = readTouch({ href: 'https://crisp.fm/', referrer: '', now: NOW })
  assert.equal(t.referrer, null)
  assert.equal(t.source, null)
  assert.equal(t.landing, '/')
})

test('values are cut to their column limits', () => {
  const t = readTouch({ href: `https://crisp.fm/?utm_campaign=${'c'.repeat(400)}`, referrer: '', now: NOW })
  assert.equal(t.campaign.length, 150)
})

test('capture is first touch: later pages never overwrite it', () => {
  const storage = memoryStorage()
  captureAttribution({ storage, href: 'https://crisp.fm/effects/x/?utm_source=reddit', referrer: '', now: NOW })
  captureAttribution({ storage, href: 'https://crisp.fm/?utm_source=other', referrer: 'https://elsewhere.com/', now: NOW + 1 })
  assert.equal(readAttribution(storage).source, 'reddit')
  clearAttribution(storage)
  assert.equal(readAttribution(storage), null)
})

test('capture and read never throw on blocked or corrupt storage', () => {
  const blocked = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() { throw new Error('denied') } }
  assert.equal(captureAttribution({ storage: blocked, href: 'https://crisp.fm/', referrer: '' }), null)
  assert.equal(readAttribution(blocked), null)
  clearAttribution(blocked)
  const corrupt = memoryStorage()
  corrupt.setItem(ATTRIBUTION_STORAGE_KEY, '{nope')
  assert.equal(readAttribution(corrupt), null)
  assert.equal(captureAttribution({ storage: null }), null)
})

test('the payload is always an object, empty for a direct visit, with first_seen in ms', () => {
  assert.deepEqual(attributionPayload(null), {})
  assert.deepEqual(attributionPayload({ referrer: null, source: null, landing: '/', firstSeen: NOW }), { landing: '/', first_seen: NOW })
  assert.deepEqual(attributionPayload({ referrer: 'a.com', extra: 'dropped' }), { referrer: 'a.com' })
})

// ── auth store wiring ─────────────────────────────────────────────────────────

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

function fakeClient() {
  let listener = null
  const calls = { signUp: [], otp: [], rpc: [] }
  return {
    calls,
    emit: (event, s) => listener(event, s),
    rpc: async (name, args) => { calls.rpc.push([name, args]); return { data: null, error: null } },
    auth: {
      onAuthStateChange(cb) { listener = cb },
      signUp: async (args) => { calls.signUp.push(args); return { data: { session: null }, error: null } },
      signInWithOtp: async (args) => { calls.otp.push(args); return { data: {}, error: null } },
      getSession: async () => ({ data: { session: null } }),
    },
  }
}

function store(client, attribution) {
  return createAuthStore({
    client,
    fetchAccount: async () => ({ plan: 'free' }),
    redirectUrl: () => 'https://app.example/',
    cleanUrl: () => {},
    popup: { open: () => null, isPopup: () => false, close: () => {} },
    attribution,
  })
}

function fakeAttribution(value) {
  let current = value
  return { read: () => current, clear: () => { current = null }, get current() { return current } }
}

test('email and magic-link signups carry the attribution as metadata — empty when direct', async () => {
  const client = fakeClient()
  const s = store(client, fakeAttribution({ referrer: 'producthunt.com', source: 'producthunt', landing: '/', firstSeen: NOW }))
  await s.signUp('a@b.co', 'longenough')
  await s.sendMagicLink('a@b.co')
  const expected = { attribution: { referrer: 'producthunt.com', source: 'producthunt', landing: '/', first_seen: NOW } }
  assert.deepEqual(client.calls.signUp[0].options.data, expected)
  assert.deepEqual(client.calls.otp[0].options.data, expected)

  const direct = fakeClient()
  await store(direct, fakeAttribution(null)).signUp('a@b.co', 'longenough')
  assert.deepEqual(direct.calls.signUp[0].options.data, { attribution: {} })
})

test('a new account signing in records its source once and clears the visit', async () => {
  const client = fakeClient()
  const attribution = fakeAttribution({ referrer: 'news.ycombinator.com', landing: '/', firstSeen: NOW })
  const s = store(client, attribution)
  s.start()
  const created = new Date(Date.now() - 60_000).toISOString()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1', created_at: created } })
  await tick()
  assert.deepEqual(client.calls.rpc, [['record_signup_attribution', { attribution: { referrer: 'news.ycombinator.com', landing: '/', first_seen: NOW } }]])
  assert.equal(attribution.current, null)

  // A token refresh for the same user does not record again.
  client.emit('TOKEN_REFRESHED', { access_token: 't2', user: { id: 'u1', created_at: created } })
  await tick()
  assert.equal(client.calls.rpc.length, 1)
})

test('an existing account signing in sends nothing, and the visit is cleared', async () => {
  const client = fakeClient()
  const attribution = fakeAttribution({ referrer: 'x.com' })
  const s = store(client, attribution)
  s.start()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1', created_at: '2025-01-01T00:00:00Z' } })
  await tick()
  assert.equal(client.calls.rpc.length, 0)
  assert.equal(attribution.current, null)
})

test('a failed record keeps the visit for another try and never breaks the sign-in', async () => {
  const client = fakeClient()
  client.rpc = async () => ({ data: null, error: { message: 'nope' } })
  const attribution = fakeAttribution({ referrer: 'x.com' })
  const s = store(client, attribution)
  s.start()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1', created_at: new Date().toISOString() } })
  await tick()
  assert.equal(s.state.status, 'signedIn')
  assert.deepEqual(attribution.current, { referrer: 'x.com' })
})
