<script setup>
/**
 * The task landing pages — `/tools/` (the index) and `/tools/<slug>/`.
 *
 * One page per search phrase (`src/content/tools/`), laid out for the visitor
 * who typed it: the phrase as the heading, the visitor's OWN FILE in the hero
 * (drop it and the editor opens on it with the effect ready — `fileHandoff.js`,
 * `openUrl`), the effect page's before / after (`ABPlayer`, the same rendered
 * takes) with a "try it on a sample" link, three steps, who it is for, the
 * questions people ask (also emitted as FAQPage JSON-LD at build) and related
 * tasks. Imports nothing from the editor.
 */
import { onMounted, ref } from 'vue'
import { TOOLS, publishedToolSlugs, toolFeature, toolPageTitle, toolUrl } from '../content/tools/index.js'
import { MARKETING, marketingTitle, marketingUrl, openUrl, tryOutUrl } from '../content/marketing/index.js'
import { helpUrl } from '../content/help/index.js'
import { isOffline, requiredPlan } from '../auth/plans.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { putHandoffFile } from '../platform/fileHandoff.js'
import { toolSlugFromPath } from './route.js'
import ABPlayer from '../marketing/ABPlayer.vue'

const AUDIO = Object.fromEntries(
  Object.entries(import.meta.glob('../content/marketing/audio/*.json', { eager: true, import: 'default' }))
    .map(([path, m]) => [path.replace(/^.*\/(.+)\.json$/, '$1'), m]),
)

const published = publishedToolSlugs(DEV_TUNING_PANELS)
const slug = toolSlugFromPath(window.location.pathname)
const page = slug && published.includes(slug) ? TOOLS[slug] : null
const notFound = !!slug && !page
const effectName = page ? marketingTitle(page.effect) : ''

const feature = page ? toolFeature(slug) : null
const plan = feature ? requiredPlan(feature) : 'free'
const planNote = plan === 'free'
  ? 'Free · no sign-up · nothing to install'
  : isOffline(feature) ? 'Included with Pro' : 'Preview free · Apply with Pro'

/** The before / after: the effect page's own rendered sample, if it has one. */
const sample = (() => {
  if (!page?.sample) return null
  const audio = AUDIO[page.effect]?.samples?.[page.sample]
  if (!audio) return null
  const meta = MARKETING[page.effect].samples?.find(s => s.id === page.sample) ?? {}
  return { id: page.sample, title: meta.title ?? 'Before and after', text: meta.text ?? '', setting: meta.setting ?? '', audio }
})()
const tryHref = sample ? () => tryOutUrl(page.effect, sample.id) : null

const related = (page?.related ?? []).filter(s => published.includes(s)).map(s => ({ slug: s, ...TOOLS[s] }))
const index = published.map(s => ({ slug: s, ...TOOLS[s] }))

// ── The upload ──────────────────────────────────────────────────────────────
const dragging = ref(false)
const sending = ref(false)
const input = ref(null)

/** Park the file and go to the editor; without storage, go without it (the editor asks). */
async function handOff(file) {
  if (!file || sending.value) return
  sending.value = true
  let key = null
  try { key = await putHandoffFile(file) } catch (err) { console.warn('Could not hand the file over:', err) }
  window.location.href = openUrl(page.effect, key)
}
function onChosen(e) {
  const file = e.target.files?.[0]
  e.target.value = ''
  handOff(file)
}
function onDrop(e) {
  dragging.value = false
  handOff(e.dataTransfer?.files?.[0])
}

onMounted(() => {
  if (page) document.title = toolPageTitle(slug)
  else if (notFound) document.title = 'Tool not found — crisp.fm'
})
</script>

<template>
  <div class="tl">
    <header class="tl-top">
      <a href="/tools/" class="tl-brand" aria-label="All tools">
        <img src="/crisp-fm-logo.png" alt="crisp.fm" class="tl-logo" draggable="false" />
        <span class="tl-rule" aria-hidden="true"></span>
        <span class="tl-brand-word">Tools</span>
      </a>
      <nav class="tl-topnav">
        <a href="/effects/" class="tl-toplink">Effects</a>
        <a href="/" class="tl-cta tl-cta--small">Open the editor</a>
      </nav>
    </header>

    <!-- ── One task ─────────────────────────────────────────────────────── -->
    <main v-if="page" class="tl-main">
      <section class="tl-hero">
        <h1 class="tl-h1">{{ page.h1 }}</h1>
        <p class="tl-sub">{{ page.subhead }}</p>

        <label
          class="tl-drop" :class="{ 'tl-drop--over': dragging, 'tl-drop--busy': sending }"
          data-testid="tool-drop"
          @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop"
        >
          <input ref="input" type="file" accept="audio/*" class="tl-file" :disabled="sending" @change="onChosen" />
          <svg viewBox="0 0 24 24" class="tl-drop-icon" aria-hidden="true">
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12" fill="none" stroke="currentColor" stroke-width="1.8" />
          </svg>
          <span class="tl-drop-title">{{ sending ? 'Opening the editor…' : 'Drop your audio here' }}</span>
          <span class="tl-drop-text">or <span class="tl-drop-link">choose a file</span> — WAV, MP3, FLAC, M4A, AIFF</span>
        </label>

        <p class="tl-plan" :class="{ 'tl-plan--pro': plan !== 'free' }">{{ planNote }}</p>
        <p v-if="tryHref" class="tl-alt">No file to hand? <a :href="tryHref()">Try it on a sample</a></p>
      </section>

      <section v-if="sample" id="hear" class="tl-section">
        <h2 class="tl-h2">Hear the difference</h2>
        <p class="tl-lede">A real render with {{ effectName }}, the effect this page opens. Switch it on and off while it plays.</p>
        <ABPlayer :samples="[sample]" :name="effectName" :try-href="tryHref" />
      </section>

      <section class="tl-section">
        <h2 class="tl-h2">How it works</h2>
        <ol class="tl-steps">
          <li v-for="(s, i) in page.steps" :key="s.title" class="tl-step">
            <span class="tl-step-n">{{ i + 1 }}</span>
            <span class="tl-step-title">{{ s.title }}</span>
            <span class="tl-step-text">{{ s.text }}</span>
          </li>
        </ol>
      </section>

      <section class="tl-section">
        <h2 class="tl-h2">Made for</h2>
        <div class="tl-uses">
          <div v-for="u in page.uses" :key="u.title" class="tl-use">
            <span class="tl-use-title">{{ u.title }}</span>
            <span class="tl-use-text">{{ u.text }}</span>
          </div>
        </div>
      </section>

      <section class="tl-section tl-split">
        <div>
          <h2 class="tl-h2">Questions</h2>
          <div class="tl-faq">
            <details v-for="f in page.faq" :key="f.q" class="tl-q">
              <summary>{{ f.q }}</summary>
              <p>{{ f.a }}</p>
            </details>
          </div>
        </div>
        <aside class="tl-band">
          <p class="tl-band-eyebrow">The effect behind this page</p>
          <h2 class="tl-band-title">{{ effectName }}</h2>
          <p class="tl-band-text">Every control, the full before / after and how it works.</p>
          <a :href="marketingUrl(page.effect)" class="tl-cta">See {{ effectName }}</a>
          <a :href="helpUrl(page.effect)" class="tl-band-link">Read the manual</a>
        </aside>
      </section>

      <section v-if="related.length" class="tl-section">
        <h2 class="tl-h2">Related tools</h2>
        <div class="tl-tiles">
          <a v-for="r in related" :key="r.slug" :href="toolUrl(r.slug)" class="tl-tile">
            <span class="tl-tile-title">{{ r.h1 }}</span>
            <span class="tl-tile-text">{{ r.subhead }}</span>
          </a>
        </div>
      </section>
    </main>

    <main v-else-if="notFound" class="tl-main tl-empty">
      <h1 class="tl-h1">There is no page for that tool.</h1>
      <p class="tl-sub"><a href="/tools/">See every tool</a>.</p>
    </main>

    <!-- ── Index ────────────────────────────────────────────────────────── -->
    <main v-else class="tl-main">
      <section class="tl-hero tl-hero--index">
        <h1 class="tl-h1">Audio tools</h1>
        <p class="tl-sub">Fix your recording in your browser — pick the job, drop in the file.</p>
      </section>
      <div class="tl-tiles">
        <a v-for="r in index" :key="r.slug" :href="toolUrl(r.slug)" class="tl-tile">
          <span class="tl-tile-title">{{ r.h1 }}</span>
          <span class="tl-tile-text">{{ r.subhead }}</span>
        </a>
      </div>
    </main>

    <footer class="tl-footer">
      <p class="tl-legal"><a href="/effects/">All effects</a> · <a href="/terms/">Terms of Service</a> · <a href="/privacy/">Privacy Policy</a></p>
    </footer>
  </div>
</template>

<style>
html, body { margin: 0; background: #0b0e12; }
</style>

<style scoped>
/* The effect pages' palette and type (src/marketing/MarketingApp.vue). */
.tl {
  --tl-bg: #0b0e12;
  --tl-surface: #141920;
  --tl-hairline: rgba(255, 255, 255, 0.08);
  --tl-text: #eaf6f8;
  --tl-soft: rgba(234, 246, 248, 0.7);
  --tl-muted: rgba(234, 246, 248, 0.45);
  --tl-accent: #35d3e6;
  min-height: 100vh;
  background: radial-gradient(1200px 600px at 50% -10%, rgba(53, 211, 230, 0.10), transparent 60%), var(--tl-bg);
  color: var(--tl-text);
  font-family: Inter, system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; }

.tl-top { display: flex; align-items: center; justify-content: space-between; padding: 16px 32px; border-bottom: 1px solid var(--tl-hairline); }
.tl-brand { display: inline-flex; align-items: center; gap: 12px; text-decoration: none; }
.tl-logo { height: 22px; }
.tl-rule { width: 1px; height: 18px; background: rgba(255, 255, 255, 0.18); }
.tl-brand-word { font-weight: 600; font-size: 14px; color: var(--tl-soft); }
.tl-topnav { display: flex; align-items: center; gap: 18px; }
.tl-toplink { font-size: 14px; color: var(--tl-soft); text-decoration: none; }
.tl-toplink:hover { color: var(--tl-text); }

.tl-cta {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 12px 22px; border-radius: 12px; background: var(--tl-accent); color: #06181b;
  font-weight: 700; font-size: 15px; text-decoration: none;
}
.tl-cta:hover { filter: brightness(1.1); }
.tl-cta--small { padding: 8px 14px; font-size: 13px; border-radius: 10px; }

.tl-main { max-width: 1000px; margin: 0 auto; padding: 0 32px 64px; }

.tl-hero { padding: 64px 0 24px; text-align: center; display: flex; flex-direction: column; align-items: center; }
.tl-hero--index { padding-bottom: 32px; }
.tl-h1 { margin: 0; font-size: 50px; line-height: 1.06; font-weight: 800; letter-spacing: -0.02em; }
.tl-sub { margin: 16px 0 0; max-width: 680px; font-size: 18px; line-height: 1.55; color: var(--tl-soft); text-wrap: pretty; }

.tl-drop {
  position: relative; margin-top: 32px; width: 100%; max-width: 620px; box-sizing: border-box;
  padding: 36px 24px; border-radius: 18px; border: 2px dashed rgba(53, 211, 230, 0.45);
  background: linear-gradient(160deg, rgba(53, 211, 230, 0.10), rgba(53, 211, 230, 0.02));
  display: flex; flex-direction: column; align-items: center; gap: 8px; cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.tl-drop:hover, .tl-drop--over { border-color: var(--tl-accent); background: rgba(53, 211, 230, 0.14); }
.tl-drop:focus-within { outline: 2px solid var(--tl-accent); outline-offset: 3px; }
.tl-drop--busy { cursor: progress; opacity: 0.8; }
.tl-file { position: absolute; inset: 0; opacity: 0; cursor: inherit; }
.tl-drop-icon { width: 30px; height: 30px; color: #7fe9f6; }
.tl-drop-title { font-size: 19px; font-weight: 700; }
.tl-drop-text { font-size: 14px; color: var(--tl-soft); }
.tl-drop-link { color: var(--tl-accent); font-weight: 600; text-decoration: underline; }
.tl-plan { margin: 14px 0 0; font-size: 13px; color: var(--tl-muted); }
.tl-plan--pro { color: #f2c66d; }
.tl-alt { margin: 6px 0 0; font-size: 14px; color: var(--tl-soft); }
.tl-alt a { color: var(--tl-accent); }

.tl-section { padding: 48px 0 8px; scroll-margin-top: 24px; }
.tl-h2 { margin: 0; font-size: 28px; font-weight: 800; letter-spacing: -0.01em; }
.tl-lede { margin: 8px 0 24px; font-size: 15px; color: var(--tl-soft); }

.tl-steps { list-style: none; margin: 24px 0 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.tl-step { display: flex; flex-direction: column; gap: 6px; padding: 20px; border-radius: 16px; background: var(--tl-surface); border: 1px solid var(--tl-hairline); }
.tl-step-n { font: 700 13px 'JetBrains Mono', ui-monospace, monospace; color: var(--tl-accent); }
.tl-step-title { font-size: 16px; font-weight: 700; }
.tl-step-text { font-size: 14px; line-height: 1.55; color: var(--tl-soft); }

.tl-uses { margin-top: 20px; display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); border-top: 1px solid var(--tl-hairline); column-gap: 32px; }
.tl-use { display: flex; flex-direction: column; gap: 4px; padding: 16px 0; border-bottom: 1px solid var(--tl-hairline); }
.tl-use-title { font-size: 15px; font-weight: 600; }
.tl-use-text { font-size: 14px; line-height: 1.5; color: var(--tl-soft); }

.tl-split { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 40px; align-items: start; }
.tl-faq { margin-top: 20px; border-top: 1px solid var(--tl-hairline); }
.tl-q { border-bottom: 1px solid var(--tl-hairline); }
.tl-q summary { cursor: pointer; padding: 16px 0; font-size: 15.5px; font-weight: 600; list-style: none; }
.tl-q summary::-webkit-details-marker { display: none; }
.tl-q summary::after { content: '+'; float: right; color: var(--tl-accent); font-weight: 700; }
.tl-q[open] summary::after { content: '−'; }
.tl-q p { margin: 0 0 16px; font-size: 14.5px; line-height: 1.6; color: var(--tl-soft); }

.tl-band {
  margin-top: 20px; padding: 26px; border-radius: 18px;
  background: linear-gradient(160deg, rgba(53, 211, 230, 0.14), rgba(53, 211, 230, 0.03));
  border: 1px solid rgba(53, 211, 230, 0.3);
  display: flex; flex-direction: column; align-items: flex-start; gap: 10px;
}
.tl-band-eyebrow { margin: 0; font: 600 11px 'JetBrains Mono', ui-monospace, monospace; letter-spacing: 0.12em; text-transform: uppercase; color: var(--tl-accent); }
.tl-band-title { margin: 0; font-size: 22px; font-weight: 800; }
.tl-band-text { margin: 0; font-size: 14.5px; line-height: 1.55; color: var(--tl-soft); }
.tl-band-link { font-size: 14px; color: var(--tl-soft); }

.tl-tiles { margin-top: 20px; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
.tl-tile { display: flex; flex-direction: column; gap: 6px; padding: 18px; border-radius: 16px; background: var(--tl-surface); border: 1px solid var(--tl-hairline); text-decoration: none; }
.tl-tile:hover { border-color: rgba(53, 211, 230, 0.45); }
.tl-tile-title { font-size: 17px; font-weight: 700; }
.tl-tile-text { font-size: 14px; line-height: 1.5; color: var(--tl-soft); }

.tl-empty { padding-top: 80px; }
.tl-footer { max-width: 1000px; margin: 0 auto; padding: 24px 32px 40px; border-top: 1px solid var(--tl-hairline); font-size: 12px; color: var(--tl-muted); }
.tl-legal a { color: var(--tl-soft); }

@media (max-width: 900px) {
  .tl-split { grid-template-columns: 1fr; }
  .tl-steps { grid-template-columns: 1fr; }
}
@media (max-width: 640px) {
  .tl-top { padding: 12px 16px; }
  .tl-main { padding: 0 16px 48px; }
  .tl-footer { padding: 20px 16px 32px; }
  .tl-toplink { display: none; }
  .tl-h1 { font-size: 36px; }
  .tl-sub { font-size: 16px; }
  .tl-hero { padding-top: 40px; }
}
</style>
