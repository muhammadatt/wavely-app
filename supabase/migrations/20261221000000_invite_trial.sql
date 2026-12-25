-- Invite trial: a week of Pro for people who sign up through a personal invite
-- link (`/hi/@handle`), and the first-year offer that goes with it.
--
--   plan_grants   a plan given for a while WITHOUT a Stripe subscription. It
--                 grants its plan between starts_at and ends_at and then simply
--                 stops: no card, nothing to cancel, nothing to clean up.
--
-- One grant source today, 'invite' (src/auth/offers.js INVITE_GRANT_SOURCE):
-- INVITE_TRIAL_DAYS (7) of Pro, carrying the offer INVITE_OFFER_ID
-- ('invite_year_50', 50% off the first year) until the trial ends. The server
-- applies that offer's Stripe coupon at checkout only while offer_ends_at is
-- in the future, so it cannot be passed around.
--
-- ⚠ MIRRORS server/lib/plans.js (resolvePlan): a paid plan is an entitled
-- subscription OR a grant in effect. has_paid_plan below is replaced to match.
-- ⚠ claim_invite_trial hard-codes 7 days and 'invite_year_50'; a test pins
-- them to src/auth/offers.js (test/ui/inviteTrial.test.js).
--
-- Privacy policy: src/content/legal/privacy.md describes the handle column.
--
-- Apply with the Supabase CLI (`supabase db push`) or paste into the SQL editor.

-- ─── plan_grants ─────────────────────────────────────────────────────────────

create table public.plan_grants (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references auth.users (id) on delete cascade,
  plan           text not null check (plan in ('pro')),
  source         text not null check (char_length(source) between 1 and 40),
  starts_at      timestamptz not null default now(),
  ends_at        timestamptz not null,
  -- The offer this grant makes available, and until when (null = none).
  offer          text check (offer is null or char_length(offer) <= 60),
  offer_ends_at  timestamptz,
  -- The invite link's handle (`@user4567`), so we can see which replies
  -- turned into accounts. Public on the social network it came from.
  handle         text check (handle is null or char_length(handle) <= 40),
  created_at     timestamptz not null default now(),
  check (ends_at > starts_at),
  -- One grant per source per account: a second claim is a no-op.
  unique (user_id, source)
);

create index plan_grants_user_id_idx on public.plan_grants (user_id);

alter table public.plan_grants enable row level security;

create policy "plan_grants: read own"
  on public.plan_grants for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Only claim_invite_trial (and the service role) write grants.
revoke insert, update, delete on public.plan_grants from anon, authenticated;

-- ─── the claim ───────────────────────────────────────────────────────────────

-- Called by the invite page once the visitor is signed in — after the sign-up,
-- whether they go through the survey or skip it. Grants the trial only to a
-- NEW account (created in the last 3 days, long enough for a late email
-- confirmation) that has never had a subscription; an existing user who opens
-- someone's invite link gets nothing. Idempotent: a second call returns the
-- grant the first one made. Returns the grant's ends_at / offer / offer_ends_at,
-- or no row when the account does not qualify.
create function public.claim_invite_trial(p_handle text default null)
returns table (ends_at timestamptz, offer text, offer_ends_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid     uuid := auth.uid();
  created timestamptz;
  trial_end timestamptz := now() + interval '7 days';
begin
  if uid is null then
    return;
  end if;

  select u.created_at into created from auth.users u where u.id = uid;
  if created is null or created < now() - interval '3 days' then
    -- Not new — but a grant made while it was still counts.
    return query select g.ends_at, g.offer, g.offer_ends_at
      from public.plan_grants g where g.user_id = uid and g.source = 'invite';
    return;
  end if;

  if not exists (select 1 from public.subscriptions s where s.user_id = uid) then
    insert into public.plan_grants (user_id, plan, source, ends_at, offer, offer_ends_at, handle)
    values (uid, 'pro', 'invite', trial_end, 'invite_year_50', trial_end,
            nullif(left(btrim(coalesce(p_handle, '')), 40), ''))
    on conflict (user_id, source) do nothing;
  end if;

  return query select g.ends_at, g.offer, g.offer_ends_at
    from public.plan_grants g where g.user_id = uid and g.source = 'invite';
end;
$$;

revoke all on function public.claim_invite_trial(text) from public, anon;
grant execute on function public.claim_invite_trial(text) to authenticated;

-- ─── plan check, now with grants ─────────────────────────────────────────────

-- Replaces the shares migration's version: a grant in effect is a paid plan
-- too (a trial user may create a share, as they may Apply the chain).
create or replace function public.has_paid_plan(uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.subscriptions s
    where s.user_id = uid
      and s.plan = 'pro'
      and s.status in ('active', 'trialing', 'past_due')
  ) or exists (
    select 1 from public.plan_grants g
    where g.user_id = uid
      and g.plan = 'pro'
      and g.starts_at <= now()
      and g.ends_at > now()
  );
$$;
