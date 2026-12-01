import { test } from 'node:test'
import assert from 'node:assert/strict'

import { trackEvent, ANALYTICS_EVENTS } from '../../src/platform/analytics.js'
import { handleBillingReturn } from '../../src/auth/billing.js'
import { createAuthStore } from '../../src/auth/authStore.js'

test('trackEvent calls Plausible with props, and is a silent no-op without it', () => {
  const calls = []
  trackEvent('Upgrade', { plan: 'pro' }, { plausible: (...a) => calls.push(a) })
  trackEvent('Signup', null, { plausible: (...a) => calls.push(a) })
  assert.deepEqual(calls, [['Upgrade', { props: { plan: 'pro' } }], ['Signup', undefined]])

  trackEvent('Signup', null, {})
  trackEvent('Signup', null, null)
  trackEvent('Signup', null, { plausible: () => { throw new Error('blocked') } })
})

test('a completed checkout counts the Upgrade goal with its plan; a cancel counts nothing', async () => {
  const win = (href) => ({ name: '', location: { href }, history: { state: null, replaceState() {} } })
  const tracked = []
  const track = (...a) => tracked.push(a)
  const client = { completeCheckout: async () => ({ plan: 'pro' }) }

  await handleBillingReturn({ client, whenSignedIn: async () => true, win: win('https://a.example/?checkout=success&session_id=cs_1'), makeChannel: () => null, track })
  await handleBillingReturn({ client, whenSignedIn: async () => true, win: win('https://a.example/?checkout=cancel'), makeChannel: () => null, track })
  assert.deepEqual(tracked, [[ANALYTICS_EVENTS.upgrade, { plan: 'pro' }]])
})

test("a new account's first sign-in counts the Signup goal once; an old account's counts nothing", async () => {
  let listener = null
  const client = {
    rpc: async () => ({ error: null }),
    auth: { onAuthStateChange(cb) { listener = cb }, getSession: async () => ({ data: { session: null } }) },
  }
  const tracked = []
  const store = createAuthStore({
    client, fetchAccount: async () => ({ plan: 'free' }), cleanUrl: () => {},
    popup: { open: () => null, isPopup: () => false, close: () => {} },
    attribution: { read: () => null, clear: () => {} },
    track: (name) => tracked.push(name),
  })
  store.start()
  const fresh = { access_token: 't', user: { id: 'u1', created_at: new Date().toISOString() } }
  listener('SIGNED_IN', fresh)
  listener('SIGNED_IN', fresh) // a refocus re-emits it for the same user
  listener('SIGNED_IN', { access_token: 't', user: { id: 'u2', created_at: '2025-01-01T00:00:00Z' } })
  await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(tracked, ['Signup'])
})
