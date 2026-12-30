<script setup>
/**
 * The invite onboarding: the survey funnel (funnel.js) on the light theme.
 *
 *   questions  one a screen; a single answer moves on by itself unless it has
 *              a reply line to read first (then Continue); several-answer
 *              screens have Continue and "None of these"
 *   build      a short pause listing what the plan does with the answers
 *   plan       the plan in their words — a CHAIN, each step with its own
 *              before / after, opened in the editor as one (a `#share=`
 *              chain link, src/audio/shareLink.js) — the trial they already
 *              have, and the trial's offer (50% off the first year until the
 *              trial ends)
 *
 * Skip is on every screen and costs nothing: the trial is claimed at sign-up
 * (InviteApp.vue). The answers are kept in the account's user metadata
 * (`onboarding`, plus `use_case` = the segment, which the page stored before
 * the funnel existed); a visitor who has been through it lands on the plan.
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { API_BASE } from '../auth/config.js'
import { createBillingClient, formatPrice, openInBillingTab, onAccountChangedElsewhere } from '../auth/billing.js'
import { activeTrial, deadlineLabel, pricedOffer, offerOptionText, guaranteeLine, guaranteeDays, INVITE_TRIAL_DAYS } from '../auth/offers.js'
import { describeEffect, giftEditorHref } from './gift.js'
import {
  screen, screensFor, nextScreen, previousScreen, questionCount, replyFor, recommend, chainPayload,
  planTitle, planLead, toolLine, buildSteps, perItemLine, storedAnswers, planTag, offerTable, PAINS,
} from './funnel.js'
import { encodeShare, SHARE_PARAM } from '../audio/shareLink.js'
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
// The plan is laid out wider than the questions (the page widens its card).
const emit = defineEmits(['wide'])


// ── Answers and where we are ──────────────────────────────────────────────

const saved = props.auth.user.value?.user_metadata?.onboarding ?? null
const answers = reactive({
  making: saved?.making ?? null,
  room: saved?.room ?? null,
  pains: Array.isArray(saved?.pains) ? [...saved.pains] : [],
  tool: saved?.tool ?? null,
  acx: saved?.acx ?? null,
  cadence: saved?.cadence ?? null,
})
const been = !!(saved?.completedAt || saved?.skippedAt)
const current = ref(been ? 'plan' : 'making')
/** The reply line shown under the answer just picked ('' = none). */
const reply = ref('')

// The plan: the steps their audio goes through, the chain among them.
const planSteps = computed(() => recommend(answers, { gift: props.linked?.id ?? null }))

const def = computed(() => screen(current.value))
const questions = computed(() => questionCount(answers))
const questionIndex = computed(() => {
  const list = screensFor(answers).filter(s => s.kind === 'single' || s.kind === 'multi')
  const i = list.findIndex(s => s.id === current.value)
  if (i >= 0) return i
  // Past the questions (build, plan): the bar is full.
  const order = screensFor(answers).map(s => s.id)
  return list.filter(s => order.indexOf(s.id) < order.indexOf(current.value)).length
})
watch(current, id => emit('wide', id === 'plan'), { immediate: true })
const canBack = computed(() => current.value !== 'plan' && !!previousScreen(current.value, answers))

function go(id) {
  reply.value = ''
  current.value = id ?? 'plan'
}
function next() {
  go(nextScreen(current.value, answers))
}
function back() {
  const prev = previousScreen(current.value, answers)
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
// Yearly or monthly, both discounted for the first year (owner, December 2026).
const billingPeriod = ref('yearly')
const chosenOption = computed(() => offer.value?.[billingPeriod.value] ?? offer.value?.options[0] ?? null)
const optionRows = computed(() => (offer.value?.options ?? []).map(o => ({ interval: o.interval, ...offerOptionText(o, formatPrice) })))
const chosenRow = computed(() => optionRows.value.find(o => o.interval === chosenOption.value?.interval) ?? null)
const perItem = computed(() => (chosenOption.value ? perItemLine(answers, chosenOption.value.firstPerMonth, chosenOption.value.currency, formatPrice) : ''))

const checkoutState = ref('idle') // idle | busy | open | error
const checkoutError = ref('')
async function buyOffer() {
  if (!offer.value || checkoutState.value === 'busy') return
  checkoutState.value = 'busy'
  checkoutError.value = ''
  // Stripe sends the tab back to the editor, which confirms the purchase and
  // tells this page (a BroadcastChannel) to refresh the account.
  const returnUrl = `${window.location.origin}/`
  const { error } = await openInBillingTab(() => billing.checkoutUrl(chosenOption.value.interval, returnUrl, offer.value.plan, offer.value.id))
  checkoutState.value = error ? 'error' : 'open'
  checkoutError.value = error ?? ''
}
let stopListening = () => {}
onMounted(() => { stopListening = onAccountChangedElsewhere(() => props.auth.loadAccount()) })
onUnmounted(() => stopListening())

const planCards = computed(() => planSteps.value.map(c => ({
  ...c,
  info: describeEffect(c.effect, { ...props.effectOpts, preferSamples: c.sampleIds ?? [] }),
})).filter(c => c.info))
const chainCount = computed(() => planCards.value.filter(c => c.stage === 'chain').length)
// Everything in Pro against what a free account keeps, their plan's rows first.
const table = computed(() => offerTable(planCards.value))
const FREE_CELL = { preview: 'Preview', none: 'No' }
// The plan in three groups; the chain's steps are numbered 1…n on its rail.
const GROUP_TITLES = { before: 'First, on the whole recording', chain: 'Your chain', after: 'Then, on the finished file' }
// Faceplate and text alternate sides down the whole plan (`flip`), as one run.
const planGroups = computed(() => {
  let n = 0
  let k = 0
  return ['before', 'chain', 'after']
    .map(stage => ({
      stage,
      title: GROUP_TITLES[stage],
      cards: planCards.value.filter(c => c.stage === stage).map(c => ({ ...c, n: stage === 'chain' ? ++n : null, flip: k++ % 2 === 1 })),
    }))
    .filter(g => g.cards.length)
})
// The player's processed-side button: "With De-Esser", or "Processed" when
// the name would crowd the row (it wrapped on a phone).
const onLabel = name => (name.length <= 10 ? `With ${name}` : 'Processed')
const forLine = c => c.forLine ?? (c.painIds.length ? `For ${c.painIds.map(painShort).join(' and ')}` : '')

// The chain as a link the editor loads (the shared-chain card): the code is
// made asynchronously (CompressionStream), so the door waits for it.
const chainCode = ref('')
let chainKey = ''
watch(planCards, async (cards) => {
  const payload = chainPayload(cards, answers)
  const key = chainKey = JSON.stringify(payload)
  if (!payload) { chainCode.value = ''; return }
  try {
    const code = await encodeShare(payload)
    if (key === chainKey) chainCode.value = code // not overtaken by a later plan
  } catch (err) {
    console.warn('Could not make the chain link:', err)
    if (key === chainKey) chainCode.value = ''
  }
}, { immediate: true })
const chainHash = computed(() => (chainCode.value ? `#${SHARE_PARAM}=${chainCode.value}` : ''))
const startHref = computed(() => (chainHash.value ? `/${chainHash.value}` : props.linked ? giftEditorHref(props.linked, props.linked.sample ? 'demo' : 'later') : '/'))
const startLabel = computed(() => (chainHash.value ? 'Open my chain in the editor' : 'Open the editor'))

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
          v-for="o in def.options" :key="o.id" type="button" class="fn-option" role="radio"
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
      <header class="fn-plan-head">
        <p class="fn-eyebrow">Your plan</p>
        <h1 class="fn-h1">{{ planTitle(answers) }}</h1>
        <p class="fn-sub">{{ planLead(answers) }}</p>
        <p v-if="toolLine(answers)" class="fn-tool">{{ toolLine(answers) }}</p>
      </header>

      <!-- The steps: anything that runs on the whole file first, the chain as
           one numbered flow, then what runs on the finished file. -->
      <div v-for="g in planGroups" :key="g.stage" class="fn-group" :class="`fn-group--${g.stage}`">
        <p class="fn-group-title">
          {{ g.title }}
          <span v-if="g.stage === 'chain' && g.cards.length > 1" class="fn-tag fn-tag--pro" title="Applying the whole chain in one go is Pro">Pro</span>
        </p>
        <!-- The chain at a glance: the steps in order, joined, so the rows
             below read as one chain rather than a list of picks. -->
        <ol v-if="g.stage === 'chain' && g.cards.length > 1" class="fn-flow" aria-label="Your chain, in order">
          <li v-for="c in g.cards" :key="c.effect"><span class="fn-flow-n">{{ c.n }}</span>{{ c.info.name }}<span v-if="c.info.plan === 'pro'" class="fn-tag fn-tag--pro fn-flow-tag" :title="planTag(c.info).title">Pro</span></li>
        </ol>
        <ol class="fn-shows">
          <li v-for="c in g.cards" :key="c.effect" class="fn-show" :class="{ 'fn-show--flip': c.flip }">
            <div class="fn-show-stage">
              <img class="fn-show-face" :src="c.info.face" :alt="`${c.info.name}’s controls`" :style="{ objectPosition: c.info.faceFocus }" loading="lazy" />
            </div>
            <div class="fn-show-body">
              <div class="fn-show-meta">
                <span v-if="c.n" class="fn-n" :aria-label="`Step ${c.n}`">{{ c.n }}</span>
                <span v-if="forLine(c)" class="fn-show-for">{{ forLine(c) }}</span>
                <span v-if="c.gift" class="fn-tag fn-tag--gift">Your gift</span>
              </div>
              <h2 class="fn-show-name">{{ c.info.name }}<span class="fn-tag fn-name-tag" :class="`fn-tag--${planTag(c.info).label.toLowerCase()}`" :title="planTag(c.info).title">{{ planTag(c.info).label }}</span></h2>
              <p class="fn-show-why">{{ c.why ?? c.info.headline }}</p>
              <p v-if="c.info.firstStep === 'analyse'" class="fn-show-note">Press Analyse in its window once, so it can find the hum.</p>
              <GiftPlayer v-if="c.info.sample" class="fn-show-player" compact stacked :sample="c.info.sample" :effect-name="c.info.name" :on-label="onLabel(c.info.name)" />
            </div>
          </li>
        </ol>
      </div>

      <!-- The way in: one strong panel across the card, then the trial and
           the offer in the questions' width. -->
      <div class="fn-cta">
        <div class="fn-cta-text">
          <h2 class="fn-cta-title">{{ chainCount > 1 ? `Your ${chainCount}-step chain is ready` : chainCount ? 'Your setup is ready' : 'Your plan is ready' }}</h2>
          <p v-if="chainCount" class="fn-cta-note">
            <template v-if="chainCount > 1">Set up in order in the editor. Add a recording and hear the whole chain at once.</template>
            <template v-else>Set up in the editor. Add a recording and hear it.</template>
          </p>
        </div>
        <a :href="startHref" class="fn-cta-btn" @click.prevent="leave(startHref)">
          {{ leaving ? 'Opening…' : startLabel }}
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </a>
      </div>

      <div class="fn-plan-end">
      <!-- What they already have: the trial. -->
      <div v-if="trial" class="fn-trial">
        <span class="fn-trial-dot" aria-hidden="true"></span>
        <div><strong>Pro is on until {{ trialEnd }}.</strong> No card, nothing to cancel.</div>
      </div>

      <!-- The offer: only with a real price and coupon behind it. -->
      <div v-if="offer && !subscribed" class="fn-offer">
        <div class="fn-offer-head">
          <span class="fn-offer-tag">Until {{ offerDeadline }}</span>
          <h2 class="fn-h2">Get Pro for {{ offer.percentOff }}% off your first year</h2>
          <p class="fn-offer-lead">
            {{ trial ? 'Here’s what Pro adds, and what stays free after your trial.' : 'Here’s what Pro adds, and what’s free.' }}
          </p>
        </div>
        <!-- All of Pro against Free, the rows their plan uses first. -->
        <table class="fn-table">
          <thead>
            <tr>
              <th scope="col"><span class="fn-sr">What you get</span></th>
              <th scope="col"><span class="fn-tag fn-tag--free">Free</span></th>
              <th scope="col" class="fn-td-pro"><span class="fn-tag fn-tag--pro">Pro</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in table.pro" :key="r.id">
              <th scope="row">
                <span class="fn-row-title">{{ r.title }} <span v-if="r.inPlan" class="fn-tag fn-tag--gift">In your plan</span></span>
                <span class="fn-row-text">{{ r.text }}</span>
              </th>
              <td><span v-if="r.free === 'none'" class="fn-no" role="img" :aria-label="FREE_CELL.none"></span><template v-else>{{ FREE_CELL[r.free] }}</template></td>
              <td class="fn-td-pro"><span class="fn-yes" role="img" aria-label="Yes"></span></td>
            </tr>
          </tbody>
          <tbody class="fn-table-free">
            <tr v-for="r in table.free" :key="r.id">
              <th scope="row">
                <span class="fn-row-title">{{ r.title }}</span>
                <span class="fn-row-text">{{ r.text }}</span>
              </th>
              <td><span class="fn-yes" role="img" aria-label="Yes"></span></td>
              <td class="fn-td-pro"><span class="fn-yes" role="img" aria-label="Yes"></span></td>
            </tr>
          </tbody>
        </table>
        <!-- Both billing periods at the offer's price; the per-month figure
             first, what is charged and what it renews at under it. -->
        <div class="fn-periods" role="radiogroup" aria-label="Billing period">
          <button
            v-for="o in optionRows" :key="o.interval" type="button" class="fn-period"
            :class="{ on: chosenOption?.interval === o.interval }" role="radio"
            :aria-checked="String(chosenOption?.interval === o.interval)"
            @click="billingPeriod = o.interval"
          >
            <span class="fn-period-radio" aria-hidden="true"></span>
            <span class="fn-period-text">
              <span class="fn-period-label">{{ o.label }}</span>
              <span class="fn-period-note">{{ o.note }}</span>
            </span>
            <span class="fn-period-price"><s>{{ o.was }}</s> <strong>{{ o.price }}</strong>/mo</span>
          </button>
        </div>
        <p class="fn-offer-fine">
          {{ perItem ? `Cancel any time. ${perItem}` : 'Cancel any time.' }}
        </p>
        <!-- The real deadline and the real price after it, never a made-up one. -->
        <p v-if="chosenRow" class="fn-offer-ends">{{ offer.percentOff }}% off ends {{ offerDeadline }}. After that, Pro is {{ chosenRow.was }}/mo.</p>
        <button type="button" class="iv-btn iv-btn--wide fn-offer-btn" :disabled="checkoutState === 'busy'" @click="buyOffer">
          {{ checkoutState === 'busy' ? 'Opening secure checkout…' : `Get Pro for ${offer.percentOff}% off` }}
        </button>
        <p class="fn-guarantee">{{ guaranteeLine(offer) }}. If Pro isn’t for you, ask within {{ guaranteeDays(offer) }} days for a full refund.</p>
        <p v-if="checkoutState === 'open'" class="fn-offer-note" role="status">Checkout is open in a new tab. Pro stays on here the moment payment goes through.</p>
        <p v-if="checkoutState === 'error'" class="iv-error" role="alert">{{ checkoutError }}</p>
      </div>
      <div v-else-if="subscribed" class="fn-trial">
        <span class="fn-trial-dot" aria-hidden="true"></span>
        <div><strong>You’re on Pro.</strong> Thank you, everything is unlocked.</div>
      </div>

      <button type="button" class="iv-textbtn fn-redo" @click="go('making')">Change my answers</button>
      </div>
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

.fn-plan-head { display: flex; flex-direction: column; gap: 10px; }
.fn-plan .fn-h1 { text-wrap: balance; }
.fn-group { display: flex; flex-direction: column; gap: 10px; }
.fn-group-title { margin: 0; font: 600 11.5px var(--iv-mono); letter-spacing: .1em; text-transform: uppercase; color: var(--iv-muted); }
.fn-plan { gap: 28px; }
.fn-plan-head { max-width: 680px; }
/* The steps, showcase style: a big faceplate beside the words and the
   before / after, sides alternating down the plan. */
.fn-group { gap: 18px; }
.fn-shows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 48px; }
.fn-show { display: flex; flex-wrap: wrap; align-items: center; gap: 24px 44px; }
.fn-show--flip { flex-direction: row-reverse; }
/* The flow strip: numbered steps joined by arrows. */
.fn-flow { list-style: none; margin: 0 0 18px; padding: 14px 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 0; border-radius: 12px; background: var(--iv-ground); }
.fn-flow li { display: inline-flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 700; color: var(--iv-ink); }
.fn-flow li:not(:last-child)::after {
  content: ''; width: 34px; height: 12px; margin: 0 10px;
  background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 34 12'%3E%3Cpath d='M1 6h30M26 1l5 5-5 5' fill='none' stroke='%2356606b' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / contain no-repeat;
}
.fn-flow-n { flex: none; width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; background: var(--iv-ink); color: #fff; font-size: 12px; }
.fn-show-stage { flex: 1.15 1 320px; min-width: 0; }
/* Every faceplate at one shape, cropped (from the top centre, or the
   effect's own focus, gift.js), so the rows read as one size. */
.fn-show-face { display: block; width: 100%; aspect-ratio: 5 / 3; object-fit: cover; border-radius: 10px; background: #1b2028; box-shadow: 0 10px 30px rgba(20,23,27,.16); }
.fn-show-body { flex: 1 1 320px; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.fn-show-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.fn-n {
  flex: none; width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center;
  background: var(--iv-ink); color: #fff; font: 700 13px Inter, system-ui, sans-serif;
}
.fn-show-for { font-size: 14px; color: var(--iv-muted); }
.fn-show-name { margin: 0; font-size: 30px; line-height: 1.1; font-weight: 800; letter-spacing: -.035em; color: var(--iv-ink); }
.fn-show-why { margin: 0; font-size: 16px; line-height: 1.5; color: var(--iv-soft); }
.fn-show-note { margin: 0; font-size: 13px; color: var(--iv-muted); }
.fn-show-player { margin-top: 8px; }
.fn-tag { font: 600 10.5px var(--iv-mono); letter-spacing: .08em; text-transform: uppercase; padding: 3px 7px; border-radius: 5px; background: var(--iv-chip); color: var(--iv-soft); }
.fn-tag--gift { background: rgba(184,74,20,.1); color: var(--iv-highlight); }
/* The plan tags: Pro on the editor's gold (its PRO badge), Free a plain gray. */
.fn-tag--pro { background: #e0b84a; color: #14100e; cursor: help; }
.fn-tag--free { background: #dfe3e8; color: #3d4650; cursor: help; }
.fn-name-tag { margin-left: 12px; vertical-align: 6px; font-size: 11px; padding: 4px 8px; letter-spacing: .08em; }
.fn-group-title .fn-tag { margin-left: 8px; vertical-align: 1px; }
.fn-flow-tag { margin-left: 7px; font-size: 9.5px; padding: 2px 5px; }
.fn-offer-lead { margin: 0; font-size: 15px; line-height: 1.5; color: var(--iv-soft); }
.fn-table { width: 100%; border-collapse: collapse; }
.fn-table th, .fn-table td { padding: 11px 0; border-top: 1px solid var(--iv-line); vertical-align: middle; }
.fn-table thead th { padding: 8px 0; border-top: 0; }
.fn-table th[scope="row"] { padding-right: 14px; text-align: left; font-weight: 400; }
.fn-table td, .fn-table thead th:not(:first-child) { width: 68px; text-align: center; font-size: 13px; color: var(--iv-muted); }
.fn-table .fn-td-pro { background: rgba(224,184,74,.12); }
.fn-table thead .fn-td-pro { border-radius: 10px 10px 0 0; }
.fn-table-free tr:last-child .fn-td-pro { border-radius: 0 0 10px 10px; }
.fn-table-free tr:first-child > * { border-top: 2px solid rgba(20,23,27,.22); }
.fn-table .fn-tag { cursor: default; }
.fn-row-title { display: block; font-size: 15px; line-height: 1.35; font-weight: 700; color: var(--iv-ink); }
.fn-row-title { margin-right: -4px; }
.fn-row-title .fn-tag { margin-right: 4px; white-space: nowrap; vertical-align: 1px; }
.fn-row-text { display: block; margin-top: 2px; font-size: 13.5px; line-height: 1.45; color: var(--iv-soft); }
.fn-yes { display: inline-block; width: 18px; height: 18px; vertical-align: middle; background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M5 12.5l4.5 4.5L19 7.5' fill='none' stroke='%2314171b' stroke-width='2.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / contain no-repeat; }
.fn-no { display: inline-block; width: 12px; height: 2px; vertical-align: middle; border-radius: 1px; background: #a3abb4; }
.fn-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (max-width: 560px) {
  .fn-table th[scope="row"] { padding-right: 8px; }
  .fn-table td, .fn-table thead th:not(:first-child) { width: 50px; font-size: 12px; }
  .fn-table td.fn-td-pro, .fn-table thead th.fn-td-pro { width: 44px; }
}
/* After the steps: back to the questions' width, centred. */
.fn-plan-end { width: 100%; max-width: 600px; align-self: center; display: flex; flex-direction: column; gap: 18px; padding-top: 12px; }
.fn-tool { margin: 0; font-size: 14px; line-height: 1.5; color: var(--iv-muted); }

.fn-trial { display: flex; gap: 12px; align-items: flex-start; padding: 14px 16px; border-radius: 12px; background: rgba(11,107,120,.07); font-size: 15px; line-height: 1.5; color: var(--iv-soft); }
.fn-trial strong { color: var(--iv-ink); }
.fn-trial-dot { flex: none; width: 10px; height: 10px; margin-top: 6px; border-radius: 50%; background: var(--iv-link); }

.fn-offer { display: flex; flex-direction: column; gap: 12px; padding: 22px; border-radius: 14px; border: 1px solid var(--iv-line); background: #fff; }
.fn-offer-head { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.fn-offer-tag { font: 600 11px var(--iv-mono); letter-spacing: .1em; text-transform: uppercase; padding: 4px 8px; border-radius: 5px; background: var(--iv-highlight); color: #fff; }
.fn-periods { display: flex; flex-direction: column; gap: 8px; }
.fn-period { display: flex; align-items: center; gap: 12px; width: 100%; padding: 14px 16px; border-radius: 10px; border: 1px solid var(--iv-line); background: #fff; cursor: pointer; text-align: left; font: inherit; color: var(--iv-ink); }
.fn-period.on { border-color: var(--iv-ink); box-shadow: inset 0 0 0 1px var(--iv-ink); }
.fn-period-radio { flex: none; width: 18px; height: 18px; border-radius: 50%; border: 2px solid #b8bfc7; }
.fn-period.on .fn-period-radio { border-color: var(--iv-ink); box-shadow: inset 0 0 0 4px #fff; background: var(--iv-ink); }
.fn-period-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fn-period-label { font-size: 16px; font-weight: 700; }
.fn-period-note { font-size: 13.5px; line-height: 1.4; color: var(--iv-muted); }
.fn-period-price { margin-left: auto; white-space: nowrap; font-size: 14px; color: var(--iv-muted); }
.fn-period-price s { font-size: 14px; }
.fn-period-price strong { font-size: 24px; font-weight: 800; letter-spacing: -.03em; color: var(--iv-ink); }
.fn-guarantee { margin: 0; text-align: center; font-size: 14px; line-height: 1.45; color: var(--iv-soft); }
.fn-offer-fine { margin: 0; font-size: 14px; line-height: 1.5; color: var(--iv-soft); }
/* Sits right on the button, closer than the card's own gap. */
.fn-offer-ends { margin: 4px 0 -4px; text-align: center; text-wrap: balance; font-size: 15px; line-height: 1.4; font-weight: 700; color: var(--iv-highlight); }
.fn-offer-btn { min-height: 50px; font-size: 16px; }
.fn-offer-note { margin: 0; font-size: 14px; color: var(--iv-soft); }

.fn-cta {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 20px 32px;
  margin-top: 8px; padding: 32px 36px; border-radius: 16px; background: var(--iv-ink); color: #fff;
}
.fn-cta-text { flex: 1 1 320px; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.fn-cta-title { margin: 0; font-size: 28px; line-height: 1.15; font-weight: 800; letter-spacing: -.03em; color: #fff; }
.fn-cta-note { margin: 0; font-size: 15px; line-height: 1.5; color: rgba(255,255,255,.72); }
.fn-cta-btn {
  flex: none; display: inline-flex; align-items: center; justify-content: center; gap: 10px; min-height: 58px; padding: 0 28px; box-sizing: border-box; max-width: 100%;
  border-radius: 10px; background: #fff; color: var(--iv-ink); text-decoration: none; font: 700 17px Inter, system-ui, sans-serif;
}
.fn-cta-btn:hover { background: #eef1f4; color: var(--iv-ink); }
.fn-cta-btn:focus-visible { outline: 2px solid #fff; outline-offset: 3px; }
.fn-redo { align-self: center; font-size: 14px; color: var(--iv-muted); }

@media (max-width: 560px) {
  .fn-cta { padding: 24px; }
  .fn-offer { padding: 18px 14px; }
  .fn-cta-title { font-size: 23px; }
  .fn-cta-btn { width: 100%; }
  /* The strip runs down on a phone: each step under the last, an arrow
     down between them under the number. */
  .fn-flow { flex-direction: column; align-items: flex-start; gap: 0; }
  .fn-flow li { flex-wrap: wrap; font-size: 14px; }
  .fn-flow li:not(:last-child)::after {
    flex-basis: 100%; width: auto; height: 18px; margin: 4px 0;
    background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 18'%3E%3Cpath d='M6 1v15M2 12l4 4 4-4' fill='none' stroke='%2356606b' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") 6px center / 12px 18px no-repeat;
  }
  .fn-shows { gap: 36px; }
  .fn-show { gap: 16px; }
  .fn-show-name { font-size: 24px; }
  .fn-show-why { font-size: 15px; }
  .fn-period { padding: 12px; gap: 10px; }
  .fn-period-price strong { font-size: 20px; }
}
</style>
