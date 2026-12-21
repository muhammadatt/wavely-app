<script setup>
/**
 * The invite onboarding: the survey funnel (funnel.js) on the light theme.
 *
 *   questions  one a screen; a single answer moves on by itself unless it has
 *              a reply line to read first (then Continue); several-answer
 *              screens have Continue and "None of these"
 *   proof      the before / after of the fix for their biggest problem
 *   build      a short pause listing what the plan does with the answers
 *   plan       the plan in their words, the trial they already have, and the
 *              trial's offer (50% off the first year until the trial ends)
 *
 * Skip is on every screen and costs nothing: the trial is claimed at sign-up
 * (InviteApp.vue). The answers are kept in the account's user metadata
 * (`onboarding`, plus `use_case` = the segment, which the page stored before
 * the funnel existed); a visitor who has been through it lands on the plan.
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { API_BASE } from '../auth/config.js'
import { createBillingClient, formatPrice, openInBillingTab, onAccountChangedElsewhere } from '../auth/billing.js'
import { activeTrial, deadlineLabel, pricedOffer, INVITE_TRIAL_DAYS } from '../auth/offers.js'
import { putHandoffFile } from '../platform/fileHandoff.js'
import { SUPPORTED_FORMATS, isSupportedFormat } from '../audio/loader.js'
import { openUrl, openFileUrl } from '../content/marketing/index.js'
import { describeEffect, giftEditorHref } from './gift.js'
import {
  screen, screensFor, nextScreen, optionsFor, previousScreen, questionCount, replyFor, recommend, leadEffect,
  planTitle, planLead, toolLine, buildSteps, perItemLine, storedAnswers, pickedPains, PAINS,
} from './funnel.js'
import GiftPlayer from './GiftPlayer.vue'

const props = defineProps({
  auth: { type: Object, required: true },
  client: { type: Object, default: null },
  /** The effect the invite link named (describeEffect), or null. */
  linked: { type: Object, default: null },
  /** describeEffect options: { audio, devBuild }. */
  effectOpts: { type: Object, required: true },
  /** Resolves once the trial claim has settled (whatever its result). */
  claiming: { type: Object, default: null },
})

const FORMATS = SUPPORTED_FORMATS.map(f => f.toUpperCase()).join(', ')

// ── Answers and where we are ──────────────────────────────────────────────

const saved = props.auth.user.value?.user_metadata?.onboarding ?? null
const answers = reactive({
  making: saved?.making ?? null,
  room: saved?.room ?? null,
  pains: Array.isArray(saved?.pains) ? [...saved.pains] : [],
  top: saved?.top ?? null,
  tool: saved?.tool ?? null,
  acx: saved?.acx ?? null,
  cadence: saved?.cadence ?? null,
})
const been = !!(saved?.completedAt || saved?.skippedAt)
const current = ref(been ? 'plan' : 'making')
/** The reply line shown under the answer just picked ('' = none). */
const reply = ref('')

// The plan's cards, and the effect the proof and the editor lead with (the fix
// for their biggest problem).
const cards = computed(() => recommend(answers, { gift: props.linked?.id ?? null }))
const leadId = computed(() => leadEffect(cards.value))
function describe(card) {
  return card?.effect ? describeEffect(card.effect, { ...props.effectOpts, preferSamples: card.sampleIds ?? [] }) : null
}
const leadCard = computed(() => cards.value.find(c => c.effect === leadId.value) ?? null)
const lead = computed(() => describe(leadCard.value))
// No clip to play: the proof screen is left out.
const flowOpts = computed(() => ({ hasProof: !!lead.value?.sample }))

const def = computed(() => screen(current.value))
const questions = computed(() => questionCount(answers))
const questionIndex = computed(() => {
  const list = screensFor(answers, flowOpts.value).filter(s => s.kind === 'single' || s.kind === 'multi')
  const i = list.findIndex(s => s.id === current.value)
  if (i >= 0) return i
  // Past the questions (proof, build, plan): the bar is full or nearly.
  const order = screensFor(answers, flowOpts.value).map(s => s.id)
  return list.filter(s => order.indexOf(s.id) < order.indexOf(current.value)).length
})
const canBack = computed(() => current.value !== 'plan' && !!previousScreen(current.value, answers, flowOpts.value))

function go(id) {
  reply.value = ''
  current.value = id ?? 'plan'
}
function next() {
  go(nextScreen(current.value, answers, flowOpts.value))
}
function back() {
  const prev = previousScreen(current.value, answers, flowOpts.value)
  if (prev) go(prev)
}

let advanceTimer = 0
function pick(optionId) {
  const id = current.value
  answers[id] = optionId
  if (id === 'making') props.client?.auth.updateUser({ data: { use_case: optionId } }).catch(() => {})
  const line = replyFor(id, optionId)
  clearTimeout(advanceTimer)
  if (line) {
    reply.value = line // read it, then Continue
  } else {
    reply.value = ''
    // A beat so the tap shows before the screen moves on.
    advanceTimer = setTimeout(() => { if (current.value === id) next() }, 220)
  }
}
function togglePain(id) {
  const i = answers.pains.indexOf(id)
  if (i >= 0) answers.pains.splice(i, 1)
  else answers.pains.push(id)
}
function noPains() {
  answers.pains.splice(0)
  next()
}

// ── Saving and leaving ────────────────────────────────────────────────────

function save(skipped) {
  if (!props.client) return Promise.resolve()
  return props.client.auth.updateUser({ data: { onboarding: storedAnswers(answers, { skipped }) } }).catch(() => {})
}

/** Leave for the editor — after the trial claim has landed, so it is not lost. */
async function leave(href) {
  leaving.value = true
  const wait = ms => new Promise(r => setTimeout(r, ms))
  await Promise.race([Promise.all([props.claiming ?? Promise.resolve(), pendingSave ?? Promise.resolve()]), wait(4000)])
  window.location.href = href
}
const leaving = ref(false)
let pendingSave = null

function skip() {
  pendingSave = save(true)
  // Skipping still opens the gift: the linked effect, or the plain editor.
  leave(props.linked ? giftEditorHref(props.linked, props.linked.sample ? 'demo' : 'later') : '/')
}

// ── The building pause ────────────────────────────────────────────────────

const steps = computed(() => buildSteps(answers))
const stepsDone = ref(0)
let buildTimer = 0
watch(current, (id) => {
  clearInterval(buildTimer)
  if (id !== 'build') return
  pendingSave = save(false)
  stepsDone.value = 0
  buildTimer = setInterval(() => {
    stepsDone.value++
    if (stepsDone.value > steps.value.length) {
      clearInterval(buildTimer)
      if (current.value === 'build') next()
    }
  }, 650)
})
onUnmounted(() => { clearInterval(buildTimer); clearTimeout(advanceTimer) })

// ── The plan and the offer ────────────────────────────────────────────────

const account = computed(() => props.auth.state.account)
const trial = computed(() => activeTrial(account.value))
const subscribed = computed(() => !!account.value?.subscription)
const billing = createBillingClient({
  apiBase: API_BASE,
  authHeaders: async () => {
    const token = await props.auth.getAccessToken?.()
    return token ? { Authorization: `Bearer ${token}` } : {}
  },
})
const prices = ref([])
const available = ref([])
onMounted(async () => {
  const data = await billing.prices()
  prices.value = data.prices ?? []
  available.value = data.offers ?? []
})
const offer = computed(() => pricedOffer(prices.value, available.value, account.value))
const offerDeadline = computed(() => (offer.value ? deadlineLabel(offer.value.endsAt) : ''))
const trialEnd = computed(() => (trial.value ? trial.value.endsAt.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' }) : ''))
const perItem = computed(() => (offer.value ? perItemLine(answers, offer.value.firstPerMonth, offer.value.currency, formatPrice) : ''))

const checkoutState = ref('idle') // idle | busy | open | error
const checkoutError = ref('')
async function buyOffer() {
  if (!offer.value || checkoutState.value === 'busy') return
  checkoutState.value = 'busy'
  checkoutError.value = ''
  // Stripe sends the tab back to the editor, which confirms the purchase and
  // tells this page (a BroadcastChannel) to refresh the account.
  const returnUrl = `${window.location.origin}/`
  const { error } = await openInBillingTab(() => billing.checkoutUrl(offer.value.interval, returnUrl, offer.value.plan, offer.value.id))
  checkoutState.value = error ? 'error' : 'open'
  checkoutError.value = error ?? ''
}
let stopListening = () => {}
onMounted(() => { stopListening = onAccountChangedElsewhere(() => props.auth.loadAccount()) })
onUnmounted(() => stopListening())

const planCards = computed(() => cards.value.map(c => ({ ...c, info: describe(c) })))
const startHref = computed(() => (lead.value ? giftEditorHref(lead.value, lead.value.sample ? 'demo' : 'later') : '/'))
const startLabel = computed(() => (lead.value ? `Start with ${lead.value.name}` : 'Open the editor'))

// Their own recording instead of the demo clip.
const fileError = ref('')
async function onOwnFile(e) {
  const f = e.target.files?.[0]
  e.target.value = ''
  if (!f) return
  if (!isSupportedFormat(f)) { fileError.value = `${f.name} is not a format the editor opens. Use ${FORMATS}.`; return }
  fileError.value = ''
  let key = null
  try { key = await putHandoffFile(f) } catch (err) { console.warn('Could not hand the file over:', err) }
  if (key) leave(lead.value ? openUrl(lead.value.id, key) : openFileUrl(key))
}

const multiplePains = computed(() => pickedPains(answers).length > 1)
const painShort = id => PAINS.find(p => p.id === id)?.short ?? ''
</script>

<template>
  <div class="fn">
    <!-- ── Progress, Back and Skip ─────────────────────────────────── -->
    <div v-if="current !== 'plan'" class="fn-top">
      <button v-if="canBack" type="button" class="fn-back" aria-label="Back" @click="back">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
      </button>
      <span v-else class="fn-back fn-back--none" aria-hidden="true"></span>
      <div class="fn-bar" role="progressbar" :aria-valuemin="0" :aria-valuemax="questions" :aria-valuenow="questionIndex" aria-label="Progress">
        <span v-for="n in questions" :key="n" :class="{ on: n <= questionIndex + (def?.kind === 'single' || def?.kind === 'multi' ? 1 : 0) }"></span>
      </div>
      <button type="button" class="fn-skip" :disabled="leaving" @click="skip">Skip</button>
    </div>

    <!-- ── A question ──────────────────────────────────────────────── -->
    <section v-if="def?.kind === 'single'" :key="current" class="fn-screen">
      <h1 class="fn-h1">{{ def.title }}</h1>
      <div class="fn-options" role="radiogroup" :aria-label="def.title">
        <button
          v-for="o in optionsFor(current, answers)" :key="o.id" type="button" class="fn-option" role="radio"
          :aria-checked="String(answers[current] === o.id)" @click="pick(o.id)"
        >
          <span>{{ o.title }}</span>
          <span class="fn-radio" aria-hidden="true"></span>
        </button>
      </div>
      <p v-if="reply" class="fn-reply" role="status">{{ reply }}</p>
      <button v-if="reply" type="button" class="iv-btn fn-continue" @click="next">Continue</button>
    </section>

    <section v-else-if="def?.kind === 'multi'" :key="current" class="fn-screen">
      <h1 class="fn-h1">{{ def.title }}</h1>
      <p class="fn-sub">{{ def.sub }}</p>
      <div class="fn-options" role="group" :aria-label="def.title">
        <button
          v-for="o in def.options" :key="o.id" type="button" class="fn-option" role="checkbox"
          :aria-checked="String(answers.pains.includes(o.id))" @click="togglePain(o.id)"
        >
          <span>{{ o.title }}</span>
          <span class="fn-check" aria-hidden="true"></span>
        </button>
      </div>
      <div class="fn-foot">
        <button type="button" class="iv-textbtn" @click="noPains">None of these</button>
        <button type="button" class="iv-btn" :disabled="!answers.pains.length" @click="next">Continue</button>
      </div>
    </section>

    <!-- ── The proof ───────────────────────────────────────────────── -->
    <section v-else-if="current === 'proof' && lead?.sample" class="fn-screen">
      <p class="fn-eyebrow">{{ leadCard?.painId ? `For ${painShort(leadCard.painId)}` : 'Your gift' }}</p>
      <h1 class="fn-h1">Hear what {{ lead.name }} does</h1>
      <p class="fn-sub">{{ leadCard?.why ?? lead.headline }} Switch between Original and {{ lead.name }} while it plays.</p>
      <GiftPlayer :sample="lead.sample" :effect-name="lead.name" />
      <button type="button" class="iv-btn fn-continue" @click="next">Continue</button>
    </section>

    <!-- ── Building ────────────────────────────────────────────────── -->
    <section v-else-if="current === 'build'" class="fn-screen fn-build" aria-live="polite">
      <h1 class="fn-h1">Building your setup…</h1>
      <ul class="fn-steps">
        <li v-for="(s, i) in steps" :key="s" :class="{ done: i < stepsDone, now: i === stepsDone }">
          <span class="fn-tick" aria-hidden="true"></span>{{ s }}
        </li>
      </ul>
    </section>

    <!-- ── The plan ────────────────────────────────────────────────── -->
    <section v-else-if="current === 'plan'" class="fn-screen fn-plan">
      <p class="fn-eyebrow">Your plan</p>
      <h1 class="fn-h1">{{ planTitle(answers) }}</h1>
      <p class="fn-sub">{{ planLead(answers) }}</p>

      <ol class="fn-cards">
        <li v-for="(c, i) in planCards" :key="c.effect ?? 'chain'" class="fn-card">
          <img v-if="c.info" class="fn-face" :src="c.info.face" alt="" loading="lazy" />
          <span v-else class="fn-face fn-face--chain" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>
          </span>
          <div class="fn-card-body">
            <div class="fn-card-head">
              <span class="fn-card-name"><span class="fn-n">{{ String(i + 1).padStart(2, '0') }}</span>{{ c.info?.name ?? 'Effect Chain' }}</span>
              <span class="fn-tag" :class="{ 'fn-tag--pro': c.pro }">{{ c.gift ? 'Your gift' : c.pro ? 'Pro' : 'Free' }}</span>
            </div>
            <p class="fn-card-why">{{ c.why ?? c.info?.headline }}</p>
            <p v-if="c.painId || c.forLine" class="fn-card-for">{{ c.forLine ?? `For ${painShort(c.painId)}` }}<template v-if="c.top && multiplePains">, your biggest problem</template></p>
          </div>
        </li>
      </ol>
      <p v-if="toolLine(answers)" class="fn-tool">{{ toolLine(answers) }}</p>

      <!-- What they already have: the trial. -->
      <div v-if="trial" class="fn-trial">
        <span class="fn-trial-dot" aria-hidden="true"></span>
        <div>
          <strong>Your {{ INVITE_TRIAL_DAYS }} days of Pro have started.</strong>
          Everything above is unlocked until {{ trialEnd }}. No card, nothing to cancel.
        </div>
      </div>

      <!-- The offer: only with a real price and coupon behind it. -->
      <div v-if="offer && !subscribed" class="fn-offer">
        <div class="fn-offer-head">
          <span class="fn-offer-tag">Until {{ offerDeadline }}</span>
          <h2 class="fn-h2">Keep Pro for {{ offer.percentOff }}% off your first year</h2>
        </div>
        <div class="fn-price">
          <span class="fn-price-now">{{ formatPrice(offer.firstPerMonth, offer.currency) }}</span>
          <span class="fn-price-per">/mo</span>
          <s class="fn-price-was">{{ formatPrice(offer.regularPerMonth, offer.currency) }}</s>
        </div>
        <p class="fn-offer-fine">
          {{ formatPrice(offer.first, offer.currency) }} for the first year, then {{ formatPrice(offer.regular, offer.currency) }} a year. Cancel any time.
          <template v-if="perItem"> {{ perItem }}</template>
        </p>
        <button type="button" class="iv-btn iv-btn--wide fn-offer-btn" :disabled="checkoutState === 'busy'" @click="buyOffer">
          {{ checkoutState === 'busy' ? 'Opening secure checkout…' : `Get ${offer.percentOff}% off` }}
        </button>
        <p v-if="checkoutState === 'open'" class="fn-offer-note" role="status">Checkout is open in a new tab. Pro stays on here the moment payment goes through.</p>
        <p v-if="checkoutState === 'error'" class="iv-error" role="alert">{{ checkoutError }}</p>
      </div>
      <div v-else-if="subscribed" class="fn-trial">
        <span class="fn-trial-dot" aria-hidden="true"></span>
        <div><strong>You’re on Pro.</strong> Thank you, everything is unlocked.</div>
      </div>

      <div class="fn-start">
        <a :href="startHref" class="iv-btn" :class="offer && !subscribed ? 'iv-btn--ghost' : ''" @click.prevent="leave(startHref)">
          {{ leaving ? 'Opening…' : offer && !subscribed ? 'Start my free week' : startLabel }}
        </a>
        <label class="fn-own">
          or open it on my own recording
          <input type="file" class="iv-file" aria-label="Choose an audio file" :accept="SUPPORTED_FORMATS.map(f => `.${f}`).join(',')" @change="onOwnFile" />
        </label>
      </div>
      <p v-if="fileError" class="iv-error" role="alert">{{ fileError }}</p>
      <button type="button" class="iv-textbtn fn-redo" @click="go('making')">Change my answers</button>
    </section>
  </div>
</template>

<style scoped>
.fn { display: flex; flex-direction: column; gap: 28px; }
.fn-top { display: grid; grid-template-columns: 36px 1fr auto; align-items: center; gap: 16px; }
.fn-back { width: 36px; height: 36px; display: grid; place-items: center; border: 0; border-radius: 8px; background: none; cursor: pointer; color: var(--iv-soft); }
.fn-back:hover { background: var(--iv-chip); color: var(--iv-ink); }
.fn-back svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.fn-back--none { pointer-events: none; }
.fn-bar { display: flex; gap: 6px; }
.fn-bar span { flex: 1; height: 4px; border-radius: 2px; background: var(--iv-chip); transition: background .2s; }
.fn-bar span.on { background: var(--iv-highlight); }
.fn-skip { border: 0; background: none; padding: 8px 4px; cursor: pointer; font: 600 15px Inter, system-ui, sans-serif; color: var(--iv-muted); }
.fn-skip:hover { color: var(--iv-ink); }

.fn-screen { display: flex; flex-direction: column; gap: 18px; animation: fn-in .22s ease both; }
@keyframes fn-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .fn-screen { animation: none; } }
.fn-eyebrow { margin: 0; font: 600 12px var(--iv-mono); letter-spacing: .1em; text-transform: uppercase; color: var(--iv-highlight); }
.fn-h1 { margin: 0; font-size: clamp(26px, 3.2vw, 34px); line-height: 1.08; font-weight: 800; letter-spacing: -.04em; color: var(--iv-ink); }
.fn-h2 { margin: 0; font-size: 22px; line-height: 1.15; font-weight: 800; letter-spacing: -.03em; color: var(--iv-ink); }
.fn-sub { margin: 0; font-size: 16px; line-height: 1.5; color: var(--iv-soft); }

.fn-options { display: flex; flex-direction: column; gap: 10px; }
.fn-option {
  display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 56px; padding: 0 18px;
  border: 1px solid rgba(20,23,27,.14); border-radius: 12px; background: #fff; cursor: pointer; text-align: left;
  font: 600 16px Inter, system-ui, sans-serif; color: var(--iv-ink);
}
.fn-option:hover { border-color: rgba(20,23,27,.32); }
.fn-option[aria-checked="true"] { border-color: var(--iv-highlight); box-shadow: inset 0 0 0 1px var(--iv-highlight); background: rgba(184,74,20,.05); }
.fn-option:focus-visible, .fn-back:focus-visible, .fn-skip:focus-visible { outline: 2px solid var(--iv-link); outline-offset: 2px; }
.fn-radio, .fn-check { flex: none; width: 20px; height: 20px; border: 1.5px solid rgba(20,23,27,.3); border-radius: 50%; box-sizing: border-box; }
.fn-check { border-radius: 6px; }
[aria-checked="true"] > .fn-radio { border: 6px solid var(--iv-highlight); }
[aria-checked="true"] > .fn-check { border-color: var(--iv-highlight); background: var(--iv-highlight) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M5 12.5l4.5 4.5L19 7.5' fill='none' stroke='white' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / 14px no-repeat; }
.fn-reply { margin: 0; padding: 14px 16px; border-radius: 12px; background: var(--iv-surface); border: 1px solid var(--iv-line); font-size: 15px; line-height: 1.5; color: var(--iv-soft); animation: fn-in .2s ease both; }
.fn-continue { align-self: stretch; }
.fn-foot { display: flex; justify-content: space-between; align-items: center; }

.fn-build { min-height: 260px; }
.fn-steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 14px; }
.fn-steps li { display: flex; align-items: center; gap: 12px; font-size: 16px; color: var(--iv-muted); transition: color .2s; }
.fn-steps li.now, .fn-steps li.done { color: var(--iv-ink); }
.fn-tick { width: 20px; height: 20px; border-radius: 50%; border: 1.5px solid rgba(20,23,27,.2); box-sizing: border-box; flex: none; }
.fn-steps li.now .fn-tick { border-color: var(--iv-highlight); border-right-color: transparent; animation: fn-spin .8s linear infinite; }
.fn-steps li.done .fn-tick { border: 0; background: var(--iv-highlight) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M5 12.5l4.5 4.5L19 7.5' fill='none' stroke='white' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / 13px no-repeat; }
@keyframes fn-spin { to { transform: rotate(360deg); } }

.fn-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.fn-card { display: grid; grid-template-columns: 112px 1fr; gap: 16px; align-items: center; padding: 12px; border: 1px solid var(--iv-line); border-radius: 12px; background: #fff; }
.fn-face { width: 112px; aspect-ratio: 16 / 10; object-fit: cover; object-position: top; border-radius: 8px; background: #0b0e12; display: block; }
.fn-face--chain { display: grid; place-items: center; background: #0b0e12; }
.fn-face--chain svg { width: 32px; height: 32px; fill: none; stroke: #35d3e6; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.fn-card-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.fn-card-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.fn-n { margin-right: 10px; font: 500 12px var(--iv-mono); letter-spacing: 0; color: var(--iv-muted); }
.fn-card-name { font-size: 17px; font-weight: 800; letter-spacing: -.02em; color: var(--iv-ink); }
.fn-tag { font: 600 10.5px var(--iv-mono); letter-spacing: .08em; text-transform: uppercase; padding: 3px 7px; border-radius: 5px; background: var(--iv-chip); color: var(--iv-soft); }
.fn-tag--pro { background: rgba(184,74,20,.1); color: var(--iv-highlight); }
.fn-card-why { margin: 0; font-size: 14px; line-height: 1.45; color: var(--iv-soft); }
.fn-card-for { margin: 0; font-size: 12.5px; color: var(--iv-muted); }
.fn-tool { margin: 0; font-size: 15px; line-height: 1.5; color: var(--iv-soft); }

.fn-trial { display: flex; gap: 12px; align-items: flex-start; padding: 14px 16px; border-radius: 12px; background: rgba(11,107,120,.07); font-size: 15px; line-height: 1.5; color: var(--iv-soft); }
.fn-trial strong { color: var(--iv-ink); }
.fn-trial-dot { flex: none; width: 10px; height: 10px; margin-top: 6px; border-radius: 50%; background: var(--iv-link); }

.fn-offer { display: flex; flex-direction: column; gap: 12px; padding: 22px; border-radius: 14px; border: 2px solid var(--iv-ink); background: #fff; }
.fn-offer-head { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.fn-offer-tag { font: 600 11px var(--iv-mono); letter-spacing: .1em; text-transform: uppercase; padding: 4px 8px; border-radius: 5px; background: var(--iv-highlight); color: #fff; }
.fn-price { display: flex; align-items: baseline; gap: 4px; }
.fn-price-now { font-size: 40px; font-weight: 800; letter-spacing: -.04em; color: var(--iv-ink); }
.fn-price-per { font-size: 15px; font-weight: 600; color: var(--iv-muted); }
.fn-price-was { margin-left: 10px; font-size: 18px; font-weight: 600; color: var(--iv-muted); }
.fn-offer-fine { margin: 0; font-size: 14px; line-height: 1.5; color: var(--iv-soft); }
.fn-offer-btn { min-height: 50px; font-size: 16px; }
.fn-offer-note { margin: 0; font-size: 14px; color: var(--iv-soft); }

.fn-start { display: flex; flex-direction: column; align-items: stretch; gap: 12px; }
.fn-start .iv-btn { min-height: 50px; }
.fn-own { position: relative; align-self: center; cursor: pointer; font-size: 14px; font-weight: 600; color: var(--iv-link); text-decoration: underline; text-underline-offset: 3px; }
.fn-own:focus-within { outline: 2px solid var(--iv-link); outline-offset: 2px; }
.fn-redo { align-self: center; font-size: 14px; color: var(--iv-muted); }
.iv-file { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }

@media (max-width: 560px) {
  .fn-card { grid-template-columns: 84px 1fr; gap: 12px; }
  .fn-face { width: 84px; }
  .fn-price-now { font-size: 34px; }
}
</style>
