<script setup>
/**
 * The task landing pages — `/tools/` (the index) and `/tools/<slug>/`.
 *
 * Laid out after the owner's design (November 2026, the "Crisp.fm tool landing
 * page template" canvas: desktop + 390 mobile, before / after variant C,
 * "stacked tracks"): the phrase as the heading and the visitor's OWN FILE in
 * the hero (drop it and the editor opens on it with the effect ready —
 * `fileHandoff.js`, `openUrl`), "Hear the difference" (`LanesPlayer`, the
 * effect page's rendered takes), three steps, the questions people ask (also
 * FAQPage JSON-LD at build; the first open), and six related tools as rows
 * with an icon tile. The design dropped the "Made for" list and the "effect
 * behind this page" card. Imports nothing from the editor.
 */
import { onMounted, ref } from 'vue'
import { TOOLS, publishedToolSlugs, relatedTools, toolFeature, toolPageTitle, toolUrl } from '../content/tools/index.js'
import { MARKETING, marketingTitle, openUrl, tryOutUrl } from '../content/marketing/index.js'
import { isOffline, requiredPlan } from '../auth/plans.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { putHandoffFile } from '../platform/fileHandoff.js'
import { getIcon } from '../ui/icons.js'
import { toolSlugFromPath } from './route.js'
import LanesPlayer from './LanesPlayer.vue'

const SHOTS = Object.fromEntries(
  Object.entries(import.meta.glob('../content/help/shots/*.json', { eager: true, import: 'default' }))
    .map(([path, m]) => [path.replace(/^.*\/(.+)\.json$/, '$1'), m]),
)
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
  return { id: page.sample, title: meta.title ?? 'Before and after', text: meta.text ?? '', audio }
})()
const tryHref = sample ? tryOutUrl(page.effect, sample.id) : null

/**
 * Pictures (owner, November 2026: the first template had almost none). The hero
 * shows the effect's faceplate (`help:shots`' face.jpg); each step its own
 * picture — the editor with a recording open, the control step 2 names, the
 * Save dialog (`public/tools/how/`, `npm run tools:shots`).
 */
const shots = page ? SHOTS[page.effect] ?? null : null
const heroShot = shots?.face ?? null
const stepControl = shots?.controls?.[page?.stepShot] ?? null
const stepPics = page ? [
  { src: '/tools/how/open.jpg', alt: 'A recording open in the crisp.fm editor', fit: 'cover' },
  stepControl ? { src: stepControl.src, alt: `The ${effectName} control to adjust`, fit: 'contain' } : null,
  { src: '/tools/how/save.jpg', alt: 'The Save dialog: name, format and sample rate', fit: 'top' },
] : []

const toRow = s => ({ slug: s, ...TOOLS[s], glyph: getIcon(TOOLS[s].icon) })
const related = page ? relatedTools(slug, published).map(toRow) : []
const index = published.map(toRow)
const chevron = getIcon('chevronRight')
const plus = '<path d="M12 5v14M5 12h14"/>'

// ── The upload ──────────────────────────────────────────────────────────────
const dragging = ref(false)
const fileName = ref('')

/** Park the file and go to the editor; without storage, go without it (the editor asks). */
async function handOff(file) {
  if (!file || fileName.value) return
  fileName.value = file.name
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
  <div class="lp">
    <header class="lp-top">
      <div class="lp-top-in">
        <a href="/tools/" class="lp-brand" aria-label="All tools">
          <img src="/crisp-fm-logo.png" alt="crisp.fm" class="lp-logo" draggable="false" />
        </a>
        <span class="lp-rule" aria-hidden="true"></span>
        <a href="/tools/" class="lp-toplink">Tools</a>
        <nav aria-label="Main" class="lp-nav">
          <a href="/effects/" class="lp-toplink hide-sm">Effects</a>
          <a href="/" class="lp-btn lp-btn--sm">Open the editor</a>
        </nav>
      </div>
    </header>

    <!-- ── One task ─────────────────────────────────────────────────────── -->
    <main v-if="page">
      <section class="lp-hero" :class="{ 'lp-hero--media': heroShot }">
        <div class="lp-hero-copy">
        <h1 class="lp-h1">{{ page.h1 }}</h1>
        <p class="lp-sub">{{ page.subhead }}</p>

        <label
          class="drop" :class="{ 'drop--over': dragging, 'drop--busy': !!fileName }"
          data-testid="tool-drop"
          @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop"
        >
          <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#35d3e6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M7 9l5-5 5 5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></svg>
          <span class="drop-title">Drop your audio here</span>
          <span class="drop-text">or <span class="drop-link">choose a file</span> — WAV, MP3, FLAC, M4A, AIFF</span>
          <span v-if="fileName" class="drop-file">{{ fileName }} · opening the editor…</span>
          <input type="file" accept="audio/*" aria-label="Choose an audio file" class="drop-input" :disabled="!!fileName" @change="onChosen" />
        </label>
        <p class="lp-plan" :class="{ 'lp-plan--pro': plan !== 'free' }">{{ planNote }}</p>
        <p v-if="sample" class="lp-alt">No file to hand? <a href="#hear">Try it on a sample</a></p>
        </div>
        <div v-if="heroShot" class="lp-hero-shot">
          <img :src="heroShot.src" :width="heroShot.w" :height="heroShot.h" :alt="`The ${effectName} panel`" draggable="false" />
        </div>
      </section>

      <section v-if="sample" id="hear" aria-labelledby="hear-title" class="lp-section">
        <h2 id="hear-title" class="lp-h2 lp-h2--tight">Hear the difference</h2>
        <p class="lp-lede">A real render with the effect this page uses. Click a track to switch while it plays.</p>
        <LanesPlayer :sample="sample" :effect-name="effectName" :try-href="tryHref" />
      </section>

      <section aria-labelledby="how" class="lp-section">
        <h2 id="how" class="lp-h2">{{ page.howTo }}</h2>
        <ol class="steps">
          <li v-for="(s, i) in page.steps" :key="s.title" class="step">
            <span v-if="stepPics[i]" class="step-pic" :class="`step-pic--${stepPics[i].fit}`">
              <img :src="stepPics[i].src" :alt="stepPics[i].alt" loading="lazy" draggable="false" />
            </span>
            <span class="step-n">Step {{ i + 1 }}</span>
            <h3>{{ s.title }}</h3>
            <p>{{ s.text }}</p>
          </li>
        </ol>
      </section>

      <section aria-labelledby="faq" class="lp-section">
        <h2 id="faq" class="lp-h2 lp-h2--faq">Questions</h2>
        <div class="faq">
          <details v-for="(f, i) in page.faq" :key="f.q" :open="i === 0">
            <summary>
              <span class="faq-q">{{ f.q }}</span>
              <span class="chev" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" v-html="plus"></svg></span>
            </summary>
            <p>{{ f.a }}</p>
          </details>
        </div>
      </section>

      <section v-if="related.length" aria-labelledby="related" class="lp-section lp-section--last">
        <h2 id="related" class="lp-h2">Related tools</h2>
        <ul class="tools">
          <li v-for="r in related" :key="r.slug">
            <a class="tool" :href="toolUrl(r.slug)">
              <span class="tile"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="r.glyph"></svg></span>
              <span class="tool-body"><span class="tool-name">{{ r.name }}</span><span class="tool-desc">{{ r.blurb }}</span></span>
              <span class="tool-chev"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="chevron"></svg></span>
            </a>
          </li>
        </ul>
      </section>
    </main>

    <main v-else-if="notFound" class="lp-hero lp-empty">
      <h1 class="lp-h1">There is no page for that tool.</h1>
      <p class="lp-sub"><a href="/tools/">See every tool</a>.</p>
    </main>

    <!-- ── Index ────────────────────────────────────────────────────────── -->
    <main v-else>
      <section class="lp-hero">
        <h1 class="lp-h1">Audio tools</h1>
        <p class="lp-sub">Fix your recording in your browser — pick the job, drop in the file.</p>
      </section>
      <section class="lp-section lp-section--last">
        <ul class="tools">
          <li v-for="r in index" :key="r.slug">
            <a class="tool" :href="toolUrl(r.slug)">
              <span class="tile"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="r.glyph"></svg></span>
              <span class="tool-body"><span class="tool-name">{{ r.name }}</span><span class="tool-desc">{{ r.blurb }}</span></span>
              <span class="tool-chev"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="chevron"></svg></span>
            </a>
          </li>
        </ul>
      </section>
    </main>

    <footer class="lp-foot">
      <div class="lp-foot-in">
        <img src="/crisp-fm-logo.png" alt="crisp.fm" class="lp-logo lp-logo--foot" draggable="false" />
        <a href="/effects/">All effects</a>
        <a href="/terms/">Terms of Service</a>
        <a href="/privacy/">Privacy Policy</a>
      </div>
    </footer>
  </div>
</template>

<style>
html, body { margin: 0; background: #0b0e12; }
</style>

<style scoped>
/* The design's values (landing.css + the artboard's inline styles). */
.lp {
  container: lp / inline-size;
  min-height: 100vh;
  background: linear-gradient(180deg, #0f1318, #0b0e12 40%);
  color: #eaf6f8;
  font-family: Inter, system-ui, sans-serif;
  font-size: 15px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
.lp a { color: #35d3e6; text-decoration: none; transition: color 150ms ease; }
.lp a:hover { color: #7fe9f6; }
.lp :focus-visible { outline: 2px solid #7fe9f6; outline-offset: 2px; }

.lp-top { border-bottom: 1px solid rgba(255, 255, 255, .06); }
.lp-top-in { max-width: 1240px; margin: 0 auto; padding: 14px 24px; box-sizing: border-box; display: flex; align-items: center; gap: 14px; }
.lp-brand { display: inline-flex; }
.lp-logo { height: 22px; display: block; }
.lp-logo--foot { height: 18px; }
.lp-rule { width: 1px; height: 18px; background: rgba(255, 255, 255, .18); }
.lp .lp-toplink { font-size: 14px; font-weight: 500; color: rgba(255, 255, 255, .75); }
.lp .lp-toplink:hover { color: #eaf6f8; }
.lp-nav { margin-left: auto; display: flex; align-items: center; gap: 20px; }
.lp .lp-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 34px; padding: 7px 14px; border-radius: 10px; box-sizing: border-box;
  background: #35d3e6; color: #06181b; font-weight: 700; font-size: 13px;
}
.lp .lp-btn:hover { color: #06181b; filter: brightness(1.1); }

.lp-hero {
  max-width: 880px; margin: 0 auto; padding: 64px 20px 32px; box-sizing: border-box;
  display: flex; flex-direction: column; align-items: center; text-align: center; gap: 14px;
}
.lp-hero-copy { display: contents; }
/* With a faceplate: copy left, the panel right; stacked and centred when narrow. */
.lp-hero-shot { width: 100%; max-width: 560px; margin-top: 18px; }
.lp-hero-shot img {
  display: block; width: 100%; height: auto; border-radius: 14px;
  box-shadow: 0 30px 80px rgba(0, 0, 0, .6), 0 0 0 1px rgba(255, 255, 255, .08), 0 0 80px rgba(53, 211, 230, .08);
}
@container lp (min-width: 980px) {
  .lp-hero--media {
    max-width: 1240px; padding: 56px 24px 32px;
    display: grid; grid-template-columns: minmax(0, 11fr) minmax(0, 10fr); gap: 48px; align-items: center; text-align: left;
  }
  .lp-hero--media .lp-hero-copy { display: flex; flex-direction: column; align-items: flex-start; gap: 14px; }
  .lp-hero--media .drop { margin-top: 12px; }
  .lp-hero--media .lp-hero-shot { margin-top: 0; max-width: none; perspective: 1600px; }
  .lp-hero--media .lp-hero-shot img { transform: rotateY(-6deg) rotateX(2deg); }
}
.lp-h1 { margin: 0; max-width: 760px; font-size: clamp(32px, 5.4cqi, 52px); line-height: 1.1; font-weight: 800; letter-spacing: -.02em; }
.lp-sub { margin: 0; max-width: 640px; font-size: 18px; color: rgba(255, 255, 255, .65); text-wrap: pretty; }

.drop {
  position: relative; width: 100%; max-width: 620px; margin-top: 22px; box-sizing: border-box;
  padding: 36px 24px; border-radius: 16px; border: 1.5px dashed rgba(53, 211, 230, .45);
  background: linear-gradient(180deg, rgba(53, 211, 230, .08), rgba(53, 211, 230, .03));
  display: flex; flex-direction: column; align-items: center; gap: 6px; cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
}
.drop:hover { border-color: rgba(53, 211, 230, .75); }
.drop--over { border-color: rgba(53, 211, 230, .95); background: rgba(53, 211, 230, .12); }
.drop--busy { cursor: progress; }
.drop:focus-within { outline: 2px solid #7fe9f6; outline-offset: 2px; }
.drop-title { margin-top: 8px; font-size: 19px; font-weight: 700; }
.drop-text { font-size: 14px; color: rgba(255, 255, 255, .65); }
.drop-link { color: #35d3e6; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
.drop-file { margin-top: 6px; font: 11.5px 'JetBrains Mono', ui-monospace, monospace; color: #5fd39a; }
/* The input covers the zone, invisible, so a click anywhere picks a file. */
.drop-input { position: absolute; inset: 0; opacity: 0; cursor: inherit; }
.lp-plan { margin: 6px 0 0; font-size: 13px; color: rgba(255, 255, 255, .5); }
.lp-plan--pro { color: #f2c66d; }
.lp-alt { margin: 0; font-size: 14px; color: rgba(255, 255, 255, .85); }
.lp .lp-alt a { text-decoration: underline; text-underline-offset: 3px; }

.lp-section { max-width: 1040px; margin: 0 auto; padding: 40px 20px; box-sizing: border-box; scroll-margin-top: 16px; }
#hear { padding-top: 48px; }
.lp-section--last { padding-bottom: 72px; }
.lp-h2 { margin: 0 0 24px; font-size: 30px; line-height: 1.2; font-weight: 800; letter-spacing: -.01em; }
.lp-h2--tight { margin-bottom: 6px; }
.lp-h2--faq { margin-bottom: 20px; }
.lp-lede { margin: 0 0 24px; color: rgba(255, 255, 255, .65); }

.steps { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 16px; }
.step {
  flex: 1 1 260px; box-sizing: border-box; padding: 22px 20px; border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, .07); background: rgba(255, 255, 255, .03);
  display: flex; flex-direction: column; gap: 6px;
}
.step { padding-top: 14px; }
.step-pic {
  display: block; aspect-ratio: 16 / 10; margin-bottom: 10px; border-radius: 9px; overflow: hidden;
  background: #080a0d; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .06);
}
.step-pic img { display: block; width: 100%; height: 100%; }
.step-pic--cover img { object-fit: cover; object-position: 50% 30%; }
.step-pic--top { padding: 12px 12px 0; box-sizing: border-box; }
.step-pic--top img { object-fit: cover; object-position: 50% 0; border-radius: 6px 6px 0 0; }
.step-pic--contain { padding: 12px; box-sizing: border-box; }
.step-pic--contain img { object-fit: contain; }
.step-n { text-transform: uppercase; letter-spacing: .08em; font: 700 12px 'JetBrains Mono', ui-monospace, monospace; color: #35d3e6; }
.step h3 { margin: 0; font-size: 17px; font-weight: 700; }
.step p { margin: 0; font-size: 14px; color: rgba(255, 255, 255, .65); }

.faq { max-width: 720px; border-top: 1px solid rgba(255, 255, 255, .08); }
.faq details { border-bottom: 1px solid rgba(255, 255, 255, .08); }
.faq summary {
  display: flex; align-items: center; gap: 12px; min-height: 52px; box-sizing: border-box;
  padding: 12px 0; font-size: 15px; font-weight: 600; list-style: none; cursor: pointer;
}
.faq summary::-webkit-details-marker { display: none; }
.faq summary:hover { color: #7fe9f6; }
.faq-q { flex: 1; }
.chev { display: flex; color: #35d3e6; transition: transform 150ms ease; }
.faq details[open] .chev { transform: rotate(45deg); }
.faq p { margin: 0; padding: 0 32px 18px 0; font-size: 14px; color: rgba(255, 255, 255, .65); }

.tools { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 12px; }
.lp .tool {
  display: flex; align-items: center; gap: 14px; min-height: 44px; box-sizing: border-box;
  padding: 14px 16px; border-radius: 12px; border: 1px solid rgba(255, 255, 255, .07);
  background: rgba(255, 255, 255, .03); color: #eaf6f8;
  transition: border-color 150ms ease, background 150ms ease;
}
.lp .tool:hover { border-color: rgba(53, 211, 230, .4); background: rgba(255, 255, 255, .06); color: #eaf6f8; }
.tile {
  width: 38px; height: 38px; flex: none; border-radius: 10px; background: rgba(255, 255, 255, .06);
  color: rgba(255, 255, 255, .85); display: flex; align-items: center; justify-content: center;
  transition: background 150ms ease, color 150ms ease;
}
.tool:hover .tile { background: rgba(53, 211, 230, .14); color: #7fe9f6; }
.tool-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.tool-name { font-size: 14px; font-weight: 700; }
.tool-desc { font-size: 12.5px; color: rgba(255, 255, 255, .5); }
.tool-chev { display: flex; color: rgba(255, 255, 255, .42); }

.lp-empty { padding-top: 80px; }

.lp-foot { border-top: 1px solid rgba(255, 255, 255, .06); }
.lp-foot-in {
  max-width: 1040px; margin: 0 auto; padding: 28px 20px; box-sizing: border-box;
  display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; font-size: 13px; color: rgba(255, 255, 255, .5);
}
.lp .lp-foot-in a { color: rgba(255, 255, 255, .65); text-decoration: underline; text-underline-offset: 3px; }
.lp .lp-foot-in a:hover { color: #eaf6f8; }

@container lp (max-width: 640px) {
  .hide-sm { display: none; }
}
</style>
