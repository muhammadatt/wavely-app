/**
 * Plans and the features they unlock — ONE table, read by the browser and the
 * API server alike (the server imports this file, as it does src/audio/presets.js).
 *
 * Two copies of an entitlement rule drift, and the drift is invisible until a
 * Pro user is refused by the server for something the UI just offered them.
 *
 * The ladder:
 *
 *   null    signed out (or accounts off — see `gatingActive`)
 *   'free'  any account
 *   'pro'   a paid subscription
 *
 * A feature names the LOWEST rung that may use it; every rung above inherits it.
 * Adding a paid tier is a new rung in PLAN_ORDER and, where it differs, a
 * `requires` change here — nothing else in the app hard-codes a plan name.
 *
 * ⚠ BROWSER-SIDE GATES ARE PRODUCT LIMITS, NOT SECURITY. The DSP for client
 * plugins ships to every visitor; hiding Apply stops honest use, not a
 * determined one. Only `server: true` features are enforced, by the API.
 */

/** Plans in rank order, lowest first. */
export const PLAN_ORDER = ['free', 'pro']

export const PLAN_LABELS = { free: 'Free', pro: 'Pro' }

/**
 * Server features that RENDER audio may be run by anyone on a short clip, so the
 * result can be HEARD before it is paid for — the preview-before-paywall rule —
 * while a whole file's worth of server time stays a Pro thing. The server
 * re-checks the decoded duration rather than trusting the client.
 *
 * Analysis-only routes (Auto Leveler's VAD, the Sibilance Editor's events) are
 * NOT gated this way: they return measurements, the DSP that uses them runs in
 * the browser, and a 30 s analysis made both plugins useless on the chapters
 * they exist for. They need an account (`audioAnalysis`) and nothing more, up
 * to a size cap (server/routes/analyze.js); only their Apply is Pro.
 */
export const FREE_PREVIEW_SECONDS = 30

/**
 * id -> { requires, label, server?, preview?, offline? }
 *
 *   requires  lowest plan that may use it ('free' = any account)
 *   server    enforced by the API, not just hidden in the UI
 *   preview   who else may run it on ≤ FREE_PREVIEW_SECONDS of audio:
 *               'account'  any signed-in user (signed out: sign in first)
 *               'anyone'   signed out too
 *   offline   an OFFLINE process (settings → process → undo), not a real-time
 *             plugin: there is nothing to preview, so the whole plugin is the
 *             feature, not just its Apply — and no "preview is free" promise
 *
 * Server time spent on a signed-out visitor is spent on someone who cannot be
 * rate-limited by anything but their IP, so a preview needs an account unless
 * the feature IS the first-run experience (mastering).
 */
export const FEATURES = {
  // Anything stored against the user needs somewhere to store it.
  savePresets: { requires: 'free', label: 'Saving presets' },

  // Real-time plugins: full preview for everyone, Apply needs Pro.
  pluginChainApply: { requires: 'pro', label: 'The Effect Chain' },
  // A shared before / after (`/s/<id>`): its processed take is downloadable
  // from the listen page, so it is the chain's output leaving the editor —
  // Pro, like the chain's Apply. Enforced by the database too (the shares
  // table's insert policy, supabase/migrations/20261125000000_shares.sql).
  shareListen: { requires: 'pro', label: 'Sharing a before / after' },

  // Server ANALYSIS, browser DSP: the analysis needs any account (any length,
  // up to the analyze route's cap) — a sign-in, never a payment; Apply needs Pro.
  audioAnalysis: { requires: 'free', label: 'Audio analysis', server: true },
  sibilanceEditor: { requires: 'pro', label: 'Sibilance Editor' },
  voxPressor: { requires: 'pro', label: 'VoxPressor' },

  // OFFLINE processes: set up, process the selection, undo if it is wrong.
  // Their changes are not something a free preview demonstrates (a 30 s
  // denoise audition, a phrase-level gain ride heard in real time), so they
  // are Pro outright. Auto Leveler's analysis still goes through the
  // `audioAnalysis` route; the browser asks for `autoLevel` before it calls it.
  autoLevel: { requires: 'pro', label: 'Auto Leveler', offline: true },
  noiseReduction: { requires: 'pro', label: 'Noise Reduction', server: true, offline: true },
  // In the browser (WPE on worker threads), but offline like the two above.
  dereverb: { requires: 'pro', label: 'Dereverb', offline: true },

  // Server RENDERING: Pro, with a short preview for any other account.
  spotEffects: { requires: 'pro', label: 'Server spot effects', server: true, preview: 'account' },

  // The preset mastering chain: any account, so the whole-file result stays
  // free while the most expensive server work is tied to a sign-in. Signed-out
  // visitors still get the preview on a short clip.
  mastering: { requires: 'free', label: 'Mastering', server: true, preview: 'anyone' },
}

/** Rank of a plan: -1 signed out, 0 free, 1 pro… Unknown plans rank as signed out. */
export function planRank(plan) {
  return plan == null ? -1 : PLAN_ORDER.indexOf(plan)
}

/** Lowest plan that unlocks `featureId`. Throws on an unknown id — a typo must not open a gate. */
export function requiredPlan(featureId) {
  const feature = FEATURES[featureId]
  if (!feature) throw new Error(`Unknown feature: ${featureId}`)
  return feature.requires
}

/** May a user on `plan` (null = signed out) use `featureId`? */
export function hasFeature(plan, featureId) {
  const need = planRank(requiredPlan(featureId))
  const have = planRank(plan)
  return have >= 0 && have >= need
}

/** Does the feature have a short-clip preview at all (for someone)? */
export function hasPreview(featureId) {
  requiredPlan(featureId)
  return FEATURES[featureId].preview != null
}

/** Does its preview need a signed-in user? */
export function previewNeedsAccount(featureId) {
  requiredPlan(featureId)
  return FEATURES[featureId].preview === 'account'
}

/** May a non-entitled user on `plan` (null = signed out) run it on a short clip? */
export function allowsPreview(featureId, plan) {
  requiredPlan(featureId)
  const preview = FEATURES[featureId].preview
  return preview === 'anyone' || (preview === 'account' && planRank(plan) >= 0)
}

/** Is it an offline process, gated whole rather than at Apply? */
export function isOffline(featureId) {
  requiredPlan(featureId)
  return FEATURES[featureId].offline === true
}

/**
 * What stands between a user and a feature:
 *   null        nothing
 *   'signIn'    needs an account (signed out; the feature is free-tier)
 *   'upgrade'   needs a higher plan (signed out users are told to upgrade too,
 *               since signing in alone would not be enough)
 */
export function blockerFor(plan, featureId) {
  if (hasFeature(plan, featureId)) return null
  return requiredPlan(featureId) === 'free' ? 'signIn' : 'upgrade'
}
