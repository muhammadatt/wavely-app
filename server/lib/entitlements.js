/**
 * Server-side enforcement of the shared feature table (src/auth/plans.js).
 *
 * Only `server: true` features are enforced, and only here: these are the ones
 * that spend server time, which is the resource gating exists to protect.
 *
 * A request that is not entitled is still served when the feature allows its
 * caller a PREVIEW and the uploaded audio is short (≤ FREE_PREVIEW_SECONDS) —
 * so the result can be heard on a clip before paying, while a whole chapter's
 * worth of analysis stays Pro. The duration is DECODED from the upload, never
 * taken from the client. Most previews need an account (`preview: 'account'`);
 * a signed-out caller is then refused before the upload is read.
 *
 * With accounts not configured on this server the gate is a pass-through:
 * exactly the pre-accounts behaviour, matching a frontend built without them.
 */

import { unlink } from 'fs/promises'
import { hasFeature, allowsPreview, requiredPlan, FEATURES, FREE_PREVIEW_SECONDS } from '../../src/auth/plans.js'
import { probeFile } from './ffmpeg.js'
import { resolvePlan, FREE_PLAN } from './plans.js'
import { isMissingTable } from './supabaseAdmin.js'

/** Slack on the preview limit: encoders pad, and 30.02 s is not a whole file. */
const PREVIEW_TOLERANCE_S = 0.5

/** Decoded duration in seconds, or null if it cannot be read. */
export async function probeDurationS(filePath) {
  try {
    const info = await probeFile(filePath)
    const candidates = [
      Number(info?.format?.duration),
      ...(info?.streams ?? []).filter(s => s.codec_type === 'audio').map(s => Number(s.duration)),
    ].filter(Number.isFinite)
    return candidates.length ? Math.max(...candidates) : null
  } catch {
    return null
  }
}

/**
 * userId -> plan, cached briefly. A gated route is hit in bursts (analyse,
 * tweak, analyse again), and one subscriptions read per burst is plenty.
 * Billing drops a user's entry (`planFor.invalidate`) whenever it syncs their
 * subscription, so an upgrade or cancellation lands at once; `ttlMs` only
 * bounds a change made behind the server's back (a hand-edited row).
 */
export function createPlanResolver(admin, { ttlMs = 60_000, freeTtlMs = 10_000, now = Date.now } = {}) {
  const cache = new Map()
  async function planFor(userId) {
    const hit = cache.get(userId)
    if (hit && now() < hit.until) return hit.plan
    const { data, error } = await admin
      .from('subscriptions')
      .select('plan, status')
      .eq('user_id', userId)
    if (error) throw new Error(`plan lookup failed: ${error.message}`)
    let { plan } = resolvePlan(data ?? [])
    // A free answer is kept only briefly: an invite trial is claimed in the
    // database (claim_invite_trial), which never tells this server.
    let until = now() + ttlMs
    if (plan === FREE_PLAN) {
      // No subscription grants anything: a plan grant (the invite trial) may.
      const grants = await admin
        .from('plan_grants')
        .select('plan, starts_at, ends_at')
        .eq('user_id', userId)
      if (grants.error && !isMissingTable(grants.error)) throw new Error(`plan lookup failed: ${grants.error.message}`)
      let grant
      ;({ plan, grant } = resolvePlan([], grants.data ?? [], now()))
      // A trial stops at its own end, not up to a TTL later.
      until = grant ? Math.min(until, Date.parse(grant.ends_at)) : now() + Math.min(ttlMs, freeTtlMs)
    }
    cache.set(userId, { plan, until })
    if (cache.size > 10_000) cache.delete(cache.keys().next().value)
    return plan
  }
  /** Forget a user's cached plan — billing calls this when a subscription changes. */
  planFor.invalidate = (userId) => cache.delete(userId)
  return planFor
}

function bearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.get?.('authorization') ?? req.headers?.authorization ?? '')
  return match ? match[1].trim() : null
}

/**
 * Build the gate factory.
 *
 * `gate(featureOf)` returns middleware that must run AFTER multer (it reads
 * `req.file`). `featureOf(req)` names the feature, or null to let the route
 * deal with the request (an unknown kind, say). On refusal the upload is
 * deleted here, since the route's own cleanup never runs, and the response is
 * a body the client can act on:
 *   402 { error, code: 'upgrade_required', feature, requires, previewSeconds }
 *   401 { error, code: 'sign_in_required', feature, requires }  — signed out,
 *       for a feature any account unlocks, or with no preview open to them
 *
 * `gate.signIn(featureOf)` runs BEFORE multer: when a signed-out caller could
 * not use the feature at all — not even its preview — it answers 401 without
 * reading the body, so an anonymous flood never reaches the disk.
 * It leaves `req.user` set (null when signed out) for the gate to reuse.
 *
 * Both refuse a BLOCKED account (`isBlocked`, lib/usage.js) with 403:
 *   { error, code: 'account_blocked' }
 * — `gate.signIn` before the upload, the gate after it for routes without
 * `gate.signIn` in front.
 *
 * For the request log and the usage record (lib/requestLog.js) the gate also
 * sets `req.feature` and, when there is an upload, `req.audioSeconds` (the
 * decoded duration, probed once and shared with the preview check).
 */
export function createEntitlementGate({ verify, planFor, isBlocked = null, probeDuration = probeDurationS }) {
  const enabled = !!(verify && planFor)

  /** The caller's user, or null. Set once per request on `req.user`. */
  async function identify(req) {
    if (req.user !== undefined) return req.user
    const token = bearerToken(req)
    req.user = null
    if (token) {
      try {
        req.user = await verify(token)
      } catch {
        // invalid or expired token: as signed out
      }
    }
    return req.user
  }

  function refuseSignIn(res, featureId) {
    const requires = requiredPlan(featureId)
    const label = FEATURES[featureId].label
    res.set?.('WWW-Authenticate', 'Bearer')
    return res.status(401).json({
      error: requires === 'free'
        ? `Log in to use ${label.toLowerCase()} — any free account will do.`
        : `Log in to use ${label}.`,
      code: 'sign_in_required',
      feature: featureId,
      requires,
    })
  }

  function refuseBlocked(res) {
    return res.status(403).json({
      error: 'This account has been suspended from server processing. Contact support if you think this is a mistake.',
      code: 'account_blocked',
    })
  }

  async function blocked(user) {
    return !!(user && isBlocked && await isBlocked(user.id))
  }

  /** Decoded duration of the upload, probed at most once per request. */
  async function audioSeconds(req) {
    if (req.audioSeconds === undefined) {
      req.audioSeconds = req.file?.path ? await probeDuration(req.file.path) : null
    }
    return req.audioSeconds
  }

  /** Nothing in this feature is open to a signed-out caller. */
  const closedToSignedOut = featureId => !hasFeature(null, featureId) && !allowsPreview(featureId, null)

  function gate(featureOf) {
    return async (req, res, next) => {
      if (!enabled) return next()
      const featureId = featureOf(req)
      if (!featureId) return next()
      req.feature = featureId

      let plan = null
      const user = await identify(req)
      if (await blocked(user)) {
        if (req.file?.path) await unlink(req.file.path).catch(() => {})
        return refuseBlocked(res)
      }
      if (user) {
        plan = await planFor(user.id).catch(err => {
          // A database hiccup must not lock a paying user out of a preview,
          // nor hand them the full feature: treat as free, which still
          // leaves the preview path open.
          console.error('[entitlements]', err.message)
          return FREE_PLAN
        })
      }

      if (hasFeature(plan, featureId)) {
        req.entitlement = { plan, mode: 'full' }
        await audioSeconds(req)  // for the usage record only; never refuses
        return next()
      }

      if (!user && closedToSignedOut(featureId)) {
        if (req.file?.path) await unlink(req.file.path).catch(() => {})
        return refuseSignIn(res, featureId)
      }

      const preview = allowsPreview(featureId, plan)
      if (preview && req.file?.path) {
        const duration = await audioSeconds(req)
        if (duration != null && duration <= FREE_PREVIEW_SECONDS + PREVIEW_TOLERANCE_S) {
          req.entitlement = { plan, mode: 'preview' }
          return next()
        }
      }

      if (req.file?.path) await unlink(req.file.path).catch(() => {})
      const requires = requiredPlan(featureId)
      // Any account unlocks it, so the caller is signed out: the answer is a
      // sign-in, not a plan. 401 rather than 402, so the client opens the
      // sign-in dialog instead of the upgrade prompt.
      if (requires === 'free') return refuseSignIn(res, featureId)
      const needs = `a ${requires === 'pro' ? 'Pro' : requires} plan`
      res.status(402).json({
        error: preview
          ? `${FEATURES[featureId].label} on more than ${FREE_PREVIEW_SECONDS} seconds of audio needs ${needs}.`
          : `${FEATURES[featureId].label} needs ${needs}.`,
        code: 'upgrade_required',
        feature: featureId,
        requires,
        previewSeconds: preview ? FREE_PREVIEW_SECONDS : null,
      })
    }
  }

  gate.signIn = function signIn(featureOf) {
    return async (req, res, next) => {
      if (!enabled) return next()
      const featureId = featureOf(req)
      if (!featureId) return next()
      req.feature = featureId
      const user = await identify(req)
      if (await blocked(user)) return refuseBlocked(res)
      if (user || !closedToSignedOut(featureId)) return next()
      return refuseSignIn(res, featureId)
    }
  }

  return gate
}

/** The no-accounts gate: lets everything through. */
export const openGate = () => (_req, _res, next) => next()
openGate.signIn = openGate
