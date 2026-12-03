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

test('a corrupt stored value is replaced by the current page, not kept forever', () => {
  const storage = memoryStorage()
  storage.setItem(ATTRIBUTION_STORAGE_KEY, '{nope')
  captureAttribution({ storage, href: 'https://crisp.fm/?utm_source=reddit', referrer: '', now: NOW })
  assert.equal(readAttribution(storage).source, 'reddit')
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
  const calls = { signUp: [], otp: [], rpc: [], updateUser: [] }
  return {
    calls,
    emit: (event, s) => listener(event, s),
    // The database answers true to the first call per account only.
    rpc: async (name, args) => { calls.rpc.push([name, args]); return { data: calls.rpc.length === 1, error: null } },
    auth: {
      updateUser: async (args) => { calls.updateUser.push(args); return { data: {}, error: null } },
      onAuthStateChange(cb) { listener = cb },
      signUp: async (args) => { calls.signUp.push(args); return { data: { session: null }, error: null } },
      signInWithOtp: async (args) => { calls.otp.push(args); return { data: {}, error: null } },
      getSession: async () => ({ data: { session: null } }),
    },
  }
}

function store(client, attribution, { isPopup = false, track = () => {} } = {}) {
  return createAuthStore({
    client,
    fetchAccount: async () => ({ plan: 'free' }),
    redirectUrl: () => 'https://app.example/',
    cleanUrl: () => {},
    popup: { open: () => null, isPopup: () => isPopup, close: () => {} },
    attribution,
    track,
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

test('a sign-in records its source and clears the visit; a token refresh does not record again', async () => {
  const client = fakeClient()
  const attribution = fakeAttribution({ referrer: 'news.ycombinator.com', landing: '/', firstSeen: NOW })
  const s = store(client, attribution)
  s.start()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1' } })
  await tick()
  assert.deepEqual(client.calls.rpc, [['record_signup_attribution', { attribution: { referrer: 'news.ycombinator.com', landing: '/', first_seen: NOW } }]])
  assert.equal(attribution.current, null)

  client.emit('TOKEN_REFRESHED', { access_token: 't2', user: { id: 'u1' } })
  await tick()
  assert.equal(client.calls.rpc.length, 1)
})

test("the Signup goal follows the database's answer, not the browser's clock or tab count", async () => {
  // Two tabs see the same new account sign in; the database says true once.
  const client = fakeClient()
  const tracked = []
  const tabA = store(client, fakeAttribution(null), { track: (n) => tracked.push(n) })
  tabA.start()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1', created_at: '2000-01-01T00:00:00Z' } })
  await tick()
  client.emit('SIGNED_OUT', null)
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1' } })
  await tick()
  assert.deepEqual(tracked, ['Signup'])
})

test('the OAuth popup sends nothing: it closes, and the editor tab records the sign-in', async () => {
  const client = fakeClient()
  const s = store(client, fakeAttribution(null), { isPopup: true })
  s.start()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1' } })
  await tick()
  assert.equal(client.calls.rpc.length, 0)
})

test("an email signup's copy of the source in user metadata is cleared once recorded", async () => {
  const client = fakeClient()
  const s = store(client, fakeAttribution(null))
  s.start()
  client.emit('SIGNED_IN', { access_token: 't', user: { id: 'u1', user_metadata: { attribution: { referrer: 'x.com' } } } })
  await tick()
  assert.deepEqual(client.calls.updateUser, [{ data: { attribution: null } }])

  const plain = fakeClient()
  const t = store(plain, fakeAttribution(null))
  t.start()
  plain.emit('SIGNED_IN', { access_token: 't', user: { id: 'u2', user_metadata: { attribution: null } } })
  await tick()
  assert.equal(plain.calls.updateUser.length, 0)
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
