import { test } from 'node:test'
import assert from 'node:assert/strict'

import { trackEvent, ANALYTICS_EVENTS } from '../../src/platform/analytics.js'
import { handleBillingReturn } from '../../src/auth/billing.js'
import { createAuthStore } from '../../src/auth/authStore.js'

test('trackEvent calls Plausible with props and resolves on its callback; without it, at once', async () => {
  const calls = []
  const plausible = (name, opts) => { calls.push([name, opts.props]); opts.callback() }
  await trackEvent('Upgrade', { plan: 'pro' }, { plausible })
  await trackEvent('Signup', null, { plausible })
  assert.deepEqual(calls, [['Upgrade', { plan: 'pro' }], ['Signup', undefined]])

  await trackEvent('Signup', null, {})
  await trackEvent('Signup', null, null)
  await trackEvent('Signup', null, { plausible: () => { throw new Error('blocked') } })
})

test('trackEvent gives up waiting after its timeout when the callback never comes', async () => {
  const started = Date.now()
  await trackEvent('Upgrade', null, { plausible: () => {} }, 20)
  assert.ok(Date.now() - started < 1000)
})

test('the billing tab waits for the Upgrade goal before closing itself', async () => {
  const order = []
  const win = {
    name: 'wavely-billing', location: { href: 'https://a.example/?checkout=success&session_id=cs_1' },
    history: { state: null, replaceState() {} }, close: () => order.push('close'),
  }
  await handleBillingReturn({
    client: { completeCheckout: async () => ({ plan: 'pro' }) }, whenSignedIn: async () => true, win, makeChannel: () => null,
    track: () => new Promise((r) => setTimeout(() => { order.push('sent'); r() }, 10)),
  })
  assert.deepEqual(order, ['sent', 'close'])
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

test('the Signup goal is counted only when the database says this was the first sign-in', async () => {
  let listener = null
  let first = true
  const client = {
    rpc: async () => { const data = first; first = false; return { data, error: null } },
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
