/**
 * When the editor puts the invite offer in front of someone a second time
 * (owner, December 2026). The plan screen shows the offer before the visitor
 * has used anything, and the offer only means something once they have heard
 * their own recording through a chain, so the editor shows it again at two
 * moments, each ONCE per account:
 *
 *   chain    right after their first chain Apply during the trial
 *   ending   the trial (and so the offer) ends within ENDING_WINDOW_MS
 *
 * Pure: the card (OfferNotice.vue) supplies the account's open offer, what it
 * has already shown (kept per account in localStorage) and the clock.
 */

/** How close to the trial's end the "ending" card may show. */
export const ENDING_WINDOW_MS = 2 * 86_400_000

/**
 * The moment to show now, or null.
 * @param {object|null} offer    activeOffer() — null when there is nothing open
 * @param {'chainApplied'|'check'} trigger
 * @param {{chain?: boolean, ending?: boolean}} seen
 */
export function offerMoment(offer, trigger, seen = {}, now = Date.now()) {
  if (!offer) return null
  if (trigger === 'chainApplied' && !seen.chain) return 'chain'
  const left = new Date(offer.endsAt).getTime() - now
  if (!seen.ending && left > 0 && left <= ENDING_WINDOW_MS) return 'ending'
  return null
}

/** The storage key for what one account has been shown. */
export const seenKey = userId => `wavely:offer-moments:${userId}`

/** Reads what an account has been shown; never throws. */
export function readSeen(storage, userId) {
  try {
    const v = JSON.parse(storage?.getItem(seenKey(userId)) ?? '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

/** Records that `moment` was shown to an account; never throws. */
export function markSeen(storage, userId, moment) {
  try {
    storage?.setItem(seenKey(userId), JSON.stringify({ ...readSeen(storage, userId), [moment]: true }))
  } catch { /* private mode: it may show again, which is harmless */ }
}

// A chain Apply finishing (usePluginChain) is the editor's one signal here.
const listeners = new Set()
export function onChainApplied(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
export function notifyChainApplied() {
  for (const fn of listeners) fn()
}

/**
 * The card's words for a moment: Pro as a whole, like the onboarding offer
 * (owner, December 2026: "Keep my chain" was unclear). `cheapest` is the lowest
 * first-year price per month already formatted ("$4.50"), `deadline` a
 * deadlineLabel().
 */
export function offerMomentText(moment, { percentOff, cheapest, deadline }) {
  const price = `${percentOff}% off your first year, from ${cheapest}/mo`
  const action = `Get Pro for ${percentOff}% off`
  if (moment === 'chain') {
    return {
      eyebrow: 'Pro trial',
      title: 'You just applied a whole chain at once',
      body: `The Effect Chain is part of Pro, with VoxPressor, DeReverb and more. ${price}.`,
      action,
    }
  }
  return {
    eyebrow: 'Pro trial',
    title: `Your Pro trial ends ${deadline}`,
    body: `Keep the Effect Chain, VoxPressor, DeReverb and more. ${price}.`,
    action,
  }
}
