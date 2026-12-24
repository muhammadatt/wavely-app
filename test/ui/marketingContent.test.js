import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  MARKETING, marketingSlug, marketingIdForSlug, marketingUrl, publishedMarketingIds, spotOnFace,
} from '../../src/content/marketing/index.js'
import { HELP, HELP_META, helpSlug } from '../../src/content/help/index.js'
import { FEATURES } from '../../src/auth/plans.js'
import { marketingSlugFromPath } from '../../src/marketing/route.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const json = p => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))

/**
 * The marketing pages borrow the help pages' control text and screenshots and
 * play audio the render script made. None of that can be checked by looking at
 * the page, so the links between them are pinned here.
 */

test('every marketing page is an effect with a help entry, at the help page’s slug', () => {
  for (const id of Object.keys(MARKETING)) {
    assert.ok(HELP[id] && HELP_META[id], `${id}: no help entry`)
    assert.equal(marketingSlug(id), helpSlug(id))
    assert.equal(marketingIdForSlug(marketingSlug(id)), id)
    assert.equal(marketingUrl(id), `/effects/${helpSlug(id)}/`)
  }
})

test('the shape holds: copy, a search description, the overview and its features, specs', () => {
  for (const [id, p] of Object.entries(MARKETING)) {
    for (const k of ['eyebrow', 'headline', 'description']) assert.equal(typeof p[k], 'string', `${id}.${k}`)
    assert.ok(p.description.length <= 160, `${id}: description is ${p.description.length} characters (search results cut at ~160)`)
    assert.ok(Array.isArray(p.pitch) && p.pitch.length >= 1 && p.pitch.length <= 2, `${id}.pitch`)
    assert.equal(typeof p.overviewTitle, 'string', `${id}.overviewTitle`)
    assert.ok(p.overviewTitle.length <= 48 && !/[.]$/.test(p.overviewTitle) && p.overviewTitle !== 'Overview',
      `${id}.overviewTitle: a short line of its own, no full stop`)
    assert.ok(Array.isArray(p.overview) && p.overview.length === 2, `${id}.overview: design 3b is a lead paragraph and one more`)
    assert.ok(Array.isArray(p.features) && p.features.length >= 7 && p.features.length <= 12, `${id}.features: 7–12 items (owner, December 2026)`)
    assert.equal(new Set(p.features.map(f => f.title)).size, p.features.length, `${id}: a feature title is listed twice`)
    for (const f of p.features) {
      assert.ok(f && typeof f.title === 'string' && typeof f.text === 'string', `${id}: a feature is { title, text }`)
      assert.ok(f.title.split(/\s+/).length <= 5, `${id}: “${f.title}” — a title is a few words`)
      // The list's voice: a lower-case clause after the title, no full stop.
      // (A product or control name may open it: “Peak Reduction does…”.)
      assert.ok(!/[.]$/.test(f.text) && !f.text.includes('\n'), `${id}: “${f.text}” — one line, no full stop`)
    }
    for (const s of p.specs) assert.ok(s.label && s.value, `${id}: spec needs label and value`)
    if (p.feature) assert.ok(FEATURES[p.feature], `${id}: unknown plan feature ${p.feature}`)
  }
})

test('every hotspot is a documented control with a box on the screenshot', () => {
  for (const [id, p] of Object.entries(MARKETING)) {
    const shots = json(`src/content/help/shots/${id}.json`)
    assert.ok(existsSync(join(ROOT, 'public', shots.panel.src)), `${id}: panel screenshot missing`)
    assert.ok(shots.face && existsSync(join(ROOT, 'public', shots.face.src)), `${id}: faceplate crop missing — re-run npm run help:shots -- ${id}`)
    const seen = new Set()
    for (const h of p.hotspots) {
      assert.ok(!seen.has(h.shot), `${id}: hotspot ${h.shot} twice`)
      seen.add(h.shot)
      assert.ok(HELP[id].controls.some(c => c.shot === h.shot), `${id}: no help control carries shot ${h.shot}`)
      const at = shots.controls[h.shot]?.at
      assert.ok(at, `${id}: ${h.shot} has no box — re-run npm run help:shots -- ${id}`)
      // The page shows the faceplate alone (face.jpg), so a hotspot must lie on it,
      // not in the window's header or footer.
      assert.ok(spotOnFace(at, shots.face ?? { ...shots.panel, x: 0, y: 0 }), `${id}: ${h.shot}'s box falls off the faceplate`)
    }
  }
})

test('samples are unique, briefed, and every rendered one has both takes on disk', () => {
  for (const [id, p] of Object.entries(MARKETING)) {
    const ids = p.samples.map(s => s.id)
    assert.equal(new Set(ids).size, ids.length, `${id}: duplicate sample id`)
    for (const s of p.samples) {
      assert.match(s.id, /^[a-z0-9-]+$/, `${id}: sample id ${s.id} must be a plain file name`)
      for (const k of ['title', 'text', 'setting', 'brief']) assert.ok(s[k], `${id}/${s.id}: ${k}`)
    }
    const path = `src/content/marketing/audio/${id}.json`
    if (!existsSync(join(ROOT, path))) continue
    for (const [sid, a] of Object.entries(json(path).samples)) {
      assert.ok(ids.includes(sid), `${id}: rendered sample ${sid} is not listed`)
      for (const take of [a.on, a.off]) assert.ok(existsSync(join(ROOT, 'public', take)), `${id}: ${take} missing`)
    }
  }
})

test('production lists no page for a dev-only effect', () => {
  for (const id of publishedMarketingIds(false)) assert.notEqual(HELP_META[id].release, 'dev')
})

test('the route reads the slug from the path', () => {
  assert.equal(marketingSlugFromPath('/effects/'), null)
  assert.equal(marketingSlugFromPath('/effects'), null)
  assert.equal(marketingSlugFromPath('/effects/voxpressor/'), 'voxpressor')
  assert.equal(marketingSlugFromPath('/effects/voxpressor'), 'voxpressor')
  assert.equal(marketingSlugFromPath('/effects/%/'), '%')
  assert.equal(marketingSlugFromPath('/help/voxpressor/'), null)
})

test('every sample’s try-out link opens that sample in the editor, and nothing else does', async () => {
  const { tryOutUrl, tryOutFromSearch, sampleDryUrl } = await import('../../src/content/marketing/index.js')
  for (const [id, p] of Object.entries(MARKETING)) {
    // A dev-only effect's link works only in a dev build (production has no page for it).
    const dev = HELP_META[id].release === 'dev'
    if (dev) assert.equal(tryOutFromSearch(`?try=${marketingSlug(id)}`), null, `${id}: dev-only, no try-out in production`)
    for (const s of p.samples) {
      const url = tryOutUrl(id, s.id)
      const got = tryOutFromSearch(url.slice(url.indexOf('?')), dev)
      assert.equal(got.windowId, id)
      assert.equal(got.sample.id, s.id)
      assert.deepEqual(got.sample.settings, s.settings ?? {})
      assert.equal(got.url, sampleDryUrl(id, s.id))
      // The dry take is what the editor loads: the render script's `off` file.
      const audioPath = join(ROOT, 'src/content/marketing/audio', `${id}.json`)
      if (existsSync(audioPath)) {
        const rendered = json(`src/content/marketing/audio/${id}.json`).samples[s.id]
        if (rendered) assert.equal(rendered.off, got.url)
      }
    }
    // No clip named: the page's first sample.
    assert.equal(tryOutFromSearch(`?try=${marketingSlug(id)}`, dev).sample.id, p.samples[0].id)
  }
  assert.equal(tryOutFromSearch(''), null)
  assert.equal(tryOutFromSearch('?try=no-such-effect'), null)
  assert.equal(tryOutFromSearch('?try=voxpressor&clip=nope'), null)
  // A clip is a name in the page's own list, never a path the editor would fetch.
  assert.equal(tryOutFromSearch('?try=voxpressor&clip=..%2F..%2Fsecret'), null)
  assert.equal(tryOutFromSearch('?try=opto-smooth'), null, 'the window id is not a slug')
})

test('a control box maps onto the faceplate crop: clamped at the edge, dropped when it is off it', () => {
  const face = { x: 0, y: 56, w: 868, h: 372 }
  assert.deepEqual(spotOnFace({ x: 260, y: 54, w: 349, h: 223 }, face), { x: 260, y: 0, w: 349, h: 221 })
  assert.deepEqual(spotOnFace({ x: 60, y: 136, w: 10, h: 10 }, face), { x: 60, y: 80, w: 10, h: 10 })
  assert.equal(spotOnFace({ x: 382, y: 15, w: 30, h: 30 }, face), null, 'a header control is not on the face')
  assert.equal(spotOnFace({ x: 10, y: 40, w: 20, h: 20 }, face), null, 'mostly off the face')
})

test('a sample’s settings have a way into its window', () => {
  // useTryOut writes through the chain settings registry (chainable plugins),
  // and hands anything else to a window that takes it on mount
  // (windowHandoff.js). Read as source: the registry imports .vue components.
  const registry = readFileSync(join(ROOT, 'src/ui/registry.js'), 'utf8')
  const chainable = new Set()
  for (const m of registry.matchAll(/\n {4}id: '([^']+)',[\s\S]*?\n {2}\},/g)) {
    if (/\bchain: true\b/.test(m[0])) chainable.add(m[1])
  }
  // Each handed-off window, and the file that takes its settings (the
  // window's composable, since the panel only draws).
  const HANDOFF = new Map([['loudness', 'src/composables/useLoudnessNormalize.js']])
  for (const [id, page] of Object.entries(MARKETING)) {
    for (const s of page.samples ?? []) {
      if (!Object.keys(s.settings ?? {}).length) continue
      assert.ok(chainable.has(id) || HANDOFF.has(id), `${id}/${s.id}: settings would be dropped`)
      if (HANDOFF.has(id)) {
        const src = readFileSync(join(ROOT, HANDOFF.get(id)), 'utf8')
        assert.match(src, new RegExp(`pendingWindowSettings\\('${id}'\\)`))
      }
    }
  }
})

test('a try-out never auto-plays the dry take of an effect that cannot be heard yet', async () => {
  // An effect with no live node (not chainable) has nothing to audition until
  // Apply, so its try-out must name a first step instead of starting playback.
  const { TRY_OUT_FIRST_STEP, publishedMarketingIds: ids } = await import('../../src/content/marketing/index.js')
  const registry = readFileSync(join(ROOT, 'src/ui/registry.js'), 'utf8')
  const chainable = new Set()
  for (const m of registry.matchAll(/\n {4}id: '([^']+)',[\s\S]*?\n {2}\},/g)) {
    if (/\bchain: true\b/.test(m[0])) chainable.add(m[1])
  }
  for (const id of Object.keys(TRY_OUT_FIRST_STEP)) assert.ok(MARKETING[id], `${id}: not a marketing page`)
  for (const id of ids(true)) {
    // Pages link only to rendered samples (MarketingApp.vue), so only those count.
    const audioPath = join(ROOT, 'src/content/marketing/audio', `${id}.json`)
    const rendered = existsSync(audioPath) ? Object.keys(json(`src/content/marketing/audio/${id}.json`).samples ?? {}) : []
    if (!rendered.length || chainable.has(id)) continue
    assert.ok(TRY_OUT_FIRST_STEP[id], `${id}: no live preview, so its try-out needs a first step`)
  }
})

test('every rendered clip carries a saved waveform outline that decodes', async () => {
  const { decodeSavedPeaks, encodeSavedPeaks, SAVED_PEAK_COLS } = await import('../../src/marketing/savedPeaks.js')
  for (const id of Object.keys(MARKETING)) {
    const path = `src/content/marketing/audio/${id}.json`
    if (!existsSync(join(ROOT, path))) continue
    for (const [sid, a] of Object.entries(json(path).samples)) {
      assert.ok(a.peaks, `${id}/${sid}: no saved outline — run npm run marketing:peaks`)
      const p = decodeSavedPeaks(a.peaks, 120)
      assert.ok(p && p.off.length === 240 && p.on.length === 240, `${id}/${sid}: outline does not decode`)
      assert.ok(Math.max(...p.off, ...p.on) > 0, `${id}/${sid}: outline is empty`)
    }
  }
  // Round trip: a louder half draws louder, one scale for both takes.
  const n = 44100, quiet = new Float32Array(n).map((_, i) => 0.1 * Math.sin(i / 7)), loud = quiet.map(v => v * 5)
  const saved = encodeSavedPeaks([quiet], [loud])
  assert.equal(saved.cols, SAVED_PEAK_COLS)
  const p = decodeSavedPeaks(saved, SAVED_PEAK_COLS)
  assert.ok(Math.abs(p.on[1] - 0.5) < 0.01 && Math.abs(p.off[1] - 0.1) < 0.01)
  assert.equal(p.on[0], -p.on[1])
  assert.equal(decodeSavedPeaks({ scale: 1, off: '%%', on: '' }, 10), null)
})
