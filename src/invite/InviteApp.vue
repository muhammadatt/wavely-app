<script setup>
/**
 * The personal invite page (`/hi/@<handle>`), for people who commented on a
 * social post ("comment below and I'll send you the plugin / this exact
 * chain"). Light theme, "Ink + orange" (the "Crisp.fm light direction" canvas:
 * ink buttons, one orange highlight a screen — here the visitor's own handle —
 * teal for audio and links).
 *
 * ONE REUSABLE PAGE: personalised by the handle alone, so replying to a
 * comment needs no setup — nothing is looked up. A link may add an effect's
 * slug (`/hi/@x/room-denoise`) for a post about one plugin; the bare link
 * shows a generic gift, whose copy must fit ANY post — a plugin, a chain, a
 * technique — so it never says what the post was about.
 *
 *   LANDING (signed out)   the greeting with their handle, the gift (the
 *                          effect's faceplate and before / after, or a few
 *                          faceplates), and the sign-up form beside it.
 *   SIGNED IN              the invite TRIAL is claimed at once (a week of
 *                          Pro, no card: `claim_invite_trial`, src/auth/
 *                          offers.js) — before any question, so skipping
 *                          loses nothing — then the SURVEY FUNNEL
 *                          (InviteFunnel.vue, funnel.js): a few questions, a
 *                          plan in their words and the trial's offer. Skip is
 *                          on every screen. No question about the gift.
 *
 * An email confirmation link returns here (the auth store's redirect is this
 * page's path; a return Supabase sends to the editor instead is forwarded
 * here, pendingInvite.js), so onboarding picks up where the sign-up left off. Imports
 * nothing from the editor.
 */
import { computed, ref, shallowRef, watch } from 'vue'
import { AUTH_ENABLED, SUPABASE_URL, SUPABASE_KEY, API_BASE } from '../auth/config.js'
import { getSupabase } from '../auth/supabaseClient.js'
import { createAuthStore, createAccountFetcher } from '../auth/authStore.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { INVITE_TRIAL_DAYS } from '../auth/offers.js'
import { inviteFromPath } from './route.js'
import { rememberInvite, forgetInvite } from './pendingInvite.js'
import { effectChoices, effectForSlug, giftEditorHref, showcaseFaces } from './gift.js'
import GiftPlayer from './GiftPlayer.vue'
import InviteSignup from './InviteSignup.vue'
import InviteFunnel from './InviteFunnel.vue'

const AUDIO = Object.fromEntries(
  Object.entries(import.meta.glob('../content/marketing/audio/*.json', { eager: true, import: 'default' }))
    .map(([path, m]) => [path.replace(/^.*\/(.+)\.json$/, '$1'), m]),
)
const OPTS = { audio: AUDIO, devBuild: DEV_TUNING_PANELS }

const route = inviteFromPath(window.location.pathname)
const client = AUTH_ENABLED ? getSupabase(SUPABASE_URL, SUPABASE_KEY) : null
const auth = createAuthStore({
  client,
  fetchAccount: createAccountFetcher(API_BASE),
  // Asked for by every email link and provider: the moment to note the way back.
  redirectUrl: () => {
    rememberInvite(window.location.pathname)
    return `${window.location.origin}${window.location.pathname}`
  },
})
auth.start()

// ── The gift ──────────────────────────────────────────────────────────────

/** Named by the link, or null (the bare link: a generic gift). */
const linked = effectForSlug(route?.slug, OPTS)
const CHOICES = effectChoices(DEV_TUNING_PANELS)
const SHOWCASE = showcaseFaces(DEV_TUNING_PANELS)
const handle = route?.display ?? ''

const getLabel = linked ? `Get ${linked.name}` : 'Get my gift'
const headlineTail = linked ? `here’s ${linked.name}.` : 'your gift is ready.'
const lead = linked
  ? `You asked for it in the comments. ${linked.headline}`
  : 'Create a free account and try what you saw on your own recordings, right in your browser.'

// ── Sign-up ───────────────────────────────────────────────────────────────

/** The form (InviteSignup.vue, the editor's AuthDialog on this theme). */
const signupForm = ref(null)
const recovering = computed(() => auth.state.dialog === 'recovery')
function showLogIn() {
  signupForm.value?.setMode('signIn')
  document.getElementById('signup')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

// ── Signed in: the trial, then the funnel ─────────────────────────────────

const signedIn = computed(() => auth.state.status === 'signedIn')
const userEmail = computed(() => auth.user.value?.email ?? '')
/** The funnel's plan screen is laid out wider than its questions. */
const planWide = ref(false)

/**
 * Claim the invite trial once per page, the moment there is a session. The
 * database decides who qualifies (a new account with no subscription); the
 * account is then reloaded so /api/me carries the trial and its offer.
 * Settles either way — a failure costs the visitor nothing they can see.
 */
const claiming = shallowRef(null)
function claimTrial() {
  if (claiming.value || !client) return claiming.value
  claiming.value = client.rpc('claim_invite_trial', { p_handle: handle || null })
    .then(({ error }) => { if (error) console.warn('Invite trial not claimed:', error.message) })
    .catch(err => console.warn('Invite trial not claimed:', err))
    .then(() => auth.loadAccount())
    .catch(() => {})
  return claiming.value
}
watch(signedIn, (now) => { if (now) { forgetInvite(); claimTrial() } }, { immediate: true })
</script>

<template>
  <div class="iv">
    <header class="iv-top">
      <a href="/" class="iv-logo" aria-label="crisp.fm"><img src="/crisp-fm-logo-ink.svg" alt="crisp.fm" /></a>
      <button v-if="!signedIn && !recovering && auth.state.status !== 'disabled'" type="button" class="iv-toplink" @click="showLogIn">Log in</button>
    </header>

    <!-- ── No handle in the link ───────────────────────────────────────── -->
    <main v-if="!route" class="iv-solo">
      <div class="iv-card iv-card--narrow">
        <p class="iv-crumb">Invite</p>
        <h1 class="iv-h1 iv-h1--sm">This invite link is not complete.</h1>
        <p class="iv-lead">Check the link in the reply you got: it looks like <span class="iv-mono">crisp.fm/hi/@yourname</span>.</p>
        <a href="/" class="iv-btn">Open crisp.fm</a>
      </div>
    </main>

    <!-- ── A password reset link landed here ───────────────────────────── -->
    <main v-else-if="recovering" class="iv-solo">
      <div class="iv-card iv-card--narrow iv-card--form">
        <InviteSignup :auth="auth" initial-mode="recovery" @done="auth.state.dialog = null" />
      </div>
    </main>

    <!-- ── Signed in: the survey funnel ────────────────────────────── -->
    <main v-else-if="signedIn" class="iv-solo">
      <div class="iv-card iv-card--step" :class="{ 'iv-card--plan': planWide }">
        <InviteFunnel :auth="auth" :client="client" :linked="linked" :effect-opts="OPTS" :claiming="claiming" @wide="planWide = $event" />
        <p class="iv-who">Signed in as {{ userEmail }} · <button type="button" class="iv-textbtn iv-textbtn--small" @click="auth.signOut()">Not you?</button></p>
      </div>
    </main>

    <!-- ── Landing (signed out) ────────────────────────────────────────── -->
    <main v-else class="iv-landing">
      <section class="iv-pitch">
        <p class="iv-crumb">Your crisp.fm invite</p>
        <h1 class="iv-h1"><span class="iv-hi">{{ handle }}</span>, {{ headlineTail }}</h1>
        <p class="iv-lead">{{ lead }}</p>

        <article v-if="linked" class="iv-gift">
          <div class="iv-gift-head">
            <span class="iv-tag">Plugin</span>
            <h2 class="iv-gift-title">{{ linked.name }}</h2>
            <p v-if="linked.eyebrow" class="iv-gift-sub">{{ linked.eyebrow }}</p>
          </div>
          <img class="iv-face" :src="linked.face" :alt="`${linked.name}’s controls`" loading="eager" />
          <GiftPlayer v-if="linked.sample" :sample="linked.sample" :effect-name="linked.name" />
          <a :href="linked.href" class="iv-more" target="_blank" rel="noopener">More about {{ linked.name }}</a>
        </article>
        <article v-else class="iv-gift">
          <div class="iv-gift-head">
            <span class="iv-tag">What you get</span>
            <h2 class="iv-gift-title">A full audio editor with {{ CHOICES.length }} studio effects</h2>
            <p class="iv-gift-sub">Use them one at a time or chain them together. Answer a few quick questions and we’ll suggest a setup for your recordings.</p>
          </div>
          <div class="iv-faces">
            <figure v-for="f in SHOWCASE" :key="f.id">
              <img :src="f.face" :alt="`${f.name}’s controls`" loading="eager" />
              <figcaption>{{ f.name }}</figcaption>
            </figure>
          </div>
        </article>

        <ul class="iv-points">
          <li><span class="iv-n">01</span><span><strong>Runs in your browser.</strong> Nothing to download or install.</span></li>
          <li><span class="iv-n">02</span><span><strong>{{ INVITE_TRIAL_DAYS }} days of Pro, free.</strong> No card, nothing to cancel.</span></li>
          <li><span class="iv-n">03</span><span><strong>Hear the difference on your own audio.</strong> Before and after, one click apart.</span></li>
        </ul>
      </section>

      <aside id="signup" class="iv-card iv-signup" aria-labelledby="signup-title">
        <!-- Accounts are not configured in this build: go straight to the editor. -->
        <template v-if="auth.state.status === 'disabled'">
          <h2 id="signup-title" class="iv-h2">Your gift is ready</h2>
          <p class="iv-sub">Open it in the editor.</p>
          <a class="iv-btn iv-btn--wide" :href="giftEditorHref(linked, 'later')">{{ linked ? `Open ${linked.name}` : 'Open crisp.fm' }}</a>
        </template>

        <InviteSignup
          v-else ref="signupForm" :auth="auth" :get-label="getLabel"
          :subtitle="linked ? `${linked.name} opens right after. No card needed.` : 'No card needed.'"
        />
      </aside>
    </main>

    <footer class="iv-foot">
      <span>crisp.fm — studio effects for voice, in your browser</span>
      <nav aria-label="Legal"><a href="/terms/">Terms</a><a href="/privacy/">Privacy</a></nav>
    </footer>
  </div>
</template>

<style scoped>
.iv { min-height: 100vh; display: flex; flex-direction: column; }
.iv-top { display: flex; align-items: center; justify-content: space-between; padding: 20px 40px; }
.iv-logo img { height: 24px; display: block; }
.iv-toplink { border: 0; background: none; padding: 8px 0; font: 600 14px Inter, system-ui, sans-serif; color: var(--iv-soft); text-decoration: none; cursor: pointer; }
.iv-toplink:hover { color: var(--iv-ink); }

.iv-card { background: var(--iv-surface); border: 1px solid var(--iv-line); border-radius: 16px; box-sizing: border-box; }
.iv-crumb { margin: 0; font: 500 12px/1.4 var(--iv-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--iv-muted); }
.iv-hi { color: var(--iv-highlight); }
.iv-crumb .iv-hi { text-transform: none; letter-spacing: .04em; }
.iv-h1 { margin: 0; font-size: clamp(36px, 5vw, 56px); line-height: 1; font-weight: 800; letter-spacing: -.045em; color: var(--iv-ink); overflow-wrap: anywhere; }
.iv-h1--sm { font-size: 32px; }
.iv-h2 { margin: 0; font-size: clamp(26px, 3vw, 32px); line-height: 1.05; font-weight: 800; letter-spacing: -.04em; color: var(--iv-ink); }
.iv-lead { margin: 0; font-size: 18px; line-height: 1.55; color: var(--iv-soft); max-width: 600px; }
.iv-sub { margin: 0; font-size: 16px; line-height: 1.5; color: var(--iv-soft); }
.iv-mono { font-family: var(--iv-mono); font-size: .9em; }

/* .iv-btn, .iv-textbtn and .iv-error are global (hi/index.html): InviteFunnel uses them too. */
.iv-toplink:focus-visible, .iv-field input:focus-visible { outline: 2px solid var(--iv-link); outline-offset: 2px; }

/* ── Landing ── */
.iv-landing {
  flex: 1; width: 100%; max-width: 1200px; margin: 0 auto; box-sizing: border-box; padding: 32px 40px 72px;
  display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 48px; align-items: start;
}
.iv-pitch { display: flex; flex-direction: column; gap: 22px; min-width: 0; }
.iv-gift { display: flex; flex-direction: column; gap: 18px; }
.iv-gift--loading { color: var(--iv-muted); font-size: 15px; }
.iv-gift-head { display: flex; flex-direction: column; gap: 6px; }
.iv-tag { align-self: flex-start; font: 600 11px var(--iv-mono); letter-spacing: .1em; text-transform: uppercase; color: var(--iv-highlight); }
.iv-gift-title { margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -.03em; color: var(--iv-ink); }
.iv-gift-sub { margin: 0; font-size: 14px; color: var(--iv-muted); }
.iv-face { display: block; width: 100%; height: auto; border-radius: 10px; background: #0b0e12; }
.iv-chain { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.iv-chain li { display: flex; gap: 14px; align-items: baseline; padding: 10px 0; border-top: 1px solid var(--iv-line); font-size: 16px; font-weight: 600; color: var(--iv-ink); }
.iv-chain li:first-child { border-top: 0; }
.iv-chain-n { font: 500 12px var(--iv-mono); color: var(--iv-muted); }
.iv-faces { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.iv-faces figure { margin: 0; display: flex; flex-direction: column; gap: 6px; }
.iv-faces img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; object-position: top; border-radius: 8px; background: #0b0e12; }
.iv-faces figcaption { font-size: 13px; font-weight: 600; color: var(--iv-soft); }
.iv-more { font-size: 14px; font-weight: 600; align-self: flex-start; }
.iv-points { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.iv-points li { display: flex; flex-direction: column; gap: 6px; font-size: 14px; line-height: 1.45; color: var(--iv-soft); }
.iv-points strong { color: var(--iv-ink); }
.iv-n { font: 500 12px var(--iv-mono); color: var(--iv-muted); }

.iv-signup { position: sticky; top: 24px; padding: 28px 32px 32px; display: flex; flex-direction: column; gap: 18px; }
.iv-card--form { align-items: stretch; }
.iv-field { display: flex; flex-direction: column; gap: 6px; font-size: 14px; font-weight: 600; color: var(--iv-ink); }
.iv-field input {
  height: 46px; padding: 0 14px; border-radius: 8px; border: 1px solid rgba(20,23,27,.2); background: #fff;
  font: 400 16px Inter, system-ui, sans-serif; color: var(--iv-ink);
}
.iv-field input::placeholder { color: #8a939c; }

/* ── Onboarding ── */
.iv-solo { flex: 1; display: flex; align-items: center; justify-content: center; padding: 24px 40px 72px; }
.iv-card--narrow { width: min(560px, 100%); padding: 40px; display: flex; flex-direction: column; gap: 18px; align-items: flex-start; }
.iv-card--step { width: min(680px, 100%); padding: 40px; display: flex; flex-direction: column; gap: 24px; }
.iv-card--plan { width: min(1040px, 100%); padding: 48px; }
.iv-card--plan .iv-who { width: 100%; max-width: 600px; align-self: center; }
.iv-who { margin: 0; padding-top: 16px; border-top: 1px solid var(--iv-line); font-size: 13px; color: var(--iv-muted); }

.iv-foot {
  display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 20px 40px; border-top: 1px solid var(--iv-line);
  font-size: 13px; color: var(--iv-muted);
}
.iv-foot nav { display: flex; gap: 18px; }
.iv-foot a { color: var(--iv-muted); text-decoration: none; }
.iv-foot a:hover { color: var(--iv-ink); }

@media (max-width: 960px) {
  /* One column, SIGN-UP FIRST: the greeting, the form straight under it, then
     the gift and the selling points. Most visitors arrive on a phone from a
     social app having asked for the gift, so the form must not sit screens
     down under the faceplates. */
  .iv-landing { display: flex; flex-direction: column; gap: 22px; padding: 16px 20px 56px; }
  .iv-pitch { display: contents; }
  .iv-signup { order: 1; position: static; padding: 24px; scroll-margin-top: 16px; }
  .iv-gift { order: 2; margin-top: 10px; }
  .iv-points { order: 3; margin-top: 10px; }
  .iv-top, .iv-foot { padding-left: 20px; padding-right: 20px; }
}
@media (max-width: 640px) {
  .iv-points { grid-template-columns: minmax(0, 1fr); }
  .iv-solo { padding: 8px 16px 48px; align-items: flex-start; }
  .iv-card--step, .iv-card--narrow { padding: 24px; }
}
</style>
