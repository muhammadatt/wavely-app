<script setup>
/**
 * The invite offer, shown again in the editor at the moments it means the
 * most: after the first chain Apply of the trial, and in its last two days
 * (src/auth/offerMoments.js). One card at a time, each moment once per
 * account; the button opens the upgrade dialog, which carries the offer.
 * Nothing shows without a real price and coupon behind it (pricedOffer).
 */
import { computed, ref, watch, onMounted, onUnmounted } from 'vue'
import { useAuth } from '../composables/useAuth.js'
import { useBilling } from '../composables/useBilling.js'
import { activeOffer, pricedOffer, deadlineLabel, guaranteeLine } from '../auth/offers.js'
import { formatPrice } from '../auth/billing.js'
import { offerMoment, offerMomentText, readSeen, markSeen, onChainApplied } from '../auth/offerMoments.js'

const auth = useAuth()
const billing = useBilling()
const storage = typeof localStorage === 'undefined' ? null : localStorage

const userId = computed(() => auth.user?.value?.id ?? null)
const open = computed(() => activeOffer(auth.state.account))
const priced = computed(() => pricedOffer(billing.state.prices, billing.state.offers, auth.state.account))
const moment = ref(null)

async function consider(trigger) {
  if (!open.value || !userId.value || moment.value || auth.state.upgradeFor) return
  const m = offerMoment(open.value, trigger, readSeen(storage, userId.value))
  if (!m) return
  if (!priced.value) await billing.loadPrices().catch(() => {})
  if (!priced.value) return
  markSeen(storage, userId.value, m)
  moment.value = m
}

let stop = () => {}
onMounted(() => { stop = onChainApplied(() => consider('chainApplied')) })
onUnmounted(() => stop())
// The account lands after the editor: check the "ending" moment then.
watch(() => [userId.value, open.value?.endsAt?.getTime()], () => consider('check'), { immediate: true })
// Paid in another tab: the card has nothing left to sell.
watch(open, (o) => { if (!o) moment.value = null })

const text = computed(() => {
  const p = priced.value
  if (!moment.value || !p) return null
  const cheapest = Math.min(...p.options.map(o => o.firstPerMonth))
  return offerMomentText(moment.value, {
    percentOff: p.percentOff,
    cheapest: formatPrice(cheapest, p.currency),
    deadline: deadlineLabel(p.endsAt),
  })
})
const guarantee = computed(() => guaranteeLine(priced.value))

function keep() {
  moment.value = null
  auth.openUpgrade()
}
function dismiss() {
  moment.value = null
}
</script>

<template>
  <div v-if="text" class="offer" role="status" data-testid="offer-notice">
    <div class="offer-eyebrow">{{ text.eyebrow }}</div>
    <div class="offer-title">{{ text.title }}</div>
    <div class="offer-line">{{ text.body }}</div>
    <div v-if="guarantee" class="offer-line offer-line--quiet">{{ guarantee }}.</div>
    <div class="offer-actions">
      <button type="button" class="offer-keep" @click="keep">{{ text.action }}</button>
      <button type="button" class="offer-link" @click="dismiss">Not now</button>
    </div>
  </div>
</template>

<style scoped>
/* Bottom LEFT: resumed server jobs (ServerJobsNotice) own the right. */
.offer {
  position: fixed;
  left: 16px;
  bottom: 16px;
  z-index: 45;
  width: min(340px, calc(100vw - 32px));
  padding: 14px 16px;
  border-radius: 14px;
  background: #161b22;
  border: 1px solid rgba(224, 184, 74, .35);
  box-shadow: 0 12px 32px rgba(0, 0, 0, .45);
  font-family: 'Inter', sans-serif;
}
.offer-eyebrow {
  font: 600 10.5px 'JetBrains Mono', ui-monospace, monospace;
  letter-spacing: .1em;
  text-transform: uppercase;
  color: #e0b84a;
}
.offer-title { margin-top: 4px; font-size: 14.5px; font-weight: 700; color: #eaf6f8; }
.offer-line { margin-top: 6px; font-size: 12.5px; line-height: 1.45; color: rgba(255, 255, 255, .68); }
.offer-line--quiet { color: rgba(255, 255, 255, .5); }
.offer-actions { margin-top: 12px; display: flex; align-items: center; gap: 14px; }
.offer-keep {
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: 10px;
  background: #e0b84a;
  color: #14100e;
  font: 700 12.5px 'Inter', sans-serif;
  cursor: pointer;
}
.offer-link {
  border: none;
  background: none;
  padding: 0;
  font: 600 12px 'Inter', sans-serif;
  color: rgba(255, 255, 255, .55);
  text-decoration: underline;
  cursor: pointer;
}
</style>
