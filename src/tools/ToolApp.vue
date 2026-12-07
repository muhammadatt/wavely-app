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
import { TOOLS, groupedTools, publishedToolSlugs, relatedTools, toolFeature, toolPageTitle, toolUrl } from '../content/tools/index.js'
import { MARKETING, marketingTitle, openUrl, tryOutUrl } from '../content/marketing/index.js'
import { isOffline, requiredPlan } from '../auth/plans.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { putHandoffFile } from '../platform/fileHandoff.js'
import { SUPPORTED_FORMATS, isSupportedFormat } from '../audio/loader.js'
import { getIcon } from '../ui/icons.js'
import { toolSlugFromPath } from './route.js'
import LanesPlayer from './LanesPlayer.vue'
import { wavePath } from './illustration.js'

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
 * Illustrations (the owner's template canvas, November 2026): the hero is a
 * drawn editor — tabs, the waveform with a selection, the transport — with the
 * small MADE-UP plugin window (`mini`: a two-part name over two knobs, in the
 * template's pre-Modula faceplate style — owner, November 2026: not the real
 * faceplate, and the older look on purpose) floating over its corner and
 * a toast of what it did (`result`); the steps are drawn too (a file dropped on
 * the zone, before / after tracks, the saved toast). Waveforms come from
 * `illustration.js`, by the page's `demo` kind — decoration, never data.
 */
/**
 * The hero's made-up plugin window, drawn in the template's pre-Modula style
 * (the design canvas's FloatingWindow + Knob: an accent-tinted chassis, a lamp
 * and a letter-spaced name, the ON pill, 270° knobs with a tick ring around a
 * machined cap that prints its value).
 */
const KNOB_R = 42
const KNOB_CIRC = 2 * Math.PI * KNOB_R
const KNOB_ARC = 0.75 * KNOB_CIRC
const KNOB_TICKS = 13
const mini = page?.mini ? {
  lead: page.mini.name[0],
  tail: page.mini.name[1],
  accent: page.mini.accent ?? '#7ec8ff',
  knobs: page.mini.knobs.map(([label, v, shown]) => {
    const pct = Math.max(0, Math.min(1, v / 100))
    return {
      label,
      shown: shown ?? String(Math.round(v)),
      dash: `${(pct * KNOB_ARC).toFixed(1)} ${KNOB_CIRC.toFixed(1)}`,
      track: `${KNOB_ARC.toFixed(1)} ${KNOB_CIRC.toFixed(1)}`,
      deg: 225 + pct * 270,
      ticks: Array.from({ length: KNOB_TICKS }, (_, i) => {
        const t = i / (KNOB_TICKS - 1)
        const ang = (135 + t * 270) * Math.PI / 180
        return {
          x1: (50 + 48 * Math.cos(ang)).toFixed(2), y1: (50 + 48 * Math.sin(ang)).toFixed(2),
          x2: (50 + 44 * Math.cos(ang)).toFixed(2), y2: (50 + 44 * Math.sin(ang)).toFixed(2),
          on: t <= pct + 0.0001,
        }
      }),
    }
  }),
} : null
const art = page ? {
  hero: wavePath(page.demo, true, 360),
  before: wavePath(page.demo, false, 200),
  after: wavePath(page.demo, true, 200),
} : null
const DEMO_FILE = 'narration_take3.wav'
const checkIcon = getIcon('check')
const playIcon = getIcon('play')

const toRow = s => ({ slug: s, ...TOOLS[s], glyph: getIcon(TOOLS[s].icon) })
const related = page ? relatedTools(slug, published).map(toRow) : []
const index = groupedTools(published).map(g => ({ ...g, rows: g.slugs.map(toRow) }))
const chevron = getIcon('chevronRight')
const plus = '<path d="M12 5v14M5 12h14"/>'

// ── The upload ──────────────────────────────────────────────────────────────
const dragging = ref(false)
const fileName = ref('')
const dropError = ref('')
/** The formats the editor's import takes (`src/audio/loader.js`), for the drop zone's line. */
const FORMATS = SUPPORTED_FORMATS.map(f => f.toUpperCase()).join(', ')

/**
 * Park the file and go to the editor; without storage, go without it (the
 * editor asks). A format the editor's import refuses is turned away HERE: the
 * hand-off is single use, and spending it on a file that cannot open only
 * lands the visitor on an error.
 */
async function handOff(file) {
  if (!file || fileName.value) return
  if (!isSupportedFormat(file)) {
    dropError.value = `${file.name} is not a format the editor opens. Use ${FORMATS}.`
    return
  }
  dropError.value = ''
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
  // Back from the editor restores this page from the back/forward cache with
  // the drop zone still busy; give it back.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) { fileName.value = ''; dragging.value = false }
  })
  if (page) document.title = toolPageTitle(slug)
  else if (notFound) document.title = 'Page not found — crisp.fm'
})
</script>

<template>
  <div class="lp">
    <header class="lp-top">
      <div class="lp-top-in">
        <a href="/tools/" class="lp-brand" aria-label="Enhance audio: every fix">
          <img src="/crisp-fm-logo.png" alt="crisp.fm" class="lp-logo" draggable="false" />
        </a>
        <span class="lp-rule" aria-hidden="true"></span>
        <a href="/tools/" class="lp-toplink">Enhance audio</a>
        <nav aria-label="Main" class="lp-nav">
          <a href="/effects/" class="lp-toplink hide-sm">Effects</a>
          <a href="/" class="lp-btn lp-btn--sm">Open the editor</a>
        </nav>
      </div>
    </header>

    <!-- ── One task ─────────────────────────────────────────────────────── -->
    <main v-if="page">
      <section class="lp-hero lp-hero--art">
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
          <span class="drop-text">or <span class="drop-link">choose a file</span> — {{ FORMATS }}</span>
          <span v-if="fileName" class="drop-file">{{ fileName }} · opening the editor…</span>
          <span v-else-if="dropError" class="drop-error" role="alert">{{ dropError }}</span>
          <input type="file" aria-label="Choose an audio file" class="drop-input" :accept="SUPPORTED_FORMATS.map(f => `.${f}`).join(',')" :disabled="!!fileName" @change="onChosen" />
        </label>
        <p class="lp-plan" :class="{ 'lp-plan--pro': plan !== 'free' }">{{ planNote }}</p>
        <p v-if="sample" class="lp-alt">No file to hand? <a href="#hear">Try it on a sample</a></p>
        </div>

        <div class="hero-art" role="img" :aria-label="`The crisp.fm editor with ${effectName} open on a narration file`">
          <div class="mock" aria-hidden="true">
            <div class="mock-bar">
              <img src="/crisp-fm-logo.png" alt="" class="mock-logo" />
              <span class="mock-pill">Save</span>
            </div>
            <div class="mock-tabs">
              <span class="mock-tab mock-tab--on">{{ DEMO_FILE.replace(/\.wav$/, '') }}</span>
              <span class="mock-tab">chapter_02</span>
            </div>
            <div class="mock-wave">
              <svg viewBox="0 0 1000 100" preserveAspectRatio="none"><path :d="art.hero" fill="#5df0b0" /></svg>
              <span class="mock-sel"></span>
              <span class="mock-head"></span>
            </div>
            <div class="mock-transport">
              <span class="mock-play"><svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none" v-html="playIcon"></svg></span>
              <span class="mock-clock">0:09.84</span>
              <span class="mock-meta">44.1 KHZ · 2:14.62</span>
            </div>
          </div>
          <div v-if="mini" class="fw" :style="{ '--fw-accent': mini.accent }" aria-hidden="true">
            <div class="fw-head">
              <span class="fw-brand"><span class="fw-lamp"></span>{{ mini.lead }}&nbsp;<span class="fw-tail">{{ mini.tail }}</span></span>
              <span class="fw-actions">
                <span class="fw-engage"><i></i>ON</span>
                <span class="fw-close"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg></span>
              </span>
            </div>
            <div class="fw-body">
              <div v-for="k in mini.knobs" :key="k.label" class="knob">
                <div class="knob-face">
                  <svg viewBox="0 0 100 100">
                    <circle cx="50" cy="50" r="42" fill="none" stroke="rgba(255,255,255,.07)" stroke-width="2.4" stroke-linecap="round" :stroke-dasharray="k.track" transform="rotate(135 50 50)" />
                    <circle cx="50" cy="50" r="42" fill="none" stroke="var(--fw-accent)" stroke-width="2.4" stroke-linecap="round" :stroke-dasharray="k.dash" transform="rotate(135 50 50)" class="knob-arc" />
                    <line v-for="(t, i) in k.ticks" :key="i" :x1="t.x1" :y1="t.y1" :x2="t.x2" :y2="t.y2" :stroke="t.on ? 'var(--fw-accent)' : 'rgba(255,255,255,.16)'" stroke-width="1.3" stroke-linecap="round" />
                  </svg>
                  <div class="knob-cap">
                    <div class="knob-cap-in"></div>
                    <div class="knob-ptr" :style="{ transform: `rotate(${k.deg}deg)` }"><i></i></div>
                    <span class="knob-val">{{ k.shown }}</span>
                  </div>
                </div>
                <span class="knob-label">{{ k.label }}</span>
              </div>
            </div>
          </div>
          <span class="toast hero-toast" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" v-html="checkIcon"></svg>
            {{ page.result }}
          </span>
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
            <!-- The design's drawings, one per step. -->
            <div v-if="i === 0" class="step-art step-art--drop" aria-hidden="true">
              <div class="art-zone">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M7 9l5-5 5 5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></svg>
              </div>
              <div class="art-file">
                <span class="art-file-ico"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h2M7 8v8M11 4v16M15 7v10M19 10v4" /></svg></span>
                <span class="art-file-text"><span class="art-file-name">{{ DEMO_FILE }}</span><span class="art-file-meta">44.1 kHz · 2:14</span></span>
              </div>
            </div>
            <div v-else-if="i === 1" class="step-art step-art--ab" aria-hidden="true">
              <div class="art-lane"><span class="art-lane-label">Before</span><svg viewBox="0 0 1000 100" preserveAspectRatio="none"><path :d="art.before" fill="rgba(234,246,248,.55)" /></svg></div>
              <div class="art-lane art-lane--on"><span class="art-lane-label">After</span><svg viewBox="0 0 1000 100" preserveAspectRatio="none"><path :d="art.after" fill="#35d3e6" /></svg></div>
            </div>
            <div v-else class="step-art step-art--saved" aria-hidden="true">
              <span class="toast">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" v-html="checkIcon"></svg>
                Saved {{ DEMO_FILE }}
              </span>
              <span class="art-chips"><span class="art-chip">WAV · 44.1 KHZ</span><span class="art-chip art-chip--ok">{{ page.result }}</span></span>
            </div>
            <span class="step-n">{{ i + 1 }}</span>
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
        <h2 id="related" class="lp-h2">More ways to enhance your audio</h2>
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
      <h1 class="lp-h1">There is no page here.</h1>
      <p class="lp-sub"><a href="/tools/">See every way to enhance your audio</a>.</p>
    </main>

    <!-- ── Index ────────────────────────────────────────────────────────── -->
    <main v-else>
      <section class="lp-hero">
        <h1 class="lp-h1">Enhance your audio</h1>
        <p class="lp-sub">Pick what your recording needs. Each fix opens in your browser with your file, ready to hear — no download.</p>
      </section>
      <section v-for="g in index" :key="g.id" class="lp-section lp-group" :aria-labelledby="`g-${g.id}`">
        <h2 :id="`g-${g.id}`" class="lp-h2 lp-group-title">{{ g.title }}</h2>
        <ul class="tools">
          <li v-for="r in g.rows" :key="r.slug">
            <a class="tool" :href="toolUrl(r.slug)">
              <span class="tile"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="r.glyph"></svg></span>
              <span class="tool-body"><span class="tool-name">{{ r.name }}</span><span class="tool-desc">{{ r.blurb }}</span></span>
              <span class="tool-chev"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="chevron"></svg></span>
            </a>
          </li>
        </ul>
      </section>
      <div class="lp-section--last" aria-hidden="true"></div>
    </main>

    <footer class="lp-foot">
      <div class="lp-foot-in">
        <img src="/crisp-fm-logo.png" alt="crisp.fm" class="lp-logo lp-logo--foot" draggable="false" />
        <a href="/effects/">All effects</a>
        <a href="/blog/">Blog</a>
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
/* With the art: copy left, the drawn editor right, wrapping under on narrow screens (the design's flex-wrap). */
.lp-hero--art {
  max-width: 1200px; padding: 56px 24px 48px;
  flex-direction: row; flex-wrap: wrap; align-items: center; gap: 48px; text-align: left;
}
.lp-hero-copy { flex: 1 1 440px; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 14px; }
.lp-hero--art .drop { margin-top: 18px; max-width: none; }

.hero-art { flex: 1 1 480px; min-width: 0; position: relative; padding-bottom: 132px; }
.mock {
  border-radius: 14px; overflow: hidden;
  background: linear-gradient(160deg, #181c22, #0c0f13 62%);
  box-shadow: 0 30px 70px rgba(0, 0, 0, .6), inset 0 0 0 1px rgba(255, 255, 255, .07);
}
.mock-bar {
  height: 40px; padding: 0 14px; display: flex; align-items: center; gap: 10px;
  background: linear-gradient(#141922, #0e1116); border-bottom: 1px solid rgba(255, 255, 255, .06);
}
.mock-logo { height: 15px; display: block; }
.mock-pill { margin-left: auto; font-size: 11px; font-weight: 600; color: #08161a; background: #86e8ff; border-radius: 999px; padding: 4px 12px; }
.mock-tabs {
  height: 34px; display: flex; align-items: flex-end; gap: 3px; padding: 0 10px; overflow: hidden;
  background: linear-gradient(180deg, #12161b, #0f1318); border-bottom: 1px solid rgba(255, 255, 255, .06);
}
.mock-tab {
  width: 150px; height: 26px; box-sizing: border-box; padding: 0 12px; display: flex; align-items: center;
  border-radius: 8px 8px 0 0; font-size: 11.5px; font-weight: 600; color: rgba(255, 255, 255, .5);
  white-space: nowrap; overflow: hidden;
  /* The editor's own tabs (FileTabs.vue): a faint white wash with a hairline ring… */
  background: rgba(255, 255, 255, .06); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05);
}
/* …and the active one a teal wash with a teal underline and the brightest name. */
.mock-tab--on { background: rgba(53, 211, 230, .12); box-shadow: inset 0 -2px 0 #35d3e6; color: #eaf6f8; }
.mock-wave {
  position: relative; height: 180px; margin: 12px; box-sizing: border-box; padding: 10px 8px; border-radius: 12px; overflow: hidden;
  background: #080a0d; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05), inset 0 2px 16px rgba(0, 0, 0, .7);
}
.mock-wave svg { display: block; width: 100%; height: 100%; }
.mock { min-width: 0; }
.mock-sel {
  position: absolute; top: 0; bottom: 0; left: 38%; width: 22%; background: rgba(53, 211, 230, .10);
  border-left: 1px solid rgba(126, 240, 255, .9); border-right: 1px solid rgba(126, 240, 255, .9);
}
.mock-head { position: absolute; top: 0; bottom: 0; left: 47%; width: 2px; background: #ff5a4d; }
.mock-transport {
  height: 44px; padding: 0 14px; display: flex; align-items: center; gap: 12px;
  border-top: 1px solid rgba(255, 255, 255, .06); background: linear-gradient(180deg, #12161b, #0e1216);
}
.mock-play { width: 26px; height: 26px; border-radius: 999px; background: #86e8ff; color: #08161a; display: flex; align-items: center; justify-content: center; }
.mock-clock { font: 700 15px 'JetBrains Mono', ui-monospace, monospace; font-variant-numeric: tabular-nums; }
.mock-meta { margin-left: auto; font: 600 10.5px 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .08em; color: rgba(255, 255, 255, .5); }
/* A made-up plugin window floating over the editor's corner, in the template's
   pre-Modula faceplate style (the design canvas's FloatingWindow and Knob). */
.fw {
  position: absolute; right: -8px; bottom: 0; width: min(86%, 320px); border-radius: 16px; overflow: hidden;
  background: linear-gradient(155deg, color-mix(in srgb, var(--fw-accent) 10%, #16191e), color-mix(in srgb, var(--fw-accent) 4%, #0b0d10) 60%);
  box-shadow: 0 24px 60px rgba(0, 0, 0, .55), inset 0 0 0 1px rgba(255, 255, 255, .05);
}
.fw-head {
  height: 48px; padding: 0 18px; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  border-bottom: 1px solid rgba(255, 255, 255, .06);
  background: linear-gradient(color-mix(in srgb, var(--fw-accent) 14%, #1c2026), color-mix(in srgb, var(--fw-accent) 7%, #121418));
}
.fw-brand { display: flex; align-items: center; gap: 10px; font: 800 13px/1 'Inter', system-ui, sans-serif; letter-spacing: .22em; white-space: nowrap; color: color-mix(in srgb, var(--fw-accent) 20%, #fff); }
.fw-tail { font-weight: 500; color: rgba(255, 255, 255, .4); }
.fw-lamp { width: 14px; height: 14px; flex: none; border-radius: 50%; background: linear-gradient(135deg, color-mix(in srgb, var(--fw-accent) 45%, #fff), var(--fw-accent)); box-shadow: 0 0 10px color-mix(in srgb, var(--fw-accent) 65%, transparent); }
.fw-actions { display: flex; align-items: center; gap: 8px; }
.fw-engage {
  display: flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: 999px;
  background: color-mix(in srgb, var(--fw-accent) 14%, transparent); border: 1px solid color-mix(in srgb, var(--fw-accent) 40%, transparent);
  font: 700 9px 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .14em; color: color-mix(in srgb, var(--fw-accent) 65%, #fff);
}
.fw-engage i { width: 7px; height: 7px; border-radius: 50%; background: var(--fw-accent); box-shadow: 0 0 7px var(--fw-accent); }
.fw-close { width: 28px; height: 28px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: rgba(255, 255, 255, .06); color: rgba(255, 255, 255, .55); }
.fw-body { padding: 16px 20px 20px; display: flex; justify-content: center; gap: 20px; }
.knob { width: 96px; display: flex; flex-direction: column; align-items: center; gap: 7px; }
.knob-face { position: relative; width: 100%; aspect-ratio: 1; }
.knob-face svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.knob-arc { filter: drop-shadow(0 0 4px var(--fw-accent)); }
.knob-cap {
  position: absolute; left: 16%; top: 16%; width: 68%; height: 68%; border-radius: 50%;
  background: radial-gradient(circle at 50% 38%, #2b323c 74%, #6b727c 89%, #7a818b 94%, #3a424c 100%);
  box-shadow: inset 0 1.5px 1px rgba(255, 255, 255, .16), inset 0 -3px 6px rgba(0, 0, 0, .6), 0 8px 18px rgba(0, 0, 0, .55);
}
.knob-cap-in { position: absolute; inset: 9%; border-radius: 50%; background: linear-gradient(160deg, #1f252d, #1b212a); box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .32); }
.knob-ptr { position: absolute; inset: 0; }
.knob-ptr i { position: absolute; top: 15%; left: 50%; transform: translateX(-50%); width: 6%; height: 6%; border-radius: 50%; background: #000; }
.knob-val { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font: 500 19px/1 'Inter', system-ui, sans-serif; color: color-mix(in srgb, var(--fw-accent) 60%, #fff); }
.knob-label { text-transform: uppercase; font: 600 10px/1 'Inter', system-ui, sans-serif; letter-spacing: .14em; color: rgba(255, 255, 255, .55); white-space: nowrap; }
@media (max-width: 480px) { .fw { right: 0; } .knob { width: 80px; } .knob-val { font-size: 16px; } .fw-body { gap: 14px; } }
.toast {
  display: inline-flex; align-items: center; gap: 8px; padding: 11px 20px; border-radius: 999px;
  background: #171b20; border: 1px solid rgba(255, 255, 255, .08); box-shadow: 0 12px 30px rgba(0, 0, 0, .5);
  font-size: 13px; font-weight: 700; color: #eaf6f8; white-space: nowrap;
}
.toast svg { color: #5df0b0; flex: none; }
.hero-toast { position: absolute; top: 58px; right: 18px; }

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
.drop-error { margin-top: 6px; font-size: 13px; color: #f2a25c; text-align: center; }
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
.step { min-width: 0; }
.step-art {
  position: relative; height: 150px; margin-bottom: 10px; border-radius: 10px; box-sizing: border-box; overflow: hidden;
  background: #080a0d; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05), inset 0 2px 16px rgba(0, 0, 0, .7);
}
.step-art--drop { display: flex; align-items: center; justify-content: center; }
.art-zone {
  width: 78%; height: 96px; box-sizing: border-box; padding-top: 18px; border-radius: 12px;
  border: 1.5px dashed rgba(53, 211, 230, .45); background: rgba(53, 211, 230, .05); display: flex; justify-content: center; color: #35d3e6;
}
.art-file {
  position: absolute; left: 50%; top: 50%; transform: translate(-46%, -4%) rotate(-5deg);
  display: flex; align-items: center; gap: 10px; padding: 9px 14px 9px 10px; border-radius: 10px;
  background: linear-gradient(180deg, #1a2029, #12161d); box-shadow: 0 12px 30px rgba(0, 0, 0, .5), inset 0 0 0 1px rgba(255, 255, 255, .08);
}
.art-file-ico { width: 28px; height: 28px; flex: none; border-radius: 8px; background: rgba(53, 211, 230, .14); color: #7fe9f6; display: flex; align-items: center; justify-content: center; }
.art-file-text { display: flex; flex-direction: column; }
.art-file-name { font-size: 12px; font-weight: 700; white-space: nowrap; }
.art-file-meta { font: 10px 'JetBrains Mono', ui-monospace, monospace; color: rgba(255, 255, 255, .5); }
.step-art--ab { padding: 14px; display: flex; flex-direction: column; justify-content: center; gap: 8px; }
.art-lane {
  height: 46px; box-sizing: border-box; padding: 6px 10px; border-radius: 8px; display: flex; align-items: center; gap: 10px;
  border: 1px solid rgba(255, 255, 255, .07); background: rgba(255, 255, 255, .03);
}
.art-lane svg { flex: 1; width: 0; min-width: 0; height: 100%; }
.art-lane--on { border-color: rgba(53, 211, 230, .5); background: rgba(53, 211, 230, .07); }
.art-lane-label {
  width: 44px; flex: none; font: 700 9px 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .1em; text-transform: uppercase; color: rgba(255, 255, 255, .55);
}
.art-lane--on .art-lane-label { color: #7fe9f6; }
.step-art--saved { padding: 14px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; }
.art-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; font: 700 10.5px 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .06em; text-transform: uppercase; }
.art-chip { padding: 4px 10px; border-radius: 999px; background: rgba(255, 255, 255, .06); color: rgba(255, 255, 255, .75); }
.art-chip--ok { background: none; border: 1px solid rgba(95, 211, 154, .45); color: #5fd39a; }

.step-n { font: 700 12px 'JetBrains Mono', ui-monospace, monospace; color: #35d3e6; }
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

.lp-group { padding-bottom: 8px; }
.lp-group-title { font-size: 20px; margin-bottom: 14px; }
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
