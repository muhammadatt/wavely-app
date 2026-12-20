import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inviteFromPath, invitePath } from '../../src/invite/route.js'
import { createInviteApi, normalizeInvite, platformLabel } from '../../src/api/invites.js'
import { describeGift, giftEditorHref, giftSharePayload } from '../../src/invite/gift.js'
import { openFromSearch, openFileUrl, tryOutUrl, openUrl } from '../../src/content/marketing/index.js'
import { normalizeShare } from '../../src/audio/shareLink.js'
import { isInvitePath } from '../../vite.config.js'

test('invite paths: every spelling a person might type', () => {
  const want = { handle: 'user4567', display: '@user4567', code: null }
  assert.deepEqual(inviteFromPath('/hi/@user4567'), want)
  assert.deepEqual(inviteFromPath('/hi/@user4567/'), want)
  assert.deepEqual(inviteFromPath('/hi/user4567'), want)
  assert.deepEqual(inviteFromPath('/hi/%40user4567'), want)
  assert.deepEqual(inviteFromPath('/hi/@User4567'), { handle: 'user4567', display: '@User4567', code: null })
  assert.deepEqual(inviteFromPath('/hi/@john.doe/Vox-1'), { handle: 'john.doe', display: '@john.doe', code: 'vox-1' })
  // A gift segment that is not a code is ignored, not fatal.
  assert.equal(inviteFromPath('/hi/@a/<script>').code, null)
  for (const bad of ['/hi/', '/hi', '/hi/@', '/hi/@a b', '/hi/@x/y/z', '/s/abc', `/hi/@${'a'.repeat(31)}`, '/hi/%E0%A4%A']) {
    assert.equal(inviteFromPath(bad), null, bad)
  }
})

test('invitePath is the short form, and round-trips', () => {
  assert.equal(invitePath('@User4567'), '/hi/@user4567')
  assert.equal(invitePath('john.doe', 'vox-1'), '/hi/@john.doe/vox-1')
  assert.deepEqual(inviteFromPath(invitePath('john.doe', 'vox-1')), { handle: 'john.doe', display: '@john.doe', code: 'vox-1' })
  assert.throws(() => invitePath('a b'))
  assert.throws(() => invitePath('a', 'Bad Code'))
})

test('the dev rewrite and vercel.json both send invite paths to the entry', () => {
  for (const p of ['/hi/@user4567', '/hi/@john.doe', '/hi/@a/vox-1', '/hi/@a/vox-1/']) assert.ok(isInvitePath(p), p)
  for (const p of ['/hi/index.html', '/hip', '/hi/a/b/c', '/']) assert.ok(!isInvitePath(p), p)
  const vercel = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'))
  const sources = vercel.rewrites.filter(r => r.destination === '/hi/index.html').map(r => r.source)
  assert.deepEqual(sources.sort(), ['/hi/:handle', '/hi/:handle/:gift'])
})

const CHAIN = { slots: [{ plugin: 'opto-smooth', active: true, settings: {} }, { plugin: 'de-esser', active: true, settings: {} }] }

test('normalizeInvite keeps only what the page draws', () => {
  const inv = normalizeInvite({
    handle: 'user4567', platform: 'youtube', claimed: false, extra: 'x',
    gift: { code: 'room-denoise', kind: 'plugin', plugin_id: 'spectral-denoise', title: '  Room   Denoise ', blurb: '' },
  })
  assert.deepEqual(inv, {
    handle: 'user4567', platform: 'youtube', claimed: false,
    gift: { kind: 'plugin', pluginId: 'spectral-denoise', code: 'room-denoise', title: 'Room Denoise', blurb: '' },
  })
  assert.equal(normalizeInvite({ gift: { kind: 'chain', chain: CHAIN, title: 'Mine' }, platform: 'myspace' }).platform, null)
  for (const bad of [null, [], {}, { gift: { kind: 'plugin', title: 'x' } }, { gift: { kind: 'chain', chain: { slots: [] }, title: 'x' } },
    { gift: { kind: 'plugin', plugin_id: '../x', title: 'x' } }, { gift: { kind: 'plugin', plugin_id: 'x', title: '' } }, { gift: { kind: 'zip', title: 'x' } }]) {
    assert.equal(normalizeInvite(bad), null, JSON.stringify(bad))
  }
  assert.equal(platformLabel('youtube'), 'YouTube')
  assert.equal(platformLabel('other'), null)
})

test('the invite API calls the two functions and survives failures', async () => {
  const calls = []
  const client = {
    async rpc(fn, args) {
      calls.push([fn, args])
      if (args.p_handle === 'boom') throw new Error('network')
      if (args.p_handle === 'err') return { data: null, error: { message: 'denied' } }
      return { data: { handle: args.p_handle, gift: { kind: 'plugin', plugin_id: 'spectral-denoise', title: 'Room Denoise' } }, error: null }
    },
  }
  const api = createInviteApi(client)
  assert.equal((await api.get('user4567')).invite.gift.pluginId, 'spectral-denoise')
  await api.claim('user4567', 'room-denoise')
  assert.deepEqual(calls.map(c => c[0]), ['get_invite', 'claim_invite'])
  assert.deepEqual(calls[1][1], { p_handle: 'user4567', p_code: 'room-denoise' })
  assert.deepEqual(await api.get('boom'), { invite: null, error: 'network' })
  assert.deepEqual(await api.get('err'), { invite: null, error: 'denied' })
  assert.deepEqual(await createInviteApi(null).get('x'), { invite: null, error: 'unavailable' })
})

const AUDIO = { 'spectral-denoise': { samples: { fan: { on: '/on.mp3', off: '/off.mp3' } } } }

test('a plugin gift: its effect, face, sample and editor links', () => {
  const d = describeGift({ kind: 'plugin', pluginId: 'spectral-denoise', title: 'Room Denoise', blurb: '' }, { audio: AUDIO })
  assert.equal(d.effect.name, 'Room Denoise')
  assert.equal(d.effect.href, '/effects/room-denoise/')
  assert.equal(d.effect.face, '/help/shots/room-denoise/face.jpg')
  assert.equal(d.sample.id, 'fan')
  assert.equal(giftEditorHref(d, 'demo'), tryOutUrl('spectral-denoise', 'fan'))
  assert.equal(giftEditorHref(d, 'file', { handoffKey: 'a'.repeat(24) }), openUrl('spectral-denoise', 'a'.repeat(24)))
  assert.equal(giftEditorHref(d, 'later'), openUrl('spectral-denoise'))
  // No sample in this build: no demo, and asking for one opens the editor.
  const bare = describeGift({ kind: 'plugin', pluginId: 'spectral-denoise', title: 'x', blurb: '' }, { audio: {} })
  assert.equal(bare.sample, null)
  assert.equal(giftEditorHref(bare, 'demo'), openUrl('spectral-denoise'))
  // An effect production hides, or one that does not exist, is no gift.
  assert.equal(describeGift({ kind: 'plugin', pluginId: 'saturation-bench', title: 'x', blurb: '' }), null)
  assert.equal(describeGift({ kind: 'plugin', pluginId: 'nope', title: 'x', blurb: '' }), null)
  assert.equal(giftEditorHref(null, 'demo'), '/')
})

test('a chain gift: its plugins, the share payload and the editor link', () => {
  const g = { kind: 'chain', chain: { slots: [...CHAIN.slots, { plugin: 'fet-punch', active: false }, { plugin: 'nope' }] }, title: 'My chain', blurb: '' }
  const d = describeGift(g)
  assert.deepEqual(d.plugins, ['LA Vintage 2A', 'De-Esser'])
  assert.equal(d.sample, null)
  const payload = giftSharePayload(g)
  assert.ok(normalizeShare(payload), 'the payload is one the editor reads')
  assert.equal(payload.name, 'My chain')
  assert.equal(giftEditorHref(d, 'later', { shareCode: 'zABC' }), '/#share=zABC')
  assert.equal(giftEditorHref(d, 'file', { handoffKey: 'b'.repeat(24), shareCode: 'zABC' }), `/?open=file&handoff=${'b'.repeat(24)}#share=zABC`)
  assert.equal(describeGift({ kind: 'chain', chain: { slots: [{ plugin: 'nope' }] }, title: 'x' }), null)
  assert.equal(giftSharePayload({ kind: 'plugin' }), null)
})

test('open=file: the visitor’s file with no effect', () => {
  const key = 'c'.repeat(24)
  assert.equal(openFileUrl(key), `/?open=file&handoff=${key}`)
  assert.deepEqual(openFromSearch(`?open=file&handoff=${key}`), { windowId: null, title: null, handoff: key, firstStep: null })
  assert.equal(openFromSearch('?open=file&handoff=../x').handoff, null)
  // Effect links are unchanged.
  assert.equal(openFromSearch('?open=room-denoise').windowId, 'spectral-denoise')
})
