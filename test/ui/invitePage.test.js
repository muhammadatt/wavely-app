import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { inviteFromPath, invitePath } from '../../src/invite/route.js'
import { describeEffect, effectChoices, effectForSlug, giftEditorHref, showcaseFaces } from '../../src/invite/gift.js'
import { openFromSearch, openFileUrl, tryOutUrl, openUrl, publishedMarketingIds } from '../../src/content/marketing/index.js'
import { isInvitePath } from '../../vite.config.js'
import { inviteForward, rememberInvite, forgetInvite, PENDING_INVITE_KEY, PENDING_INVITE_MS } from '../../src/invite/pendingInvite.js'

test('invite paths: every spelling a person might type', () => {
  const want = { handle: 'user4567', display: '@user4567', slug: null }
  assert.deepEqual(inviteFromPath('/hi/@user4567'), want)
  assert.deepEqual(inviteFromPath('/hi/@user4567/'), want)
  assert.deepEqual(inviteFromPath('/hi/user4567'), want)
  assert.deepEqual(inviteFromPath('/hi/%40user4567'), want)
  assert.deepEqual(inviteFromPath('/hi/@User4567'), { handle: 'user4567', display: '@User4567', slug: null })
  assert.deepEqual(inviteFromPath('/hi/@john.doe/Room-Denoise'), { handle: 'john.doe', display: '@john.doe', slug: 'room-denoise' })
  // A gift segment that is not a code is ignored, not fatal.
  assert.equal(inviteFromPath('/hi/@a/<script>').slug, null)
  for (const bad of ['/hi/', '/hi', '/hi/@', '/hi/@a b', '/hi/@x/y/z', '/s/abc', `/hi/@${'a'.repeat(31)}`, '/hi/%E0%A4%A']) {
    assert.equal(inviteFromPath(bad), null, bad)
  }
})

test('invitePath is the short form, and round-trips', () => {
  assert.equal(invitePath('@User4567'), '/hi/@user4567')
  assert.equal(invitePath('john.doe', 'room-denoise'), '/hi/@john.doe/room-denoise')
  assert.deepEqual(inviteFromPath(invitePath('john.doe', 'room-denoise')), { handle: 'john.doe', display: '@john.doe', slug: 'room-denoise' })
  assert.throws(() => invitePath('a b'))
  assert.throws(() => invitePath('a', 'Bad Slug'))
})

test('the dev rewrite and vercel.json both send invite paths to the entry', () => {
  for (const p of ['/hi/@user4567', '/hi/@john.doe', '/hi/@a/room-denoise', '/hi/@a/room-denoise/']) assert.ok(isInvitePath(p), p)
  for (const p of ['/hi/index.html', '/hip', '/hi/a/b/c', '/']) assert.ok(!isInvitePath(p), p)
  const vercel = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'))
  const sources = vercel.rewrites.filter(r => r.destination === '/hi/index.html').map(r => r.source)
  assert.deepEqual(sources.sort(), ['/hi/:handle', '/hi/:handle/:gift'])
})

const AUDIO = { 'spectral-denoise': { samples: { fan: { on: '/on.mp3', off: '/off.mp3' } } } }

test('the link’s effect slug resolves in the build, old slugs included, with no lookup', () => {
  const e = effectForSlug('room-denoise', { audio: AUDIO })
  assert.equal(e.id, 'spectral-denoise')
  assert.equal(e.name, 'SoftRoom Denoiser')
  assert.equal(e.href, '/effects/room-denoise/')
  assert.equal(e.face, '/help/shots/room-denoise/face.jpg')
  assert.equal(e.sample.id, 'fan')
  assert.equal(effectForSlug('spectral-denoise').id, 'spectral-denoise')
  // Unknown, empty, or hidden from production: the generic gift.
  for (const s of ['nope', null, '', 'saturation-workbench']) assert.equal(effectForSlug(s), null, s)
  assert.equal(describeEffect('saturation-bench', { devBuild: true }).name, 'Saturation Workbench')
})

test('the picker and the showcase only offer published effects', () => {
  const ids = publishedMarketingIds(false)
  const choices = effectChoices(false)
  assert.deepEqual(choices.map(c => c.id).sort(), [...ids].sort())
  assert.deepEqual(choices.map(c => c.name), [...choices.map(c => c.name)].sort((a, b) => a.localeCompare(b)))
  const faces = showcaseFaces(false)
  assert.ok(faces.length >= 2)
  for (const f of faces) {
    assert.ok(ids.includes(f.id))
    assert.ok(existsSync(new URL(`../../public${f.face}`, import.meta.url)), f.face)
  }
})

test('editor links: with an effect, and without one', () => {
  const e = effectForSlug('room-denoise', { audio: AUDIO })
  const key = 'a'.repeat(24)
  assert.equal(giftEditorHref(e, 'demo'), tryOutUrl('spectral-denoise', 'fan'))
  assert.equal(giftEditorHref(e, 'file', { handoffKey: key }), openUrl('spectral-denoise', key))
  assert.equal(giftEditorHref(e, 'later'), openUrl('spectral-denoise'))
  const bare = effectForSlug('room-denoise', { audio: {} })
  assert.equal(bare.sample, null)
  assert.equal(giftEditorHref(bare, 'demo'), openUrl('spectral-denoise'))
  assert.equal(giftEditorHref(null, 'file', { handoffKey: key }), openFileUrl(key))
  assert.equal(giftEditorHref(null, 'later'), '/')
  assert.equal(giftEditorHref(null, 'demo'), '/')
})

test('open=file: the visitor’s file with no effect', () => {
  const key = 'c'.repeat(24)
  assert.equal(openFileUrl(key), `/?open=file&handoff=${key}`)
  assert.deepEqual(openFromSearch(`?open=file&handoff=${key}`), { windowId: null, title: null, handoff: key, firstStep: null })
  assert.equal(openFromSearch('?open=file&handoff=../x').handoff, null)
  // Effect links are unchanged.
  assert.equal(openFromSearch('?open=room-denoise').windowId, 'spectral-denoise')
})

test('an auth return that lands on the editor goes back to the pending invite', () => {
  const store = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k) } }
  const back = 'https://crisp.fm/?code=abc#x'
  let storage = store()
  assert.equal(inviteForward(back, { storage }), null, 'nothing pending')

  rememberInvite('/hi/@mika/de-esser', { storage, now: 1000 })
  for (const href of ['https://crisp.fm/', 'https://crisp.fm/?checkout=success&session_id=1']) {
    assert.equal(inviteForward(href, { storage, now: 2000 }), null, `${href} is not an auth return`)
  }
  assert.equal(inviteForward(back, { storage, now: 2000 }), '/hi/@mika/de-esser?code=abc#x')
  // A dead link first must not use the invite up: the next one still gets there.
  const dead = '?error=access_denied&error_code=otp_expired'
  assert.equal(inviteForward(`https://crisp.fm/${dead}`, { storage, now: 2000 }), `/hi/@mika/de-esser${dead}`)
  assert.equal(inviteForward('https://crisp.fm/#error=access_denied', { storage, now: 2000 }), '/hi/@mika/de-esser#error=access_denied')
  assert.equal(inviteForward('https://crisp.fm/#share=abc', { storage, now: 2000 }), null)
  assert.equal(inviteForward(back, { storage, now: 2000 }), '/hi/@mika/de-esser?code=abc#x')
  forgetInvite(storage)
  assert.equal(inviteForward(back, { storage, now: 2000 }), null, 'signed in, or a link asked for in the editor')

  rememberInvite('/hi/@mika', { storage, now: 1000 })
  assert.equal(inviteForward(back, { storage, now: 1001 + PENDING_INVITE_MS }), null, 'too old')

  // Only ever an invite path, whatever storage holds.
  rememberInvite('/', { storage })
  assert.equal(inviteForward(back, { storage }), null)
  storage.setItem(PENDING_INVITE_KEY, JSON.stringify({ path: '//evil.example/', at: 1 }))
  assert.equal(inviteForward(back, { storage, now: 2 }), null)
  storage.setItem(PENDING_INVITE_KEY, 'not json')
  assert.equal(inviteForward(back, { storage }), null)
})
