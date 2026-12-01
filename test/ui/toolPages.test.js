import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

import { TOOLS, TOOL_GROUPS, groupedTools, publishedToolSlugs, relatedTools, toolFeature, toolFaqLd, toolUrl } from '../../src/content/tools/index.js'
import { getIcon } from '../../src/ui/icons.js'
import { MARKETING, marketingSlug, openFromSearch, openUrl } from '../../src/content/marketing/index.js'
import { toolSlugFromPath } from '../../src/tools/route.js'
import { isHandoffKey, newHandoffKey } from '../../src/platform/fileHandoff.js'

/**
 * The task landing pages (`src/content/tools/`): each is a door into one
 * effect, borrows that effect page's rendered sample, and hands the visitor's
 * file to the editor through `openUrl`. These pin the links between them.
 */

test('every tool page points at an effect page and one of its samples', () => {
  for (const [slug, t] of Object.entries(TOOLS)) {
    assert.ok(MARKETING[t.effect], `${slug}: effect ${t.effect} has an effect page`)
    if (t.sample) {
      assert.ok(MARKETING[t.effect].samples?.some(s => s.id === t.sample), `${slug}: sample ${t.sample} is one of ${t.effect}'s`)
      assert.ok(existsSync(new URL(`../../src/content/marketing/audio/${t.effect}.json`, import.meta.url)), `${slug}: ${t.effect} has rendered audio`)
    }
  }
})

test('every tool page has the fields the template draws', () => {
  const keywords = new Set()
  for (const [slug, t] of Object.entries(TOOLS)) {
    assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${slug}: lower-case slug`)
    for (const k of ['name', 'blurb', 'icon', 'keyword', 'title', 'h1', 'subhead', 'description']) assert.ok(t[k], `${slug}: ${k}`)
    assert.ok(getIcon(t.icon), `${slug}: icon ${t.icon} is in icons.js`)
    assert.ok(t.description.length <= 160, `${slug}: description ≤ 160 characters (${t.description.length})`)
    assert.ok(t.title.length <= 70, `${slug}: title ≤ 70 characters (${t.title.length})`)
    assert.equal(t.steps.length, 3, `${slug}: three steps`)
    assert.ok(t.faq.length >= 3 && t.faq.length <= 6, `${slug}: 3–6 questions`)
    assert.ok(!keywords.has(t.keyword), `${slug}: one page per keyword`)
    keywords.add(t.keyword)
    for (const r of t.related) {
      assert.ok(TOOLS[r], `${slug}: related ${r} exists`)
      assert.notEqual(r, slug, `${slug}: not related to itself`)
    }
  }
})

test('a page whose copy says free is free, or dev-only', () => {
  for (const [slug, t] of Object.entries(TOOLS)) {
    const saysFree = /\bFree\b/.test(t.subhead)
    if (saysFree && toolFeature(slug)) assert.fail(`${slug}: says free but its effect is ${toolFeature(slug)}`)
    if (t.feature === null && MARKETING[t.effect].feature) {
      assert.equal(t.release, 'dev', `${slug}: overrides a paid effect to free, so it must wait in dev for the free version`)
    }
  }
})

test('dev-only pages stay out of production builds', () => {
  const prod = publishedToolSlugs(false)
  for (const [slug, t] of Object.entries(TOOLS)) {
    if (t.release === 'dev') assert.ok(!prod.includes(slug), `${slug}: dev-only`)
    assert.ok(publishedToolSlugs(true).includes(slug), `${slug}: in a dev build`)
  }
})

test('every page has a How to heading, an illustration kind, a mini window and a result', async () => {
  const { DEMO_KINDS, wavePath } = await import('../../src/tools/illustration.js')
  for (const [slug, t] of Object.entries(TOOLS)) {
    assert.match(t.howTo, /^How to /, `${slug}: howTo starts "How to"`)
    assert.ok(DEMO_KINDS.includes(t.demo), `${slug}: demo ${t.demo} is a known kind`)
    assert.ok(t.result && t.result.length <= 28 && !/\d/.test(t.result), `${slug}: result is a few words, no figures`)
    const m = t.mini
    assert.ok(m && Array.isArray(m.name) && m.name.length === 2 && m.name.every(Boolean), `${slug}: mini has a two-part name`)
    assert.ok(m.knobs?.length >= 1 && m.knobs.length <= 2, `${slug}: mini shows one or two knobs`)
    for (const [label, v, shown] of m.knobs) {
      assert.ok(label && v >= 0 && v <= 100, `${slug}: knob ${label} is 0–100`)
      assert.ok(shown === undefined || (typeof shown === 'string' && shown.length <= 4), `${slug}: knob ${label} prints a short value`)
    }
  }
  for (const k of DEMO_KINDS) {
    const d = wavePath(k, true, 60)
    assert.match(d, /^M0,[\d.]+L.*Z$/, `${k}: a closed path`)
    assert.notEqual(wavePath(k, false, 60), d, `${k}: before and after differ`)
  }
})

test('the Enhance audio index: every page in exactly one group', () => {
  const seen = TOOL_GROUPS.flatMap(g => g.slugs)
  assert.deepEqual([...seen].sort(), Object.keys(TOOLS).sort(), 'each page is in a group, and only real pages are')
  assert.equal(new Set(seen).size, seen.length, 'no page in two groups')
  // Production leaves a dev-only page out, and drops a group that empties.
  const prod = groupedTools(publishedToolSlugs(false))
  assert.ok(prod.every(g => g.slugs.length && g.slugs.every(s => publishedToolSlugs(false).includes(s))))
})

test('related tools: own picks first, topped up to six, never itself', () => {
  const pub = publishedToolSlugs(true)
  const rel = relatedTools('de-ess-audio', pub)
  assert.equal(rel.length, Math.min(6, pub.length - 1))
  assert.deepEqual(rel.slice(0, TOOLS['de-ess-audio'].related.length), TOOLS['de-ess-audio'].related)
  assert.ok(!rel.includes('de-ess-audio'))
})

test('the FAQ becomes FAQPage JSON-LD', () => {
  const ld = toolFaqLd('de-ess-audio')
  assert.equal(ld['@type'], 'FAQPage')
  assert.equal(ld.mainEntity.length, TOOLS['de-ess-audio'].faq.length)
  assert.equal(ld.mainEntity[0].acceptedAnswer.text, TOOLS['de-ess-audio'].faq[0].a)
})

test('paths map to tool pages', () => {
  assert.equal(toolSlugFromPath('/tools/'), null)
  assert.equal(toolSlugFromPath('/tools'), null)
  assert.equal(toolSlugFromPath('/tools/de-ess-audio/'), 'de-ess-audio')
  assert.equal(toolSlugFromPath('/tools/de-ess-audio'), 'de-ess-audio')
  assert.equal(toolSlugFromPath('/effects/de-esser/'), null)
  assert.equal(toolUrl('de-ess-audio'), '/tools/de-ess-audio/')
})

test('the open-with link round-trips and only accepts real keys', () => {
  const key = newHandoffKey()
  assert.ok(isHandoffKey(key))
  const url = openUrl('de-esser', key)
  assert.equal(url, `/?open=${marketingSlug('de-esser')}&handoff=${key}`)
  const got = openFromSearch(url.slice(1))
  assert.equal(got.windowId, 'de-esser')
  assert.equal(got.handoff, key)
  assert.equal(openFromSearch(`?open=${marketingSlug('de-esser')}&handoff=../../etc`).handoff, null)
  assert.equal(openFromSearch(`?open=${marketingSlug('de-esser')}`).handoff, null)
  assert.equal(openFromSearch('?open=not-an-effect'), null)
  assert.equal(openFromSearch(`?open=${marketingSlug('loudness')}`).firstStep, 'apply')
})

test('the dev rewrite and the build input cover /tools/', () => {
  const config = readFileSync(new URL('../../vite.config.js', import.meta.url), 'utf8')
  assert.ok(config.includes("req.url = '/tools/index.html'"))
  assert.ok(config.includes("tools: fileURLToPath(new URL('./tools/index.html'"))
})
