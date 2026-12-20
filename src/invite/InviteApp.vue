<script setup>
/**
 * The personal invite page (`/hi/@<handle>`), for people who commented on a
 * social post ("comment below and I'll send you the plugin / this exact
 * chain"). Light theme, "Ink + orange" (the "Crisp.fm light direction" canvas:
 * ink buttons, one orange highlight a screen — here the visitor's own handle —
 * teal for audio and links).
 *
 * Two halves, one page, so nothing is lost between them:
 *
 *   LANDING (signed out)  the greeting with their handle, the gift (its name,
 *                         faceplate and the effect page's before / after, or
 *                         what a chain holds), and the sign-up form beside it.
 *                         The gift is what the account is FOR, so every button
 *                         names it ("Get Room Denoise").
 *   ONBOARDING (signed in) STEP 2 OF 3 "What are you working on?" (the
 *                         canvas's onboarding board; kept in the account's
 *                         user metadata as `use_case`, skippable), then STEP 3
 *                         "Where should it open?" — the effect page's demo
 *                         clip, their own recording (parked for the editor,
 *                         src/platform/fileHandoff.js) or the editor with no
 *                         audio yet — and the button that opens the editor with
 *                         the gift ready (src/invite/gift.js says how).
 *
 * The page is reusable: everything but the handle comes from the invite's gift
 * (supabase/migrations/…_invites.sql), and a handle with no invite still gets
 * a greeting and an account, just no particular gift. An email confirmation
 * link returns here (the auth store's redirect is this page's path), so the
 * onboarding picks up where the sign-up left off. Imports nothing from the
 * editor.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { AUTH_ENABLED, AUTH_PROVIDERS, SUPABASE_URL, SUPABASE_KEY, API_BASE } from '../auth/config.js'
import { getSupabase } from '../auth/supabaseClient.js'
import { createAuthStore, createAccountFetcher } from '../auth/authStore.js'
import { MIN_PASSWORD } from '../auth/passwordStrength.js'
import { createInviteApi, platformLabel } from '../api/invites.js'
import { encodeShare } from '../audio/shareLink.js'
import { putHandoffFile } from '../platform/fileHandoff.js'
import { SUPPORTED_FORMATS, isSupportedFormat } from '../audio/loader.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { inviteFromPath } from './route.js'
import { describeGift, giftEditorHref, giftSharePayload } from './gift.js'
import { USE_CASES } from './onboarding.js'
import GiftPlayer from './GiftPlayer.vue'

const AUDIO = Object.fromEntries(
  Object.entries(import.meta.glob('../content/marketing/audio/*.json', { eager: true, import: 'default' }))
    .map(([path, m]) => [path.replace(/^.*\/(.+)\.json$/, '$1'), m]),
)
const PROVIDER_LABELS = { google: 'Google', apple: 'Apple', github: 'GitHub' }
const FORMATS = SUPPORTED_FORMATS.map(f => f.toUpperCase()).join(', ')

const route = inviteFromPath(window.location.pathname)
const client = AUTH_ENABLED ? getSupabase(SUPABASE_URL, SUPABASE_KEY) : null
const auth = createAuthStore({ client, fetchAccount: createAccountFetcher(API_BASE) })
auth.start()
const api = createInviteApi(client)

// ── The invite ────────────────────────────────────────────────────────────

const inviteStatus = ref(route ? 'loading' : 'none') // loading | ready | none
const invite = ref(null)
const gift = computed(() => describeGift(invite.value?.gift, { audio: AUDIO, devBuild: DEV_TUNING_PANELS }))
const handle = computed(() => route?.display ?? '')
const platform = computed(() => platformLabel(invite.value?.platform))

const giftName = computed(() => {
  if (!gift.value) return null
  return gift.value.kind === 'plugin' ? gift.value.effect.name : gift.value.title
})
const getLabel = computed(() => {
  if (!gift.value) return 'Create my free account'
  return gift.value.kind === 'plugin' ? `Get ${gift.value.effect.name}` : 'Get the chain'
})
const headlineTail = computed(() => {
  if (!gift.value) return 'you’re invited to crisp.fm.'
  if (gift.value.kind === 'plugin') return `here’s ${gift.value.effect.name}.`
  return 'here’s the exact chain.'
})
const lead = computed(() => {
  const from = platform.value ? `You asked for it in the comments on ${platform.value}. ` : 'You asked for it in the comments. '
  if (!gift.value) return 'crisp.fm is an audio editor that runs in your browser: studio effects for voice, before / after on your own recording, nothing to install.'
  const what = gift.value.blurb || (gift.value.kind === 'plugin' ? gift.value.effect.headline : `${gift.value.plugins.length} effects, in order, at the settings from the post.`)
  return `${from}${what}`
})

async function loadInvite() {
  if (!route) return
  const { invite: found } = await api.get(route.handle, route.code)
  invite.value = found
  inviteStatus.value = 'ready'
}

// ── Sign-up ───────────────────────────────────────────────────────────────

const mode = ref('signUp') // signUp | signIn | sent
const email = ref('')
const password = ref('')
const busy = ref(false)
const formError = ref('')
const resent = ref(false)

async function submit() {
  formError.value = ''
  if (mode.value === 'signUp' && password.value.length < MIN_PASSWORD) {
    formError.value = `Use at least ${MIN_PASSWORD} characters for the password.`
    return
  }
  busy.value = true
  try {
    if (mode.value === 'signUp') {
      const r = await auth.signUp(email.value.trim(), password.value)
      if (r.error) formError.value = r.error
      else if (r.needsConfirmation) mode.value = 'sent'
    } else {
      const r = await auth.signInWithPassword(email.value.trim(), password.value)
      if (r.error) formError.value = r.error
    }
  } finally {
    busy.value = false
  }
}

async function withProvider(p) {
  formError.value = ''
  const r = await auth.signInWithProvider(p)
  if (r?.error) formError.value = r.error
}

async function resend() {
  busy.value = true
  const r = await auth.resendConfirmation(email.value.trim())
  busy.value = false
  if (r.error) formError.value = r.error
  else resent.value = true
}

// ── Onboarding ────────────────────────────────────────────────────────────

const signedIn = computed(() => auth.state.status === 'signedIn')
const step = ref('work') // work | audio
const useCase = ref(null)
const audioChoice = ref(null) // demo | file | later
const file = ref(null)
const fileError = ref('')
const opening = ref(false)
let claimed = false

const userEmail = computed(() => auth.user.value?.email ?? '')

watch(signedIn, (now) => {
  if (!now) return
  const saved = auth.user.value?.user_metadata?.use_case
  if (USE_CASES.some(u => u.id === saved)) useCase.value = saved
  claimInvite()
}, { immediate: true })

watch(gift, (g) => {
  // Not before the invite has loaded: the demo clip is the default when there is one.
  if (audioChoice.value || inviteStatus.value === 'loading') return
  audioChoice.value = g?.sample ? 'demo' : 'file'
}, { immediate: true })

/** Best effort: who signed up from which invite. Never blocks the gift. */
async function claimInvite() {
  if (claimed || !route || !signedIn.value) return
  claimed = true
  const { invite: found } = await api.claim(route.handle, route.code)
  if (found) invite.value = found
}

async function continueFromWork() {
  step.value = 'audio'
  if (useCase.value && client) {
    // Kept with the account for later (which effects to show first); a
    // failure here costs nothing the visitor can see.
    client.auth.updateUser({ data: { use_case: useCase.value } }).catch(() => {})
  }
}

function chooseFile(f) {
  if (!f) return
  if (!isSupportedFormat(f)) {
    fileError.value = `${f.name} is not a format the editor opens. Use ${FORMATS}.`
    return
  }
  fileError.value = ''
  file.value = f
  audioChoice.value = 'file'
}
function onChosen(e) {
  chooseFile(e.target.files?.[0])
  e.target.value = ''
}
const dragging = ref(false)
function onDrop(e) {
  dragging.value = false
  chooseFile(e.dataTransfer?.files?.[0])
}

const openLabel = computed(() => {
  if (!gift.value) return 'Open crisp.fm'
  return gift.value.kind === 'plugin' ? `Open ${gift.value.effect.name}` : 'Open the chain'
})
const canOpen = computed(() => audioChoice.value !== 'file' || !!file.value)

async function openEditor() {
  if (!canOpen.value || opening.value) return
  opening.value = true
  try {
    let handoffKey = null
    if (audioChoice.value === 'file' && file.value) {
      try { handoffKey = await putHandoffFile(file.value) } catch (err) { console.warn('Could not hand the file over:', err) }
    }
    const payload = giftSharePayload(invite.value?.gift)
    let shareCode = null
    if (payload) {
      try { shareCode = await encodeShare(payload) } catch (err) { console.warn('Could not encode the chain:', err) }
    }
    window.location.href = giftEditorHref(gift.value, audioChoice.value, { handoffKey, shareCode })
  } finally {
    opening.value = false
  }
}

const stepNumber = computed(() => (step.value === 'work' ? 2 : 3))

onMounted(loadInvite)
</script>

<template>
  <div class="iv">
    <header class="iv-top">
      <a href="/" class="iv-logo" aria-label="crisp.fm"><img src="/crisp-fm-logo-ink.svg" alt="crisp.fm" /></a>
      <template v-if="!signedIn && auth.state.status !== 'disabled'">
        <button v-if="mode !== 'signIn'" type="button" class="iv-toplink" @click="mode = 'signIn'; formError = ''">Log in</button>
        <button v-else type="button" class="iv-toplink" @click="mode = 'signUp'; formError = ''">Create an account</button>
      </template>
      <a v-else-if="signedIn" href="/" class="iv-toplink">Skip for now</a>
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

    <!-- ── Onboarding (signed in) ──────────────────────────────────────── -->
    <main v-else-if="signedIn" class="iv-solo">
      <div class="iv-card iv-card--step">
        <div class="iv-progress">
          <div class="iv-bars" aria-hidden="true">
            <span class="on"></span><span class="on"></span><span :class="{ on: stepNumber === 3 }"></span>
          </div>
          <span class="iv-steplabel">Step {{ stepNumber }} of 3</span>
          <span v-if="giftName" class="iv-giftchip"><span class="iv-dot" aria-hidden="true"></span>{{ giftName }} is yours</span>
        </div>

        <template v-if="step === 'work'">
          <div class="iv-stephead">
            <h1 class="iv-h2">What are you working on?</h1>
            <p class="iv-sub">We’ll open the effects that suit it first. You can change this later.</p>
          </div>
          <div class="iv-tiles">
            <button
              v-for="u in USE_CASES" :key="u.id" type="button" class="iv-tile"
              :aria-pressed="String(useCase === u.id)" @click="useCase = u.id"
            >
              <span class="iv-tile-title">{{ u.title }}</span>
              <span class="iv-tile-text">{{ u.text }}</span>
            </button>
          </div>
          <div class="iv-stepfoot">
            <button type="button" class="iv-textbtn" @click="useCase = null; step = 'audio'">Skip</button>
            <button type="button" class="iv-btn" @click="continueFromWork">Continue</button>
          </div>
        </template>

        <template v-else>
          <div class="iv-stephead">
            <h1 class="iv-h2">{{ gift ? `Where should ${gift.kind === 'plugin' ? gift.effect.name : 'the chain'} open?` : 'Where should we start?' }}</h1>
            <p class="iv-sub">{{ gift?.kind === 'chain' ? 'It opens in the chain window, every effect at the settings from the post.' : 'It opens in the editor in your browser. Turn it on and off to hear the difference.' }}</p>
          </div>
          <div class="iv-tiles">
            <button v-if="gift?.sample" type="button" class="iv-tile" :aria-pressed="String(audioChoice === 'demo')" @click="audioChoice = 'demo'">
              <span class="iv-tile-title">On a demo clip</span>
              <span class="iv-tile-text">{{ gift.sample.title }}, ready to play</span>
            </button>
            <label
              class="iv-tile iv-drop" :class="{ 'iv-drop--over': dragging }" :aria-pressed="String(audioChoice === 'file')"
              @click="audioChoice = 'file'" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop"
            >
              <span class="iv-tile-title">On my own recording</span>
              <span class="iv-tile-text">{{ file ? file.name : 'Drop an audio file here, or click to choose one. It stays on your device.' }}</span>
              <input type="file" class="iv-file" aria-label="Choose an audio file" :accept="SUPPORTED_FORMATS.map(f => `.${f}`).join(',')" @change="onChosen" />
            </label>
            <button type="button" class="iv-tile" :aria-pressed="String(audioChoice === 'later')" @click="audioChoice = 'later'">
              <span class="iv-tile-title">I’ll choose a file there</span>
              <span class="iv-tile-text">Open the editor with it ready</span>
            </button>
          </div>
          <p v-if="fileError" class="iv-error" role="alert">{{ fileError }}</p>
          <div class="iv-stepfoot">
            <button type="button" class="iv-textbtn" @click="step = 'work'">Back</button>
            <button type="button" class="iv-btn" :disabled="!canOpen || opening" @click="openEditor">
              {{ opening ? 'Opening…' : openLabel }}
            </button>
          </div>
        </template>

        <p class="iv-who">Signed in as {{ userEmail }} · <button type="button" class="iv-textbtn iv-textbtn--small" @click="auth.signOut()">Not you?</button></p>
      </div>
    </main>

    <!-- ── Landing (signed out) ────────────────────────────────────────── -->
    <main v-else class="iv-landing">
      <section class="iv-pitch">
        <p class="iv-crumb">A gift for <span class="iv-hi">{{ handle }}</span></p>
        <h1 class="iv-h1"><span class="iv-hi">{{ handle }}</span>, {{ headlineTail }}</h1>
        <p class="iv-lead">{{ lead }}</p>
        <!-- One column (phones): the form is below the gift, so say where. -->
        <a v-if="auth.state.status !== 'disabled'" href="#signup" class="iv-btn iv-jump">{{ getLabel }}</a>

        <div v-if="inviteStatus === 'loading'" class="iv-card iv-gift iv-gift--loading" aria-busy="true">Finding your gift…</div>
        <article v-else-if="gift" class="iv-card iv-gift">
          <div class="iv-gift-head">
            <span class="iv-tag">{{ gift.kind === 'plugin' ? 'Plugin' : 'Plugin chain' }}</span>
            <h2 class="iv-gift-title">{{ gift.kind === 'plugin' ? gift.effect.name : gift.title }}</h2>
            <p v-if="gift.kind === 'plugin' && gift.effect.eyebrow" class="iv-gift-sub">{{ gift.effect.eyebrow }}</p>
          </div>
          <img v-if="gift.kind === 'plugin'" class="iv-face" :src="gift.effect.face" :alt="`${gift.effect.name}’s controls`" loading="eager" />
          <ol v-else class="iv-chain">
            <li v-for="(p, i) in gift.plugins" :key="i"><span class="iv-chain-n">{{ String(i + 1).padStart(2, '0') }}</span>{{ p }}</li>
          </ol>
          <GiftPlayer v-if="gift.sample" :sample="gift.sample" :effect-name="gift.effect.name" />
          <a v-if="gift.kind === 'plugin'" :href="gift.effect.href" class="iv-more" target="_blank" rel="noopener">More about {{ gift.effect.name }}</a>
        </article>

        <ul class="iv-points">
          <li><span class="iv-n">01</span><span><strong>Runs in your browser.</strong> Nothing to download or install.</span></li>
          <li><span class="iv-n">02</span><span><strong>Free account.</strong> No card needed.</span></li>
          <li><span class="iv-n">03</span><span><strong>Hear it on your own audio.</strong> Before and after, one click apart.</span></li>
        </ul>
      </section>

      <aside id="signup" class="iv-card iv-signup" aria-labelledby="signup-title">
        <!-- Accounts are not configured in this build: go straight to the editor. -->
        <template v-if="auth.state.status === 'disabled'">
          <h2 id="signup-title" class="iv-h2">Your gift is ready</h2>
          <p class="iv-sub">Open it in the editor.</p>
          <a class="iv-btn iv-btn--wide" :href="giftEditorHref(gift, 'later')">{{ gift ? `Open ${giftName}` : 'Open crisp.fm' }}</a>
        </template>

        <template v-else-if="mode === 'sent'">
          <h2 id="signup-title" class="iv-h2">Check your inbox</h2>
          <p class="iv-sub">We sent a link to <strong>{{ email }}</strong>. Open it on this device and {{ giftName ? `${giftName} will be waiting` : 'you’ll land back here' }}.</p>
          <button type="button" class="iv-btn iv-btn--ghost iv-btn--wide" :disabled="busy || resent" @click="resend">{{ resent ? 'Sent again' : 'Send it again' }}</button>
          <button type="button" class="iv-textbtn" @click="mode = 'signUp'; resent = false">Use a different email</button>
          <p v-if="formError" class="iv-error" role="alert">{{ formError }}</p>
        </template>

        <template v-else>
          <h2 id="signup-title" class="iv-h2">{{ mode === 'signUp' ? 'Create a free account' : 'Log in' }}</h2>
          <p class="iv-sub">{{ giftName ? `${giftName} opens right after.` : 'You’ll be in the editor right after.' }}{{ mode === 'signUp' ? ' No card needed.' : '' }}</p>

          <div v-if="AUTH_PROVIDERS.length" class="iv-providers">
            <button v-for="p in AUTH_PROVIDERS" :key="p" type="button" class="iv-btn iv-btn--ghost iv-btn--wide" @click="withProvider(p)">
              Continue with {{ PROVIDER_LABELS[p] }}
            </button>
            <div class="iv-or" aria-hidden="true"><span>or</span></div>
          </div>

          <form class="iv-form" @submit.prevent="submit">
            <label class="iv-field">
              <span>Email</span>
              <input v-model="email" type="email" required :autocomplete="mode === 'signIn' ? 'username' : 'email'" placeholder="you@example.com" />
            </label>
            <label class="iv-field">
              <span>Password</span>
              <input v-model="password" type="password" required :minlength="mode === 'signUp' ? MIN_PASSWORD : undefined" :autocomplete="mode === 'signIn' ? 'current-password' : 'new-password'" :placeholder="mode === 'signUp' ? `At least ${MIN_PASSWORD} characters` : ''" />
            </label>
            <p v-if="formError" class="iv-error" role="alert">{{ formError }}</p>
            <button type="submit" class="iv-btn iv-btn--wide" :disabled="busy || auth.state.status === 'loading'">
              {{ busy ? 'One moment…' : mode === 'signUp' ? getLabel : 'Log in' }}
            </button>
          </form>

          <p v-if="mode === 'signUp'" class="iv-legal">
            By creating an account you agree to the <a href="/terms/" target="_blank" rel="noopener">Terms of Service</a> and <a href="/privacy/" target="_blank" rel="noopener">Privacy Policy</a>.
          </p>
          <p class="iv-switch">
            <template v-if="mode === 'signUp'">Already have an account? <button type="button" class="iv-textbtn" @click="mode = 'signIn'; formError = ''">Log in</button></template>
            <template v-else>New to crisp.fm? <button type="button" class="iv-textbtn" @click="mode = 'signUp'; formError = ''">Create a free account</button></template>
          </p>
        </template>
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
.iv-jump { display: none; align-self: flex-start; }
.iv-h1 { margin: 0; font-size: clamp(36px, 5vw, 56px); line-height: 1; font-weight: 800; letter-spacing: -.045em; color: var(--iv-ink); overflow-wrap: anywhere; }
.iv-h1--sm { font-size: 32px; }
.iv-h2 { margin: 0; font-size: clamp(26px, 3vw, 32px); line-height: 1.05; font-weight: 800; letter-spacing: -.04em; color: var(--iv-ink); }
.iv-lead { margin: 0; font-size: 18px; line-height: 1.55; color: var(--iv-soft); max-width: 600px; }
.iv-sub { margin: 0; font-size: 16px; line-height: 1.5; color: var(--iv-soft); }
.iv-mono { font-family: var(--iv-mono); font-size: .9em; }

.iv-btn {
  display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 22px; box-sizing: border-box;
  border: 0; border-radius: 8px; background: var(--iv-ink); color: #fff; cursor: pointer;
  font: 700 15px Inter, system-ui, sans-serif; text-decoration: none;
}
.iv-btn:hover { background: #2a3038; color: #fff; }
.iv-btn:disabled { opacity: .45; cursor: default; }
.iv-btn--wide { width: 100%; }
.iv-btn--ghost { background: #fff; color: var(--iv-ink); box-shadow: inset 0 0 0 1px rgba(20,23,27,.2); }
.iv-btn--ghost:hover { background: var(--iv-ground); color: var(--iv-ink); }
.iv-btn:focus-visible, .iv-textbtn:focus-visible, .iv-tile:focus-visible, .iv-toplink:focus-visible, .iv-field input:focus-visible { outline: 2px solid var(--iv-link); outline-offset: 2px; }
.iv-textbtn { border: 0; background: none; padding: 10px 0; cursor: pointer; font: 600 15px Inter, system-ui, sans-serif; color: var(--iv-soft); }
.iv-textbtn:hover { color: var(--iv-ink); }
.iv-textbtn--small { font-size: inherit; padding: 0; color: var(--iv-link); }
.iv-error { margin: 0; font-size: 14px; line-height: 1.45; color: #a3271d; }

/* ── Landing ── */
.iv-landing {
  flex: 1; width: 100%; max-width: 1200px; margin: 0 auto; box-sizing: border-box; padding: 32px 40px 72px;
  display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 48px; align-items: start;
}
.iv-pitch { display: flex; flex-direction: column; gap: 22px; min-width: 0; }
.iv-gift { padding: 24px; display: flex; flex-direction: column; gap: 18px; }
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
.iv-more { font-size: 14px; font-weight: 600; align-self: flex-start; }
.iv-points { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.iv-points li { display: flex; flex-direction: column; gap: 6px; font-size: 14px; line-height: 1.45; color: var(--iv-soft); }
.iv-points strong { color: var(--iv-ink); }
.iv-n { font: 500 12px var(--iv-mono); color: var(--iv-muted); }

.iv-signup { position: sticky; top: 24px; padding: 32px; display: flex; flex-direction: column; gap: 18px; }
.iv-providers { display: flex; flex-direction: column; gap: 10px; }
.iv-or { display: flex; align-items: center; gap: 12px; font: 500 12px var(--iv-mono); text-transform: uppercase; letter-spacing: .1em; color: var(--iv-muted); }
.iv-or::before, .iv-or::after { content: ''; flex: 1; height: 1px; background: var(--iv-line); }
.iv-form { display: flex; flex-direction: column; gap: 14px; }
.iv-field { display: flex; flex-direction: column; gap: 6px; font-size: 14px; font-weight: 600; color: var(--iv-ink); }
.iv-field input {
  height: 46px; padding: 0 14px; border-radius: 8px; border: 1px solid rgba(20,23,27,.2); background: #fff;
  font: 400 16px Inter, system-ui, sans-serif; color: var(--iv-ink);
}
.iv-field input::placeholder { color: #8a939c; }
.iv-legal { margin: 0; font-size: 12.5px; line-height: 1.5; color: var(--iv-muted); }
.iv-switch { margin: 0; font-size: 14px; color: var(--iv-soft); }
.iv-switch .iv-textbtn { padding: 0; font-size: 14px; color: var(--iv-link); }

/* ── Onboarding ── */
.iv-solo { flex: 1; display: flex; align-items: center; justify-content: center; padding: 24px 40px 72px; }
.iv-card--narrow { width: min(560px, 100%); padding: 40px; display: flex; flex-direction: column; gap: 18px; align-items: flex-start; }
.iv-card--step { width: min(680px, 100%); padding: 40px; display: flex; flex-direction: column; gap: 24px; }
.iv-progress { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.iv-bars { display: flex; gap: 6px; }
.iv-bars span { width: 28px; height: 4px; border-radius: 2px; background: var(--iv-chip); }
.iv-bars span.on { background: var(--iv-highlight); }
.iv-steplabel { font: 500 12px var(--iv-mono); letter-spacing: .1em; text-transform: uppercase; color: var(--iv-muted); }
.iv-giftchip { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--iv-ink); }
.iv-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--iv-highlight); }
.iv-stephead { display: flex; flex-direction: column; gap: 10px; }
.iv-tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.iv-tile {
  position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; text-align: left;
  min-height: 92px; padding: 18px; margin: 1px; border-radius: 12px; box-sizing: border-box;
  border: 1px solid rgba(20,23,27,.14); background: #fff; cursor: pointer; font-family: Inter, system-ui, sans-serif;
}
.iv-tile:hover { border-color: rgba(20,23,27,.3); }
.iv-tile[aria-pressed="true"] { margin: 0; border: 2px solid var(--iv-highlight); background: rgba(184,74,20,.06); }
.iv-tile-title { font-size: 16px; font-weight: 700; color: var(--iv-ink); }
.iv-tile-text { font-size: 13px; line-height: 1.45; color: var(--iv-muted); overflow-wrap: anywhere; }
.iv-drop--over { border-style: dashed; border-color: var(--iv-highlight); }
.iv-file { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.iv-drop:focus-within { outline: 2px solid var(--iv-link); outline-offset: 2px; }
.iv-stepfoot { display: flex; justify-content: space-between; align-items: center; padding-top: 4px; }
.iv-who { margin: 0; padding-top: 16px; border-top: 1px solid var(--iv-line); font-size: 13px; color: var(--iv-muted); }

.iv-foot {
  display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 20px 40px; border-top: 1px solid var(--iv-line);
  font-size: 13px; color: var(--iv-muted);
}
.iv-foot nav { display: flex; gap: 18px; }
.iv-foot a { color: var(--iv-muted); text-decoration: none; }
.iv-foot a:hover { color: var(--iv-ink); }

@media (max-width: 960px) {
  /* One column: greeting, gift, then the form, with the selling points last —
     most visitors arrive on a phone from a social app, and the form must not
     sit under them. */
  .iv-landing { display: flex; flex-direction: column; gap: 22px; padding: 16px 20px 56px; }
  .iv-pitch { display: contents; }
  .iv-signup { position: static; padding: 24px; margin-top: 6px; }
  .iv-points { order: 1; margin-top: 10px; }
  .iv-jump { display: inline-flex; }
  .iv-signup { scroll-margin-top: 16px; }
  .iv-top, .iv-foot { padding-left: 20px; padding-right: 20px; }
}
@media (max-width: 640px) {
  .iv-points { grid-template-columns: minmax(0, 1fr); }
  .iv-tiles { grid-template-columns: minmax(0, 1fr); }
  .iv-solo { padding: 8px 16px 48px; align-items: flex-start; }
  .iv-card--step, .iv-card--narrow { padding: 24px; }
  .iv-giftchip { margin-left: 0; width: 100%; }
}
</style>
