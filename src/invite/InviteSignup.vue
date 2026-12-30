<script setup>
/**
 * The invite page's account form: the editor's AuthDialog (design 2c) — its
 * usability, on the light "Ink + orange" theme. What it keeps, and must keep
 * in step with AuthDialog.vue:
 *   - Create account / Log in one tab apart (a slim segmented pill), the email
 *     typed so far kept across the switch.
 *   - PROGRESSIVE: the email alone with "Continue", then the password (Show /
 *     Hide, the live strength meter on a new password, "Forgot password?").
 *   - OR, then the OAuth providers (Google with its mark) and "Email me a
 *     login link" (one field and "Send link →", "← Use a password instead").
 *   - Every known failure carries its way out (Log in instead / Resend the
 *     confirmation link / Email me a login link instead).
 *   - After an email has gone: "Check <address>", Resend after a 30 s
 *     cooldown, Use a different email.
 *   - Reset (send a reset link) and recovery (set a new password, when a reset
 *     link lands back on this page).
 *
 * The auth store is the page's own (`createAuthStore`), passed in; its
 * redirect is this page's path, so every emailed link comes back here.
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { AUTH_PROVIDERS } from '../auth/config.js'
import { MIN_PASSWORD, passwordStrength } from '../auth/passwordStrength.js'

const props = defineProps({
  auth: { type: Object, required: true },
  /** The final sign-up button ("Get Room Denoise"). */
  getLabel: { type: String, default: 'Create account' },
  /** The line under the heading on sign-up. */
  subtitle: { type: String, default: '' },
  /** 'signUp' | 'signIn' | 'reset' | 'recovery' to start in. */
  initialMode: { type: String, default: 'signUp' },
})
const emit = defineEmits(['done'])

const PROVIDER_LABELS = { google: 'Google', apple: 'Apple', github: 'GitHub' }
// The meter's colours for a light ground (the dialog's are for a dark one).
const METER = ['rgba(20,23,27,.1)', '#c0392b', '#b07d12', '#2a8f99', '#0b6b78']
const RESEND_COOLDOWN_S = 30

const mode = ref(props.initialMode)
const view = ref('pw') // pw | link
const step = ref('email') // email | password
const email = ref('')
const password = ref('')
const showPassword = ref(false)
const busy = ref(false)
const error = ref(null)
const errorKind = ref(null)
const sent = ref(null) // { kind: confirm | magic | reset, addr }
const resendIn = ref(0)
const resentNote = ref('')
const emailInput = ref(null)
const passwordInput = ref(null)
const linkInput = ref(null)

const isAccountMode = computed(() => mode.value === 'signIn' || mode.value === 'signUp')
const needsEmail = computed(() => mode.value !== 'recovery')
const atEmailStep = computed(() => isAccountMode.value && step.value === 'email')
const askPassword = computed(() => (isAccountMode.value || mode.value === 'recovery') && !atEmailStep.value)
const newPassword = computed(() => mode.value === 'signUp' || mode.value === 'recovery')
const strength = computed(() => passwordStrength(password.value))

const heading = computed(() => ({
  signUp: 'Create a free account',
  signIn: 'Welcome back',
  reset: 'Reset your password',
  recovery: 'Set a new password',
}[mode.value]))
const sub = computed(() => ({
  signUp: props.subtitle,
  signIn: 'Log in and your gift opens right after.',
  reset: 'We’ll email you a link to set a new one.',
  recovery: `At least ${MIN_PASSWORD} characters.`,
}[mode.value]))

const submitLabel = computed(() => {
  if (busy.value) return mode.value === 'signUp' ? 'Creating account…' : 'Working…'
  if (atEmailStep.value) return 'Continue'
  return { signUp: props.getLabel, signIn: 'Log in', reset: 'Send reset link', recovery: 'Set password' }[mode.value]
})

watch(mode, (m, prev) => {
  clearError()
  sent.value = null
  if (m !== prev) {
    password.value = ''
    showPassword.value = false
    step.value = 'email'
    if (!isAccountMode.value) view.value = 'pw'
  }
})

// The email link that opened this page failed: the login form, saying why.
watch(() => props.auth.state.linkProblem, async (problem) => {
  if (!problem) return
  props.auth.state.linkProblem = null
  setMode('signIn')
  await nextTick() // the mode's own watcher clears the error
  error.value = problem
}, { immediate: true })

function clearError() {
  error.value = null
  errorKind.value = null
}
function fail(r) {
  error.value = r.error
  errorKind.value = r.errorKind ?? null
}
function setMode(m) { mode.value = m }
function setView(v) {
  view.value = v
  clearError()
  nextTick(() => (v === 'link' ? linkInput : emailInput).value?.focus())
}
const validEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())

async function submit() {
  clearError()
  if (needsEmail.value && !validEmail(email.value)) {
    error.value = 'Enter a valid email address.'
    emailInput.value?.focus()
    return
  }
  if (atEmailStep.value) {
    step.value = 'password'
    await nextTick()
    passwordInput.value?.focus()
    return
  }
  if (newPassword.value && password.value.length < MIN_PASSWORD) {
    error.value = `Use at least ${MIN_PASSWORD} characters.`
    passwordInput.value?.focus()
    return
  }
  if (mode.value === 'signIn' && !password.value) {
    error.value = 'Enter your password.'
    passwordInput.value?.focus()
    return
  }
  busy.value = true
  try {
    const addr = email.value.trim()
    const a = props.auth
    if (mode.value === 'signIn') {
      const r = await a.signInWithPassword(addr, password.value)
      if (r.error) fail(r)
    } else if (mode.value === 'signUp') {
      const r = await a.signUp(addr, password.value)
      if (r.error) fail(r)
      else if (r.needsConfirmation) showSent('confirm', addr)
    } else if (mode.value === 'reset') {
      const r = await a.sendPasswordReset(addr)
      if (r.error) fail(r)
      else showSent('reset', addr)
    } else if (mode.value === 'recovery') {
      const r = await a.updatePassword(password.value)
      if (r.error) fail(r)
      else emit('done')
    }
  } finally {
    busy.value = false
  }
}

async function magicLink() {
  clearError()
  if (!validEmail(email.value)) {
    error.value = 'Enter your email address — we’ll send the link there.'
    ;(view.value === 'link' ? linkInput : emailInput).value?.focus()
    return
  }
  busy.value = true
  try {
    const addr = email.value.trim()
    const r = await props.auth.sendMagicLink(addr)
    if (r.error) fail(r)
    else showSent('magic', addr)
  } finally {
    busy.value = false
  }
}

async function provider(p) {
  clearError()
  const r = await props.auth.signInWithProvider(p)
  if (r?.error) fail(r)
}

// ── After the email has gone ──────────────────────────────────────────────

let cooldownTimer = null
function startCooldown() {
  resendIn.value = RESEND_COOLDOWN_S
  clearInterval(cooldownTimer)
  cooldownTimer = setInterval(() => {
    resendIn.value = Math.max(0, resendIn.value - 1)
    if (resendIn.value === 0) clearInterval(cooldownTimer)
  }, 1000)
}
onUnmounted(() => clearInterval(cooldownTimer))

function showSent(kind, addr) {
  sent.value = { kind, addr }
  resentNote.value = ''
  startCooldown()
}

const sentBody = computed(() => ({
  confirm: 'Click the link to confirm your account. Open it on this device and your gift will be waiting.',
  magic: 'Click the link to log in. Open it on this device and your gift will be waiting.',
  reset: 'If there’s an account for this address, a reset link is on its way.',
}[sent.value?.kind] ?? ''))

async function resend() {
  if (resendIn.value > 0 || busy.value || !sent.value) return
  busy.value = true
  clearError()
  try {
    const { kind, addr } = sent.value
    const a = props.auth
    const r = kind === 'confirm' ? await a.resendConfirmation(addr)
      : kind === 'magic' ? await a.sendMagicLink(addr)
        : await a.sendPasswordReset(addr)
    if (r.error) fail(r)
    else {
      resentNote.value = 'Sent again — check spam if it’s not there in a minute.'
      startCooldown()
    }
  } finally {
    busy.value = false
  }
}

function useDifferentEmail() {
  const wasLink = sent.value?.kind === 'magic'
  sent.value = null
  clearError()
  if (wasLink) view.value = 'link'
  else if (isAccountMode.value) {
    step.value = 'email'
    password.value = ''
  }
}

/** From the "already registered" error: same email, password kept, log in. */
async function signInInstead() {
  const pw = password.value
  setMode('signIn')
  await nextTick()
  step.value = 'password'
  password.value = pw
  await nextTick()
  passwordInput.value?.focus()
}

async function resendFromError() {
  const addr = email.value.trim()
  if (!validEmail(addr)) return
  busy.value = true
  try {
    const r = await props.auth.resendConfirmation(addr)
    if (r.error) fail(r)
    else showSent('confirm', addr)
  } finally {
    busy.value = false
  }
}

defineExpose({ setMode })
</script>

<template>
  <div class="su">
    <!-- ── Sent ──────────────────────────────────────────────────────── -->
    <template v-if="sent">
      <h2 id="signup-title" class="su-h">Check your inbox</h2>
      <div class="su-sent" role="status">
        <span class="su-sent-dot" aria-hidden="true"></span>
        <div class="su-sent-text">
          <strong>Check {{ sent.addr }}</strong>
          <span>{{ sentBody }}</span>
        </div>
      </div>
      <div v-if="error" class="su-error" role="alert"><span>{{ error }}</span></div>
      <div class="su-row">
        <button type="button" class="su-link" :disabled="resendIn > 0 || busy" @click="resend">{{ resendIn > 0 ? `Resend in ${resendIn}s` : 'Resend link' }}</button>
        <button type="button" class="su-link su-link--dim" @click="useDifferentEmail">Use a different email</button>
      </div>
      <p v-if="resentNote" class="su-note" role="status">{{ resentNote }}</p>
    </template>

    <!-- ── Passwordless ──────────────────────────────────────────────── -->
    <form v-else-if="isAccountMode && view === 'link'" class="su-form" novalidate @submit.prevent="magicLink">
      <div class="su-head">
        <h2 id="signup-title" class="su-h">{{ mode === 'signUp' ? 'Go password free' : 'Log in without a password' }}</h2>
        <p class="su-sub">Enter your email and we’ll send a link that {{ mode === 'signUp' ? 'creates your account and logs you in' : 'logs you in' }}.</p>
      </div>
      <div class="su-combo">
        <input ref="linkInput" v-model="email" type="email" autocomplete="email" inputmode="email" placeholder="you@example.com" aria-label="Email" :disabled="busy" @input="error && clearError()" />
        <button type="submit" class="su-combo-btn" :disabled="busy">
          <span v-if="busy" class="su-spinner" aria-hidden="true"></span>
          <template v-else>Send link →</template>
        </button>
      </div>
      <div v-if="error" class="su-error" role="alert"><span>{{ error }}</span></div>
      <button type="button" class="su-link su-self-start" @click="setView('pw')">← Use a password instead</button>
      <p v-if="mode === 'signUp'" class="su-switch">Already have an account? <button type="button" class="su-link" @click="setMode('signIn')">Log in</button></p>
      <p v-else class="su-switch">New here? <button type="button" class="su-link" @click="setMode('signUp')">Create a free account</button></p>
      <p v-if="mode === 'signUp'" class="su-legal">By creating an account you agree to the <a href="/terms/" target="_blank" rel="noopener">Terms of Service</a> and <a href="/privacy/" target="_blank" rel="noopener">Privacy Policy</a>.</p>
    </form>

    <!-- ── Email + password (and reset / recovery) ───────────────────── -->
    <form v-else class="su-form" novalidate @submit.prevent="submit">
      <div class="su-head">
        <h2 id="signup-title" class="su-h">{{ heading }}</h2>
        <p v-if="sub" class="su-sub">{{ sub }}</p>
      </div>

      <!-- Invitees arrive from a social app on a phone, mostly already signed in
           to Google: one tap first, email below (the editor's dialog puts
           email first). -->
      <template v-if="isAccountMode && AUTH_PROVIDERS.length">
        <div class="su-alt">
          <button v-for="p in AUTH_PROVIDERS" :key="p" type="button" class="su-btn su-btn--provider" :disabled="busy" @click="provider(p)">
            <svg v-if="p === 'google'" viewBox="0 0 24 24" class="su-ico" aria-hidden="true">
              <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/>
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/>
              <path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/>
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/>
            </svg>
            <svg v-else-if="p === 'apple'" viewBox="0 0 24 24" class="su-ico" fill="currentColor" aria-hidden="true">
              <path d="M16.37 12.6c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.77-3.32-1.8-1.41-.14-2.76.83-3.47.83-.72 0-1.82-.81-2.99-.79-1.54.02-2.96.9-3.75 2.27-1.6 2.78-.41 6.89 1.15 9.14.76 1.1 1.67 2.34 2.86 2.3 1.15-.05 1.58-.74 2.97-.74 1.38 0 1.77.74 2.98.72 1.23-.02 2.01-1.12 2.77-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.39-.92-2.41-3.66zM14.1 5.86c.63-.77 1.06-1.83.94-2.89-.91.04-2.01.61-2.66 1.37-.58.67-1.09 1.76-.96 2.8 1.02.08 2.05-.52 2.68-1.28z"/>
            </svg>
            <svg v-else-if="p === 'github'" viewBox="0 0 24 24" class="su-ico" fill="currentColor" aria-hidden="true">
              <path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2 0 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2 0-.4-.5-1.6.2-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.6.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3"/>
            </svg>
            Continue with {{ PROVIDER_LABELS[p] }}
          </button>
        </div>
        <div class="su-or" aria-hidden="true"><span>or use email</span></div>
      </template>

      <label v-if="needsEmail" class="su-field">
        <span class="su-label">Email</span>
        <input ref="emailInput" v-model="email" class="su-input" type="email" :autocomplete="mode === 'signIn' ? 'username' : 'email'" inputmode="email" placeholder="you@example.com" :disabled="busy" @input="error && clearError()" />
      </label>

      <label v-if="askPassword" class="su-field" :class="{ 'su-step-in': isAccountMode }">
        <span class="su-label su-label--row">
          {{ mode === 'recovery' ? 'New password' : 'Password' }}
          <button v-if="mode === 'signIn'" type="button" class="su-link su-push" @click="setMode('reset')">Forgot password?</button>
        </span>
        <span class="su-pw">
          <input
            ref="passwordInput" v-model="password" class="su-input" :type="showPassword ? 'text' : 'password'"
            :autocomplete="mode === 'signIn' ? 'current-password' : 'new-password'" :placeholder="newPassword ? 'Type to see strength' : ''"
            :disabled="busy" @input="error && clearError()"
          />
          <button type="button" class="su-reveal" :aria-pressed="String(showPassword)" :aria-label="showPassword ? 'Hide password' : 'Show password'" @click="showPassword = !showPassword">{{ showPassword ? 'Hide' : 'Show' }}</button>
        </span>
        <template v-if="newPassword">
          <span class="su-meter" aria-hidden="true">
            <span v-for="i in 4" :key="i" :style="{ background: i <= strength.score ? METER[strength.score] : METER[0] }"></span>
          </span>
          <span class="su-hint" :class="{ 'su-hint--weak': strength.score > 0 && strength.weak }" aria-live="polite">{{ strength.hint }}</span>
        </template>
      </label>

      <!-- Every known failure offers its own way out. -->
      <div v-if="error" class="su-error" role="alert">
        <span>{{ error }}</span>
        <button v-if="errorKind === 'exists'" type="button" class="su-link" @click="signInInstead">Log in instead</button>
        <button v-else-if="errorKind === 'unconfirmed'" type="button" class="su-link" :disabled="busy" @click="resendFromError">Resend the confirmation link</button>
        <button v-else-if="errorKind === 'credentials'" type="button" class="su-link" :disabled="busy" @click="magicLink">Email me a login link instead</button>
      </div>

      <button type="submit" class="su-btn su-btn--primary" :disabled="busy">
        <span v-if="busy" class="su-spinner su-spinner--light" aria-hidden="true"></span>
        {{ submitLabel }}
      </button>

      <template v-if="isAccountMode">
        <button type="button" class="su-link su-self-start" :disabled="busy" @click="setView('link')">Email me a login link instead</button>
        <p v-if="mode === 'signUp'" class="su-switch">Already have an account? <button type="button" class="su-link" @click="setMode('signIn')">Log in</button></p>
        <p v-else class="su-switch">New here? <button type="button" class="su-link" @click="setMode('signUp')">Create a free account</button></p>
      </template>


      <p v-if="mode === 'reset'" class="su-switch">Remembered it? <button type="button" class="su-link" @click="setMode('signIn')">Back to log in</button></p>

      <p v-if="mode === 'signUp'" class="su-legal">By creating an account you agree to the <a href="/terms/" target="_blank" rel="noopener">Terms of Service</a> and <a href="/privacy/" target="_blank" rel="noopener">Privacy Policy</a>.</p>
    </form>
  </div>
</template>

<style scoped>
.su { display: flex; flex-direction: column; gap: 20px; font-family: Inter, system-ui, sans-serif; }
.su-form { display: flex; flex-direction: column; gap: 18px; }
.su-head { display: flex; flex-direction: column; gap: 8px; }
.su-h { margin: 0; font-size: clamp(24px, 2.6vw, 28px); line-height: 1.1; font-weight: 800; letter-spacing: -.035em; color: var(--iv-ink); }
.su-sub { margin: 0; font-size: 15px; line-height: 1.5; color: var(--iv-soft); }


.su-field { display: flex; flex-direction: column; gap: 6px; }
.su-label { font-size: 13px; font-weight: 600; color: var(--iv-ink); }
.su-label--row { display: flex; align-items: center; }
.su-push { margin-left: auto; }
.su-input {
  width: 100%; height: 46px; padding: 0 14px; box-sizing: border-box; border-radius: 10px;
  border: 1px solid rgba(20,23,27,.2); background: #fff; color: var(--iv-ink);
  font: 400 16px Inter, system-ui, sans-serif; outline: none; transition: border-color .15s, box-shadow .15s;
}
.su-input::placeholder, .su-combo input::placeholder { color: #8a939c; }
.su-input:focus { border-color: var(--iv-link); box-shadow: 0 0 0 3px rgba(11,107,120,.14); }
.su-pw { position: relative; display: flex; }
.su-pw .su-input { padding-right: 64px; }
.su-reveal { position: absolute; right: 7px; top: 8px; height: 30px; padding: 0 10px; border: 0; border-radius: 7px; background: none; cursor: pointer; font: 700 12.5px Inter, system-ui, sans-serif; color: var(--iv-muted); }
.su-reveal:hover { color: var(--iv-ink); background: var(--iv-ground); }
.su-meter { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin-top: 2px; }
.su-meter > span { height: 4px; border-radius: 2px; transition: background .2s; }
.su-hint { font-size: 12.5px; color: var(--iv-muted); }
.su-hint--weak { color: #a3271d; }
.su-step-in { animation: su-step-in .22s ease-out both; }
@keyframes su-step-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }

.su-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 10px; width: 100%; min-height: 46px; box-sizing: border-box;
  border-radius: 10px; cursor: pointer; font: 700 15px Inter, system-ui, sans-serif; text-decoration: none; transition: background .15s, opacity .15s, transform .1s;
}
.su-btn:not(:disabled):active { transform: translateY(1px); }
.su-btn:disabled { opacity: .55; cursor: default; }
.su-btn--primary { border: 0; background: var(--iv-ink); color: #fff; }
.su-btn--primary:not(:disabled):hover { background: #2a3038; }
.su-btn--ghost { border: 1px solid rgba(20,23,27,.18); background: #fff; color: var(--iv-ink); font-weight: 600; }
.su-btn--ghost:not(:disabled):hover { background: var(--iv-ground); }
.su-ico { width: 17px; height: 17px; flex: none; }
.su-alt { display: flex; flex-direction: column; gap: 10px; }
.su-btn--provider { border: 0; height: 50px; background: #fff; color: var(--iv-ink); box-shadow: inset 0 0 0 1.5px rgba(20,23,27,.55); font-size: 16px; }
.su-btn--provider:hover:not(:disabled) { background: var(--iv-ground); }
.su-or { display: flex; align-items: center; gap: 12px; font: 500 12px var(--iv-mono); text-transform: uppercase; letter-spacing: .1em; color: var(--iv-muted); }
.su-or::before, .su-or::after { content: ''; flex: 1; height: 1px; background: var(--iv-line); }

.su-combo { display: flex; padding: 4px; border-radius: 12px; background: #fff; border: 1px solid var(--iv-link); box-shadow: 0 0 0 3px rgba(11,107,120,.12); }
.su-combo input { flex: 1; min-width: 0; height: 42px; padding: 0 10px; border: 0; background: transparent; color: var(--iv-ink); font: 400 16px Inter, system-ui, sans-serif; outline: none; }
.su-combo-btn { flex: none; min-width: 110px; height: 42px; padding: 0 16px; border: 0; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; background: var(--iv-ink); color: #fff; font: 700 14px Inter, system-ui, sans-serif; white-space: nowrap; }
.su-combo-btn:not(:disabled):hover { background: #2a3038; }

.su-sent { display: flex; gap: 14px; align-items: flex-start; padding: 16px 18px; border-radius: 12px; background: rgba(42,143,153,.08); border: 1px solid rgba(42,143,153,.3); }
.su-sent-dot { flex: none; width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; background: var(--iv-audio, #2a8f99); box-shadow: 0 0 0 4px rgba(42,143,153,.18); }
.su-sent-text { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 14px; line-height: 1.5; color: var(--iv-soft); }
.su-sent-text strong { color: var(--iv-ink); word-break: break-all; }
.su-row { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.su-note { margin: 0; font-size: 13px; color: var(--iv-link); }

.su-error {
  display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 10px 12px; border-radius: 10px;
  font-size: 14px; line-height: 1.45; color: #a3271d; background: rgba(163,39,29,.06); border: 1px solid rgba(163,39,29,.25);
}
.su-link { border: 0; background: none; padding: 0; cursor: pointer; font: 600 14px Inter, system-ui, sans-serif; color: var(--iv-link); }
.su-link--dim { color: var(--iv-muted); }
.su-link:disabled { color: #8a939c; cursor: default; }
.su-link:not(:disabled):hover { text-decoration: underline; }
.su-self-start { align-self: flex-start; }
.su-switch { margin: 0; font-size: 14px; color: var(--iv-soft); }
.su-legal { margin: 0; font-size: 12.5px; line-height: 1.5; color: var(--iv-muted); }
.su-legal a { color: var(--iv-link); font-weight: 600; text-decoration: none; }
.su-legal a:hover { text-decoration: underline; }

.su-spinner { width: 14px; height: 14px; border-radius: 999px; border: 2px solid rgba(255,255,255,.3); border-top-color: #fff; animation: su-spin .7s linear infinite; }
@keyframes su-spin { to { transform: rotate(360deg); } }

.su-btn:focus-visible, .su-link:focus-visible, .su-reveal:focus-visible, .su-combo-btn:focus-visible { outline: 2px solid var(--iv-link); outline-offset: 2px; }
</style>
