# User Accounts — Setup and Architecture

> Status: sign-in, `GET /api/me`, plans and feature gating, presets in the
> account, and Stripe billing (Checkout, the customer portal, webhooks) are
> built. Billing is off until its env vars are set; until then the upgrade
> prompt's button reads "coming soon".

## How it fits together

```
Browser (Vercel)                        API server (Linux)                Supabase
────────────────                        ──────────────────                ────────
supabase-js ── sign in / sign up ─────────────────────────────────────▶  Auth
   │  session (access token, refresh) kept in localStorage
   │
   └─ GET /api/me ─ Authorization: Bearer <access token> ─▶ verify JWT locally
                                                             (project JWKS)
                                                            read profile +   ──▶ Postgres
                                                            subscriptions        (service key)
                                         ◀─ { user, plan, subscription } ──
```

- **Supabase Auth** owns identity: email + password, magic link, password reset,
  and any OAuth providers you enable.
- **The API server** never sees a password. It verifies the access token's
  signature against the project's public keys (cached, no per-request call to
  Supabase) and reads the account with the service key.
- **The plan comes from the server, never the browser.** It is derived from the
  `subscriptions` table (`server/lib/plans.js`): no entitled subscription means
  `free`. Stripe webhooks (a later step) will be the only writer of that table.
- **Bearer tokens, not cookies**, because pre-production runs the frontend and
  API on different domains. The same code works unchanged once production puts
  them on one domain.

### Accounts are off until configured

With the Supabase variables unset, the frontend creates no client, makes no auth
requests and shows no sign-in button; the server answers `/api/me` with 503.
Every existing feature works signed out, with or without accounts configured.

## Setup

### 1. Supabase project

1. Create a project at supabase.com (one per environment is simplest: e.g.
   `wavely-staging`, `wavely-prod`).
2. Apply the schema — every file in `supabase/migrations/`, in name order
   (`…_accounts.sql`, `…_user_presets.sql`, … `…_signup_attribution.sql`) — via the Supabase CLI
   (`supabase link` then `supabase db push`) or by pasting each into the SQL
   editor.
3. **Authentication → URL Configuration**
   - *Site URL*: the app's main URL, e.g. `https://app.example.com`.
   - *Redirect URLs*: every origin the app is served from. Email links and OAuth
     return to the page the user started on, so include:
     - `http://localhost:5173/**` (local dev)
     - your staging URL, e.g. `https://staging.example.com/**`
     - Vercel previews, e.g. `https://*-<team>.vercel.app/**`

     The `/**` matters, production included (`https://crisp.fm/**`): a page that
     matches nothing here is sent to the *Site URL* with no error. An invite
     (`/hi/@name`) then lands in the editor; `src/invite/pendingInvite.js`
     forwards it back, but only in the browser that signed up.
4. **Authentication → Providers**: email is on by default. Decide whether to
   require email confirmation (recommended for production). For Google, add the
   OAuth client ID/secret there, then set `VITE_AUTH_PROVIDERS=google` below.
5. **Authentication → Emails / SMTP**: the built-in mailer is heavily rate
   limited and meant for testing. Configure custom SMTP (Resend, Postmark, SES…)
   before real users sign up.
6. **Authentication → Emails → Templates**: paste the branded templates from
   `supabase/templates/` (dark crisp.fm card, cyan button, plain-link fallback).
   They are generated from one layout by `node scripts/build-auth-emails.mjs`.
   Edit the script, not the HTML. The logo loads from
   `{{ .SiteURL }}/crisp-fm-logo.png`, so the *Site URL* must be the public app
   origin. A localhost Site URL shows the alt text instead of the logo.

   | Template | File | Subject |
   |---|---|---|
   | Confirm signup | `confirm-signup.html` | Confirm your crisp.fm account |
   | Invite user | `invite.html` | You’re invited to crisp.fm |
   | Magic link | `magic-link.html` | Your crisp.fm sign-in link |
   | Change email address | `change-email.html` | Confirm your new email for crisp.fm |
   | Reset password | `reset-password.html` | Reset your crisp.fm password |
   | Reauthentication | `reauthentication.html` | Your crisp.fm verification code |
   | Password changed (security notification) | `password-changed.html` | Your crisp.fm password was changed |
   | Email changed (security notification) | `email-changed.html` | Your crisp.fm email was changed |

   The two security notifications are off by default; turn them on under the
   same page if wanted.

### 2. Frontend env (Vercel project settings, or `.env.local` for dev)

| Variable | Value |
|---|---|
| `VITE_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | the project's publishable key (`sb_publishable_…`). The legacy anon key also works, as `VITE_SUPABASE_ANON_KEY`. Public by design. |
| `VITE_AUTH_PROVIDERS` | optional, e.g. `google` — only providers enabled in the dashboard |
| `VITE_API_BASE_URL` | the API server's origin when it is on another domain, e.g. `https://api.crisp.fm`. Vite inlines it at build time, so redeploy after changing it. |
| `VITE_PLAUSIBLE_SRC` | optional, **Production only**: the script URL from Plausible's install snippet (`https://plausible.io/js/pa-….js`). Added to every page at build time; unset = no analytics. See [Analytics](#analytics-plausible). |
| `VITE_PLAUSIBLE_DOMAIN` | only with Plausible's OLDER snippet (`…/js/script.js` + `data-domain`): that domain |

### 3. API server env (`server/.env`)

| Variable | Value |
|---|---|
| `SUPABASE_URL` | same project URL |
| `SUPABASE_SECRET_KEY` | the secret key (`sb_secret_…`), or the legacy `SUPABASE_SERVICE_ROLE_KEY`. **Server only — it bypasses row-level security.** |
| `SUPABASE_JWT_SECRET` | only if the project still signs tokens with the legacy HS256 secret. Projects on asymmetric JWT signing keys need nothing here. |
| `CORS_ORIGINS` | comma-separated exact frontend origins, e.g. `https://app.example.com,https://staging.example.com`. Unset falls back to the localhost dev origins, so it **must** be set in production. |
| `HOST` | interface Node listens on. Default `127.0.0.1`: only the reverse proxy on the same machine can reach it, which is what makes the per-IP rate limits trustworthy (`trust proxy` believes `X-Forwarded-For`). Point the proxy at `http://127.0.0.1:3001`. Set `0.0.0.0` only when the proxy runs on another host or container, and firewall the port to it. |
| `MAX_CONCURRENT_JOBS` / `MAX_QUEUED_JOBS` / `MAX_JOBS_PER_CLIENT` | mastering job queue (defaults 2 / 10 / 2) |
| `MAX_CONCURRENT_ANALYSES` / `MAX_ANALYSES_PER_CLIENT` | shared limit on `/api/spot` and `/api/analyze` (defaults 4 / 2). Full is refused (503 / 429) before the upload, never queued |
| `SUBPROCESS_TIMEOUT_MS` / `PROBE_TIMEOUT_MS` | kill limits for pipeline processes (defaults 60 min / 2 min) |
| `UPLOAD_MAX_BYTES` / `UPLOAD_MAX_SIGNED_OUT_BYTES` | largest resumable upload, for an account / signed out (defaults 1.5 GB — an hour of stereo float WAV — / 32 MB, past a 30 s preview) |
| `UPLOAD_MAX_ACTIVE_PER_CLIENT` / `UPLOAD_MAX_BYTES_PER_CLIENT` | uploads one caller may have unfinished or untaken, and their total bytes (defaults 3 / 3 GB) |
| `UPLOAD_MAX_TOTAL_BYTES` | all uploads together — the disk guard, 503 beyond it (default 20 GB) |
| `UPLOAD_TTL_MS` | an upload idle this long (no chunk, not taken) is deleted (default 60 min) |
| `USAGE_RETENTION_DAYS` | days of `usage_events` rows to keep; the server deletes older ones daily (default 90, `0` keeps all) |
| `CORS_ORIGIN_PATTERNS` | comma-separated regexes for origins you can't list, i.e. Vercel preview URLs, e.g. `^https://wavely-app(-[a-z0-9-]+)?\.vercel\.app$`. Anchor with `^…$`: the check is `pattern.test(origin)`, so an unanchored pattern matches anywhere in the string. |

CORS lives **only in Express** (`server/index.js`). If Apache or another proxy
fronts the API, do not add `Access-Control-*` headers there as well: the browser
rejects a response with duplicate `Access-Control-Allow-Origin` values. The
proxy just has to forward `Origin` and `OPTIONS` requests to Node, which
`ProxyPass /api` does. Restart the Node process after changing either variable.

Billing return URLs (Checkout and the customer portal) are checked against this
same allowlist, so a frontend origin missing here breaks billing as well as API
calls. A rejected origin is logged as `CORS rejected origin: …`.

## What's in the code

| Piece | Where |
|---|---|
| Schema, RLS, sign-up trigger | `supabase/migrations/20261020000000_accounts.sql` |
| Token verification, `optionalAuth` / `requireAuth` middleware | `server/lib/auth.js` |
| Plan resolution from subscriptions | `server/lib/plans.js` |
| Service-key client, account loader | `server/lib/supabaseAdmin.js` |
| `GET /api/me` | `server/routes/me.js` |
| Build-time switch and env | `src/auth/config.js` |
| Auth state machine (session, account, dialog) | `src/auth/authStore.js`, via `useAuth()` |
| Sign-in / sign-up / reset dialog | `src/components/AuthDialog.vue` |
| Top-bar account control | `src/components/AccountMenu.vue` |
| Plan/feature table (shared with the server) | `src/auth/plans.js` |
| Client entitlement checks | `src/auth/entitlements.js`, via `useEntitlements()` |
| Upgrade prompt | `src/components/UpgradeDialog.vue` |
| Server enforcement + free preview | `server/lib/entitlements.js` |
| Account preset storage | `src/auth/presetBackend.js`, `supabase/migrations/…_user_presets.sql` |
| Usage history, account blocking | `server/lib/usage.js`, `server/lib/requestLog.js`, `supabase/migrations/…_usage_and_blocking.sql` |
| Signup attribution (where a new account came from) | `src/platform/attribution.js`, `supabase/migrations/…_signup_attribution.sql` — see [below](#signup-attribution) |

### Database rules worth knowing

- `profiles`: one row per user, created by a trigger at sign-up. Users can read
  their own row and update **only** `display_name` (column privilege); the
  Stripe customer id is server-written.
- `subscriptions`: users can read their own rows; only the server writes them.
  Entitled statuses are `active`, `trialing` and `past_due` (the dunning window).
- `usage_events`: one row per served server-processing request; users can read
  their own rows, only the server writes them.
- `profiles.blocked_at` / `blocked_reason`: operator-only (outside the
  `display_name` column grant).
- `profiles.signup_*`: written once at sign-up (trigger or
  `record_signup_attribution`), readable by the user, writable by nobody after.

### Client behaviour worth knowing

- **OAuth runs in a popup**, not a redirect, so signing in never navigates the
  editor away from unsaved work. If the popup is blocked it falls back to a
  redirect (the unsaved-work guard still asks first).
- **Magic links and confirmation links open in a new tab**; the editor tab
  signs in too (supabase-js syncs tabs). Because the flow is PKCE, the link must
  be opened in the same browser it was requested from.
- `useAuth().getAccessToken()` returns the current token for calls to our API.
  The analysis and spot-effect calls send it (`src/api/serverError.js`).

## Plans and feature gating

**One table, `src/auth/plans.js`, read by both the app and the API server.**
Each feature names the lowest plan that unlocks it; higher plans inherit it.
The ladder is: signed out → `free` (any account) → `pro`.

| Feature id | Needs | What it gates | Enforced by |
|---|---|---|---|
| `savePresets` | account | Saving plugin presets | UI and database (RLS) |
| `pluginChainApply` | Pro | Plugin Chain **Apply**. Preview is free | UI only |
| `audioAnalysis` | account | `/api/analyze/*` — Auto Leveler and Sibilance Editor analysis, any length up to 2 h | **Server** (401 when signed out, before the upload) |
| `autoLevel` | Pro | Auto Leveler, whole (an offline process: no preview) | UI only |
| `sibilanceEditor` | Pro | Sibilance Editor **Apply** | UI only |
| `noiseReduction` | Pro | Noise Reduction, whole (an offline process: no preview); runs as a job in the processing queue | **Server** (`/api/spot/noise_reduction`) |
| `spotEffects` | Pro | Any other `/api/spot/*` operation (no callers today). Free account: 30 s preview; signed out: nothing | **Server** |
| `mastering` | account | Preset mastering chain (`/api/process`). Signed out: the 30 s preview only | **Server** (`/api/process`) |

- **Adding a gate:** add an entry to `FEATURES`, then use it in the UI.
  - `apply-feature="<id>"` on a `FloatingWindow` locks its Apply button.
  - `feature: '<id>'` on a registry entry shows a PRO tag in the rail and the command palette.
  - `useEntitlements().request('<id>')` guards any action in code.
- **Adding a tier:** add it to `PLAN_ORDER` and move the `requires` of the
  features it unlocks.
- **Accounts off means no gating.** The app allows everything, and the
  server's gate lets every request through.

### Free previews of server features

Server features that **render audio** accept non-entitled requests on up to
`FREE_PREVIEW_SECONDS` (30) of audio, so the result can be heard before
paying. Who gets the preview is the feature's `preview` field: `'account'`
(any signed-in user — spot effects) or `'anyone'` (signed out too — only
`mastering`, the first-run experience). Server time spent on an anonymous
visitor can only be limited per IP, so a new server feature should default to
`'account'`. Offline processes (`offline: true`: Auto Leveler, Noise
Reduction) have no preview at all.

Server **analysis** (`/api/analyze/*`: Auto Leveler's speech map, the
Sibilance Editor's events) needs an account (`audioAnalysis`, any plan) and no
preview limit. It returns measurements, the DSP runs in the browser, and a
30 s analysis made both plugins useless on the chapters they are for. Only
their Apply is Pro.

- Signed out (or a bad token), for anything not open to signed-out visitors:
  **401** `{ code: 'sign_in_required', feature, requires }`, before the
  upload is read. The app asks for an account before uploading, and a 401
  opens the sign-in dialog rather than the upgrade prompt.
- Every analysis request is capped at `ANALYSIS_MAX_SECONDS` (2 hours, any
  plan; **413** `{ code: 'too_long' }` past it), behind the route's rate limit
  and concurrency slots.

- **Server side:** `server/lib/entitlements.js` reads the uploaded file's
  duration with ffprobe and does not trust the client.
  - A signed-out request for a feature with nothing open to them gets **401**
    `{ code: 'sign_in_required', feature }` from `gate.signIn`, which runs
    BEFORE multer, so the upload is never read.
  - A longer upload without Pro gets **402** with `{ code: 'upgrade_required', feature, requires, previewSeconds }`.
  - If the duration can't be read, the request is refused.
  - Plans are cached per user for 60 s.
- **App side:** analysis asks a signed-out user to sign in before anything
  is uploaded. Noise Reduction and Auto Leveler ask for Pro up front. Mastering
  cannot narrow a whole file, so a signed-out user with more than 30 s is asked
  to sign in before the upload. A 402 opens the upgrade prompt; a 401
  `sign_in_required` opens the sign-in dialog.

### Signup attribution

Each new profile records where its visit came from, so sign-ups (and paying
customers) can be counted by channel. First party only — nothing leaves our
database — and deliberately coarse: the referring site's **hostname**,
`utm_source` (else `ref` / `source`, which Product Hunt and others add on their
own), `utm_medium`, `utm_campaign`, the first page's **path**, and when the
visit started. No IP, no user agent, no click ids. `privacy.md` describes it;
a change to what is kept is a change there.

How it travels:

1. Every entry point (editor, `/effects/`, `/tools/`, `/help/`, legal) calls
   `captureAttribution()` before anything else. The first page of a visit
   writes it to **sessionStorage** (one tab, gone when it closes); later pages
   never overwrite it, and a page reached from our own host, a Stripe return or
   an auth redirect is not an arrival.
2. **Email and magic-link sign-ups** send it in the sign-up call's user
   metadata (`options.data.attribution`, an empty object for a direct visit),
   because the confirmation link can open in another tab. The profile trigger
   copies it in.
3. **Provider (OAuth) sign-ups** cannot carry metadata, so the tab that signed
   in calls `record_signup_attribution` once the session lands. It fills only
   the caller's own profile, under an hour old, not attributed yet.
4. `signup_attributed_at` marks a profile done even when every field is null,
   so a confirmation tab's referrer (the mail client) never stands in.
5. Every sign-in calls `record_signup_attribution`
   (`…_signup_counted.sql`), which answers **true to exactly one call per
   account** under an hour old (`signup_counted_at`, set atomically). Only that
   answer fires the Plausible `Signup` goal, so it is counted once however many
   tabs see the sign-in, and never by the visitor's clock.
6. An email signup's copy in the user's auth metadata is cleared on that first
   sign-in (`updateUser({ data: { attribution: null } })`), so it does not stay
   in `auth.users` or ride in access tokens; an account never confirmed keeps
   it until it is.

Untagged links are still attributed by their referrer. What reads as direct:
links opened from apps (mobile Reddit / Facebook / Discord, Slack, mail
clients), sites that send no referrer, typed or bookmarked URLs. **Tag the
links you post yourself** (`?utm_source=reddit&utm_campaign=launch`).
Accounts created before the migration have no attribution.

Reports (SQL editor):

```sql
-- Sign-ups by source, last 30 days
select coalesce(signup_source, signup_referrer, '(direct)') as source,
       count(*) as signups
from public.profiles
where created_at > now() - interval '30 days'
group by 1 order by 2 desc;

-- Sign-ups and paying customers by source and campaign
select coalesce(p.signup_source, p.signup_referrer, '(direct)') as source,
       p.signup_campaign as campaign,
       count(*) as signups,
       count(*) filter (where exists (
         select 1 from public.subscriptions s
         where s.user_id = p.id and s.status in ('active', 'trialing', 'past_due')
       )) as paying
from public.profiles p
where p.signup_attributed_at is not null
group by 1, 2 order by 3 desc;

-- Which landing pages sign people up
select signup_landing_path, count(*)
from public.profiles
where signup_attributed_at is not null
group by 1 order by 2 desc;
```

### Analytics (Plausible)

Aggregate traffic — pageviews, referrers, UTM campaigns, countries, devices —
on every page (editor, `/effects/`, `/tools/`, `/help/`, legal), cookieless.
The `plausibleTag` plugin in `vite.config.js` writes the script into every
built HTML page when `VITE_PLAUSIBLE_SRC` is set; it never runs in `vite dev`.
Set the variable for the **Production** environment only (Vercel → Settings →
Environment Variables), so previews and staging are not counted, and redeploy.

Two goals are sent from the code (`src/platform/analytics.js`). Create each in
Plausible (Site settings → Goals → Add goal → Custom event, exact name):

| Goal | Fired | Props |
|---|---|---|
| `Signup` | a new account's first sign-in, once per account as the database decides (`authStore.js`) | — |
| `Upgrade` | a confirmed Stripe checkout (`billing.js`); the checkout tab waits for it (≤ 2 s) before closing | `plan` — add it under the goal's custom properties to break upgrades down by plan |

Plausible then reports conversion rate per source, page and campaign. It never
ties a visit to an account; per-account sources are the
[signup attribution](#signup-attribution) columns above. Under Site settings →
General you can also exclude the checkout return (`checkout.stripe.com`) from
referrers if it shows up.

### Investigating and blocking an account

Every request to `/api/process`, `/api/spot` and `/api/analyze` — served or
refused — writes one JSON line to the server's stdout (`server/lib/requestLog.js`):

```
{"evt":"api","t":"2026-10-26T18:02:11.204Z","route":"/api/analyze/vad","user":"<uuid>","ip":"203.0.113.9","status":200,"code":null,"feature":"audioAnalysis","mode":"full","bytes":2817212,"audio_s":1843.2,"ms":812}
```

`code` is the refusal code (`rate_limited`, `sign_in_required`,
`upgrade_required`, `too_many_jobs`, `server_busy`, `account_blocked`) and
`user` is null for a signed-out caller. Keep these logs: whatever runs Node
(systemd's journal, pm2, Docker) must retain stdout, or they are gone at the
next restart. Find one account's requests with, e.g.,
`journalctl -u wavely -o cat | grep '"evt":"api"' | jq 'select(.user == "<uuid>")'`.

Each SERVED request (or server failure) also writes a `usage_events` row —
for mastering, when the job ends. Refusals are only in the log. One account's
last week:

```sql
select feature, mode, count(*) as requests,
       round(sum(audio_seconds) / 60) as audio_minutes
from public.usage_events
where user_id = '<uuid>' and created_at > now() - interval '7 days'
group by feature, mode
order by audio_minutes desc nulls last;
```

The heaviest accounts:

```sql
select user_id, count(*) as requests, round(sum(audio_seconds) / 60) as audio_minutes
from public.usage_events
where created_at > now() - interval '24 hours'
group by user_id
order by audio_minutes desc nulls last
limit 20;
```

**To block an account** from server processing (the SQL editor runs as an
operator):

```sql
update public.profiles
set blocked_at = now(), blocked_reason = 'what happened, and the ticket/date'
where id = '<uuid>';
```

The server re-reads the flag at least once a minute, then answers every server
feature with **403** `{ code: 'account_blocked' }`, before the upload is read.
Clear both columns to unblock. Blocking does not sign the user out or touch
their subscription — cancel or refund that in Stripe if you need to, and ban
them in Supabase Auth (Authentication → Users) if they should not sign in at
all; a ban alone leaves their current access token valid for up to an hour,
which is what the flag closes. A failed flag lookup lets the request through
(a database hiccup must not lock everyone out).

### Limits of browser-side gates

Browser-side gates are product limits, not security. The DSP ships to every
visitor, so a determined user can get around a hidden Apply. Only server
features are actually enforced.

## Presets in the account

- **Accounts on, signed in:** user presets are rows in `public.user_presets`,
  one per (user, plugin, name). The browser reads and writes them with the
  user's own session, under RLS.
  - Saving shows up in the menu immediately.
  - A failed write is rolled back and shown as a toast.
  - Each user can save up to 1000 presets.
- **Accounts on, signed out:** there are no user presets. "Save as…" reads
  "Sign in to save presets…" and opens sign-up. There is no browser-only
  fallback (owner's call), and presets saved earlier in `localStorage` are not
  migrated.
- **Accounts off:** presets save to `localStorage` exactly as before.
- **Code:** the store (`src/audio/pluginPresets/store.js`) has pluggable
  backends: `local`, `account` (`src/auth/presetBackend.js`) and `none`.
  `useAuth` switches between them as the session changes.

## Shared before / after pages

`supabase/migrations/20261125000000_shares.sql` adds `public.shares` and a
public `shares` storage bucket (MP3 only, 25 MB a file). The chain window's
share icon, bottom right (`src/composables/useShareListen.js`), renders the selection dry and
through the live chain, uploads both as MP3 and gives a `/s/<id>` link
(`src/listen/`); the page's "Open in crisp.fm" goes to `/?listen=<id>`.

- **Creating needs Pro, in the database**: the insert policy calls
  `public.has_paid_plan()`, which mirrors `ENTITLED_STATUSES` / `PAID_PLANS` in
  `server/lib/plans.js` (a test keeps them in step). 50 shares per user.
- **Unlisted**: anon cannot select the table; it calls `get_share(id)`, which
  returns one ready row. The bucket serves objects by exact path and has no
  select policy, so it cannot be listed.
- **Deleting**: the owner deletes in the dialog (objects first, then the row).
  ⚠ Deleting an ACCOUNT cascades to its rows but leaves the objects: when you
  delete accounts, remove `shares/<id>/` folders that have no row.
- **Takedown**: delete the row and its folder from the dashboard. Set
  `ABUSE_CONTACT_EMAIL` in `src/content/legal/contact.js` to show a "Report
  this page" link on every listen page.
- **Name line**: `sharer_name` (≤ 60, may be empty) is what the sharer typed in the dialog (prefilled from the display name, never the email), stored on the share, never looked up from the profile.
- **Hosting**: `/s/<id>` needs the rewrite in `vercel.json`.

## Billing (Stripe)

### How it works

```
Upgrade prompt ──POST /api/billing/checkout──▶ server ──▶ Stripe Checkout session
   │  (opens a NEW TAB, so unsaved edits stay put)            │
   ▼                                                           ▼
 new tab: Stripe Checkout ── pays ──▶ returns to app?checkout=success&session_id=…
                                        │ POST /api/billing/checkout/complete
                                        │   → server re-fetches the subscription, upserts the row
                                        │ BroadcastChannel → editor tab reloads /api/me → Pro
                                        └ the tab closes itself
Stripe ──webhook──▶ POST /api/billing/webhook ──▶ same sync (renewals, cancels, failed cards)
```

- **One sync for every path.** The webhook and the checkout return both call
  `syncSubscription(id)`. It **re-fetches** the subscription from Stripe rather
  than trusting the event's payload, so events that arrive late, twice or out of
  order all settle on Stripe's current state.
- **Ownership.** Each user gets one Stripe customer, stored as
  `profiles.stripe_customer_id`. The user id travels on the Checkout session
  and in the subscription's metadata.
- **Plans come from config.** Price ids map to plans through env vars. A price
  the server doesn't know is stored as `unknown` and grants nothing.
- **No double billing.** Checkout is refused (409) while the user has an active
  subscription. Switching monthly ↔ yearly and cancelling happen in Stripe's
  customer portal ("Manage subscription" in the account menu and in the
  account dialog).
- **Account dashboard** (`src/components/account/`, account menu →
  "Account"): a FULL-SCREEN LAYER over the editor, never a page instead of it
  — documents live only in the tab's memory, so EditorScreen stays mounted
  underneath (`inert`) and closing returns to exactly what was there. Its
  address is a hash, `#/account`, `#/account/billing`, `#/account/security`
  (`src/auth/accountRoute.js`, `accountScreen.js`): Back closes it, section
  switches replace the entry rather than stacking, and a deep link opens it on
  load (asking for a log-in first when signed out; a dismissed log-in drops
  the link). Sections: **Overview** (profile, plan at a glance), **Plan &
  billing** (plan state, Manage subscription → portal or Upgrade, what Pro
  includes), **Security** (change / set password, ways to log in from the
  session's identities, sign out here or everywhere — `signOut({ scope:
  'global' })`, other devices drop off when their access token expires).
  A password change checks the current one first by signing in with it
  (`changePassword` in `src/auth/authStore.js`), since Supabase's
  `updateUser` accepts a new password from any live session; provider-only
  accounts SET one instead, and a reset link covers a forgotten or never-set
  password. A `past_due` subscription shows a "Payment failed" pill in the
  header that opens Plan & billing, and a portal return that lands in the
  editor's own tab opens it too. Plan wording lives in
  `src/auth/accountSummary.js`.
- **Return URLs** are checked against the CORS allowlist, so Checkout can't be
  used as an open redirect.
- **Plan changes apply immediately.** A sync clears the server's cached plan
  for that user, so the server stops refusing Pro requests at once.

### Setup

1. **Product and prices.** In Stripe (test mode first), create a product "Pro"
   with a recurring monthly price and/or a yearly one.
2. **Customer portal.** In Settings → Billing → Customer portal, enable:
   - updating the payment method,
   - cancelling (at period end),
   - switching between the Pro prices.
3. **Webhook.** Add an endpoint `https://<api-host>/api/billing/webhook`
   listening for:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `customer.subscription.paused`
   - `customer.subscription.resumed`

   Either payload style works, snapshot or thin (thin events are named
   `v1.customer.subscription.updated` and so on). Use one endpoint with one
   style, not both.

   Copy its signing secret.
4. **Server env** (`server/.env`):

   | Variable | Value |
   |---|---|
   | `STRIPE_SECRET_KEY` | `sk_test_…` / `sk_live_…` (or a restricted key with Customers, Checkout Sessions, Billing Portal and Subscriptions write, Prices read) |
   | `STRIPE_WEBHOOK_SECRET` | the endpoint's `whsec_…` |
   | `STRIPE_PRICE_PRO_MONTHLY` | `price_…` (optional if yearly is set) |
   | `STRIPE_PRICE_PRO_YEARLY` | `price_…` (optional if monthly is set) |

   Billing switches on only when accounts are configured too (Supabase vars).
   The frontend needs no new variables: it asks `GET /api/billing/prices`
   whether billing is on and what it costs.
5. **Local testing:**

   ```
   stripe listen --forward-to localhost:3001/api/billing/webhook
   ```

   Put the secret this prints in `STRIPE_WEBHOOK_SECRET`, then pay with card
   `4242 4242 4242 4242`.

### Code

| Piece | Where |
|---|---|
| Sync, customer, Checkout, portal, prices | `server/lib/billing.js` |
| Routes + webhook (raw body, mounted before `express.json()`) | `server/routes/billing.js` |
| Browser client, new-tab flow, return handling | `src/auth/billing.js`, via `useBilling()` |
| Upgrade prompt (prices, monthly/yearly) | `src/components/UpgradeDialog.vue` |
| Account menu (Upgrade / Manage billing / renewal date) | `src/components/AccountMenu.vue` |

## Next steps

1. **Optional:** gate the preset chain (`/api/process`). It isn't listed as Pro
   today.
2. **Export tiers** (MP3 128 kbps free, WAV for paid — see CLAUDE.md "Freemium
   Gates"), once pricing is settled.
