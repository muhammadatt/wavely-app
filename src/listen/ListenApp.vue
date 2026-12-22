<script setup>
/**
 * A shared before / after (`/s/<id>`, made in the editor by the chain window's
 * share icon, useShareListen.js).
 *
 * Laid out as design E, "Neutral file viewer", with the note on a COMMENT NAME
 * LINE above the player (owner, December 2026; canvas "Crisp.fm share page
 * variations", boards "E · Neutral file viewer", "E · Comment: name line" and
 * "E · Neutral viewer on a phone"). It reads as a file someone shared, not a
 * product page — people arrive from a Reddit comment:
 *
 *   header   the logo, a hairline, a file chip (icon, title, length · MP3 ·
 *            date) and a Download menu (Processed / Original). On a phone the
 *            logo goes and Download is an icon button.
 *   main     the sharer's name line + note (only what the sharer chose to
 *            show: the name they typed in the Share dialog, never their
 *            account), the player card (SharePlayer.vue), and ONE quiet line,
 *            "Made with crisp.fm · Try it on your audio": crisp.fm opens this
 *            recording in the editor with its chain (`/?listen=<id>`), the
 *            teal link puts the chain alone on the visitor's own audio (a
 *            `#share=` link, audio/shareLink.js).
 *   footer   "Processed in the browser with" the effects (linked to their
 *            pages), Terms, Privacy, and Report once ABUSE_CONTACT_EMAIL is set.
 *
 * Dark only, the design's own palette. Read through `get_share(id)`
 * (supabase/migrations/…_shares.sql): one share for one id, nothing listed.
 * The page imports nothing from the editor.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import SharePlayer from './SharePlayer.vue'
import { formatClock } from '../marketing/abPlayback.js'
import { AUTH_ENABLED, SUPABASE_URL, SUPABASE_KEY } from '../auth/config.js'
import { getSupabase } from '../auth/supabaseClient.js'
import { createShareApi } from '../api/shares.js'
import { openInEditorUrl, shareIdFromLocation, sharerInitial } from '../audio/shareRecord.js'
import { encodeShare, shareUrl } from '../audio/shareLink.js'
import { HELP_META } from '../content/help/meta.js'
import { MARKETING, marketingUrl } from '../content/marketing/index.js'
import { ABUSE_CONTACT_EMAIL } from '../content/legal/contact.js'

const id = shareIdFromLocation(window.location.pathname, window.location.search)
const status = ref('loading') // loading | ready | missing | unavailable | failed
const share = ref(null)
const chainLink = ref('')

const plugins = computed(() => (share.value?.chain.slots ?? [])
  .filter(slot => slot?.active !== false)
  .map((slot) => {
    const pluginId = typeof slot?.plugin === 'string' ? slot.plugin : ''
    const meta = HELP_META[pluginId]
    const published = meta && meta.release !== 'dev'
    return {
      name: meta?.title ?? 'an effect',
      href: published && MARKETING[pluginId] ? marketingUrl(pluginId) : null,
    }
  }))

const clip = computed(() => (share.value ? { id: share.value.id, seconds: share.value.seconds, audio: share.value.audio } : null))

const createdAt = computed(() => {
  const t = share.value?.createdAt ? new Date(share.value.createdAt) : null
  return t && !Number.isNaN(t.getTime()) ? t : null
})
const createdLong = computed(() => createdAt.value?.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) ?? '')
const createdShort = computed(() => createdAt.value?.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) ?? '')

const initial = computed(() => sharerInitial(share.value?.sharerName))
const hasComment = computed(() => !!(share.value?.sharerName || share.value?.note))

/** A public storage URL that downloads under a readable name (Supabase's `?download=`). */
function downloadUrl(url, suffix) {
  const base = (share.value?.title ?? 'recording').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'recording'
  return `${url}${url.includes('?') ? '&' : '?'}download=${encodeURIComponent(`${base} (${suffix}).mp3`)}`
}

const editorHref = computed(() => openInEditorUrl(id))
const reportHref = computed(() => (/^\S+@\S+$/.test(ABUSE_CONTACT_EMAIL)
  ? `mailto:${ABUSE_CONTACT_EMAIL}?subject=${encodeURIComponent(`Report: shared page ${id}`)}`
  : null))

// ── The Download menu ───────────────────────────────────────────────────────
const menuOpen = ref(false)
const menuRoot = ref(null)
function onDocPointer(e) {
  if (menuOpen.value && !menuRoot.value?.contains(e.target)) menuOpen.value = false
}
function onDocKey(e) {
  if (e.key === 'Escape' && menuOpen.value) menuOpen.value = false
}

onMounted(async () => {
  document.addEventListener('pointerdown', onDocPointer)
  document.addEventListener('keydown', onDocKey)
  if (!id) { status.value = 'missing'; return }
  if (!AUTH_ENABLED) { status.value = 'unavailable'; return }
  try {
    const found = await createShareApi(getSupabase(SUPABASE_URL, SUPABASE_KEY)).get(id)
    if (!found) { status.value = 'missing'; return }
    share.value = found
    status.value = 'ready'
    document.title = `${found.title} — crisp.fm`
    // The chain alone, for the visitor's own audio: the editor's chain link.
    encodeShare({ v: 1, kind: 'chain', name: found.title, params: found.chain })
      .then((code) => { chainLink.value = shareUrl(code, window.location.origin) })
      .catch(() => {})
  } catch (err) {
    console.error(err)
    status.value = 'failed'
  }
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointer)
  document.removeEventListener('keydown', onDocKey)
})
</script>

<template>
  <div class="ls">
    <header class="ls-top">
      <a href="/" class="ls-logo-link"><img src="/crisp-fm-logo.png" alt="crisp.fm" class="ls-logo" draggable="false" /></a>
      <template v-if="status === 'ready'">
        <span class="ls-rule" aria-hidden="true"></span>
        <div class="ls-file">
          <span class="ls-file-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12" /><circle cx="6" cy="18" r="3" /><circle cx="16" cy="16" r="3" /></svg>
          </span>
          <div class="ls-file-text">
            <h1 class="ls-title">{{ share.title }}</h1>
            <p class="ls-meta"><span class="ls-mono">{{ formatClock(share.seconds) }}</span> · MP3<template v-if="createdLong"> · <span class="ls-shared">Shared </span>{{ createdLong }}</template></p>
          </div>
        </div>
        <div ref="menuRoot" class="ls-dl">
          <button
            type="button" class="ls-dl-btn" aria-haspopup="menu" :aria-expanded="String(menuOpen)" aria-label="Download"
            data-testid="download-menu" @click="menuOpen = !menuOpen"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14" /></svg>
            <span class="ls-dl-word">Download</span>
            <svg class="ls-dl-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
          </button>
          <div v-if="menuOpen" class="ls-dl-menu" role="menu">
            <a role="menuitem" class="ls-dl-item" :href="downloadUrl(share.audio.on, 'processed')" data-testid="download-processed" @click="menuOpen = false">Processed <span class="ls-mono ls-dim">MP3</span></a>
            <a role="menuitem" class="ls-dl-item" :href="downloadUrl(share.audio.off, 'original')" @click="menuOpen = false">Original <span class="ls-mono ls-dim">MP3</span></a>
          </div>
        </div>
      </template>
    </header>

    <main class="ls-main">
      <p v-if="status === 'loading'" class="ls-empty">Loading…</p>

      <div v-else-if="status !== 'ready'" class="ls-empty">
        <p class="ls-empty-title">{{ status === 'failed' ? 'This page didn’t load' : 'This recording isn’t available' }}</p>
        <p class="ls-empty-text">
          <template v-if="status === 'failed'">Check your connection and reload the page.</template>
          <template v-else-if="status === 'unavailable'">Shared recordings aren’t available on this site.</template>
          <template v-else>The link may be wrong, or the person who shared it deleted it.</template>
        </p>
      </div>

      <template v-else>
        <div class="ls-stack">
          <div v-if="hasComment" class="ls-comment" data-testid="share-comment">
            <span v-if="initial" class="ls-avatar" aria-hidden="true">{{ initial }}</span>
            <div class="ls-comment-body">
              <p v-if="share.sharerName" class="ls-name-line"><span class="ls-name">{{ share.sharerName }}</span><span v-if="createdShort" class="ls-dim"> · {{ createdShort }}</span></p>
              <p v-if="share.note" class="ls-note">{{ share.note }}</p>
            </div>
          </div>
          <SharePlayer :clip="clip" />
        </div>

        <p class="ls-made">
          Made with <a :href="editorHref" class="ls-link" title="Open this recording in crisp.fm with the same effects" data-testid="open-in-editor">crisp.fm</a><template v-if="chainLink"> · <a :href="chainLink" class="ls-link ls-link--accent" title="The same effects, on a recording of your own">Try it on your audio</a></template>
        </p>
      </template>
    </main>

    <footer class="ls-footer">
      <span class="ls-dim">
        Processed in the browser with
        <template v-if="plugins.length"><template v-for="(p, i) in plugins" :key="i"><a v-if="p.href" :href="p.href" class="ls-link">{{ p.name }}</a><span v-else>{{ p.name }}</span><template v-if="i < plugins.length - 2">, </template><template v-else-if="i === plugins.length - 2"> and </template></template></template>
        <a v-else href="/" class="ls-link">crisp.fm</a>
      </span>
      <span class="ls-legal">
        <a href="/terms/">Terms</a>
        <a href="/privacy/">Privacy</a>
        <a v-if="reportHref" :href="reportHref">Report</a>
      </span>
    </footer>
  </div>
</template>

<style>
html, body { margin: 0; background: #161A1F; color-scheme: dark; }
</style>

<style scoped>
.ls {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: #161A1F;
  color: #eaf6f8;
  font: 15px/1.5 'Inter', system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.ls :is(a, button):focus-visible { outline: 2px solid #7fe9f6; outline-offset: 2px; border-radius: 6px; }
.ls-mono { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 11px; }
.ls-dim { color: rgba(255, 255, 255, 0.5); }

/* ── Header ── */
.ls-top {
  display: flex; align-items: center; gap: 16px; padding: 12px 20px; min-height: 40px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}
.ls-logo-link { display: block; flex: none; }
.ls-logo { height: 16px; width: auto; display: block; opacity: 0.85; }
.ls-rule { flex: none; width: 1px; height: 24px; background: rgba(255, 255, 255, 0.1); }
.ls-file { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1; }
.ls-file-icon {
  flex: none; width: 32px; height: 32px; border-radius: 8px; background: rgba(255, 255, 255, 0.06);
  display: flex; align-items: center; justify-content: center; color: rgba(255, 255, 255, 0.85);
}
.ls-file-icon svg { width: 16px; height: 16px; }
.ls-file-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ls-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ls-meta { margin: 0; font-size: 12px; line-height: 1.3; color: rgba(255, 255, 255, 0.5); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.ls-dl { position: relative; flex: none; }
.ls-dl-btn {
  border: 0; border-radius: 10px; padding: 10px 12px; cursor: pointer;
  background: rgba(255, 255, 255, 0.03); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.85); font: 700 12.5px 'Inter', system-ui, sans-serif; letter-spacing: 0.02em;
  display: flex; align-items: center; gap: 8px;
}
.ls-dl-btn:hover { background: rgba(255, 255, 255, 0.07); }
.ls-dl-btn svg { width: 16px; height: 16px; }
.ls-dl-btn .ls-dl-caret { width: 14px; height: 14px; }
.ls-dl-menu {
  position: absolute; right: 0; top: calc(100% + 6px); z-index: 10; width: 200px; padding: 6px; border-radius: 12px;
  background: #1a2129; display: flex; flex-direction: column;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.6), 0 12px 24px -8px rgba(0, 0, 0, 0.8);
}
.ls-dl-item {
  padding: 10px 12px; border-radius: 8px; font-size: 12px; font-weight: 600; color: #eaf6f8; text-decoration: none;
  display: flex; justify-content: space-between; align-items: center;
}
.ls-dl-item:hover { background: rgba(255, 255, 255, 0.06); }

/* ── Main ── */
.ls-main {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 32px; padding: 56px 0; background: #1B232D;
}
.ls-stack { width: calc(100% - 40px); max-width: 720px; display: flex; flex-direction: column; gap: 16px; }
.ls-comment { display: flex; gap: 12px; align-items: flex-start; padding: 0 4px; }
.ls-avatar {
  flex: none; width: 32px; height: 32px; border-radius: 999px; background: rgba(255, 255, 255, 0.1);
  font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; color: rgba(255, 255, 255, 0.85);
}
.ls-comment-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ls-name-line { margin: 0; font-size: 12.5px; line-height: 1.3; }
.ls-name { font-weight: 600; color: rgba(255, 255, 255, 0.85); }
.ls-note { margin: 0; font-size: 15px; line-height: 1.5; color: rgba(255, 255, 255, 0.85); white-space: pre-line; overflow-wrap: anywhere; }
.ls-made { margin: 0; font-size: 12px; color: rgba(255, 255, 255, 0.5); text-align: center; }
.ls-link { color: rgba(255, 255, 255, 0.65); }
.ls-link:hover { color: #eaf6f8; }
.ls-link--accent { color: #7fe9f6; }
.ls-link--accent:hover { color: #b5f3fa; }
.ls-empty { margin: 0 20px; text-align: center; color: rgba(255, 255, 255, 0.5); font-size: 14px; }
.ls-empty-title { margin: 0; font-size: 17px; font-weight: 600; color: #eaf6f8; }
.ls-empty-text { margin: 6px 0 0; }

/* ── Footer ── */
.ls-footer {
  display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap;
  padding: 14px 20px; font-size: 12px; border-top: 1px solid rgba(255, 255, 255, 0.06);
}
.ls-legal { display: flex; gap: 20px; }
.ls-legal a { color: rgba(255, 255, 255, 0.5); text-decoration: none; }
.ls-legal a:hover { color: #eaf6f8; text-decoration: underline; }

/* The design's phone board: no logo in the header, Download an icon button,
   the comment and card full width. */
@media (max-width: 640px) {
  .ls-top { padding: 12px 16px; gap: 12px; }
  .ls-logo-link, .ls-rule { display: none; }
  .ls-top:not(:has(.ls-file)) .ls-logo-link { display: block; }
  .ls-shared { display: none; }
  .ls-dl-btn { width: 44px; height: 44px; padding: 0; justify-content: center; }
  .ls-dl-btn svg { width: 18px; height: 18px; }
  .ls-dl-word, .ls-dl-btn .ls-dl-caret { display: none; }
  .ls-main { justify-content: center; gap: 20px; padding: 24px 0; }
  .ls-stack { width: calc(100% - 32px); }
  .ls-footer { padding: 14px 20px 24px; }
}
</style>
