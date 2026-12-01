-- Signup attribution: where a new account's visit came from.
--
-- Kept coarse on purpose (see src/platform/attribution.js): the referring
-- site's HOSTNAME, the utm_source / ref, utm_medium, utm_campaign, the first
-- page's PATH and when the visit started. No IP, no user agent, no click ids.
-- Recorded once, at signup, and never changed after.
--
-- Two ways in, both through public.apply_signup_attribution:
--   - email and magic-link signups put it in the signup call's user metadata
--     (`attribution`), copied here by the profile trigger;
--   - provider (OAuth) signups cannot carry metadata, so the browser calls
--     public.record_signup_attribution once signed in. That fills only a
--     profile under an hour old that has not been attributed yet.
--
-- signup_attributed_at marks a profile as done — set even when every field is
-- null (the visitor arrived direct), so a later tab's referrer (the email
-- client the confirmation link was opened from) can never stand in.
--
-- Privacy policy: src/content/legal/privacy.md describes these columns.
--
-- Apply with the Supabase CLI (`supabase db push`) or paste into the SQL editor.

-- The existing column grants keep these out of the user's reach: authenticated
-- may update only display_name. A user can still READ their own row.
alter table public.profiles
  add column signup_referrer       text check (signup_referrer is null or char_length(signup_referrer) <= 253),
  add column signup_source         text check (signup_source is null or char_length(signup_source) <= 100),
  add column signup_medium         text check (signup_medium is null or char_length(signup_medium) <= 100),
  add column signup_campaign       text check (signup_campaign is null or char_length(signup_campaign) <= 150),
  add column signup_landing_path   text check (signup_landing_path is null or char_length(signup_landing_path) <= 300),
  add column signup_first_seen_at  timestamptz,
  add column signup_attributed_at  timestamptz;

-- Reports group by source and date.
create index profiles_signup_attributed_idx on public.profiles (signup_attributed_at);

-- ─── the one writer ──────────────────────────────────────────────────────────

-- Writes a profile's attribution from a JSON object
--   { referrer, source, medium, campaign, landing, first_seen (ms epoch) }
-- if it has none yet. Every value is trimmed and cut to its column's limit,
-- and a bad first_seen is dropped, so nothing a browser sends can make the
-- write — and with it a signup — fail. Not callable by clients: only the
-- trigger and record_signup_attribution reach it.
create function public.apply_signup_attribution(p_user uuid, p_attribution jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  a          jsonb := case when jsonb_typeof(p_attribution) = 'object' then p_attribution else '{}'::jsonb end;
  first_ms   text  := a ->> 'first_seen';
  first_seen timestamptz;
begin
  if first_ms ~ '^[0-9]{10,14}$' then
    first_seen := to_timestamp(first_ms::numeric / 1000);
    -- A visit starts before the signup and not long before it.
    if first_seen > now() + interval '5 minutes' or first_seen < now() - interval '90 days' then
      first_seen := null;
    end if;
  end if;

  update public.profiles set
    signup_referrer      = nullif(left(btrim(a ->> 'referrer'), 253), ''),
    signup_source        = nullif(left(btrim(a ->> 'source'), 100), ''),
    signup_medium        = nullif(left(btrim(a ->> 'medium'), 100), ''),
    signup_campaign      = nullif(left(btrim(a ->> 'campaign'), 150), ''),
    signup_landing_path  = nullif(left(btrim(a ->> 'landing'), 300), ''),
    signup_first_seen_at = first_seen,
    signup_attributed_at = now()
  where id = p_user and signup_attributed_at is null;
end;
$$;

revoke all on function public.apply_signup_attribution(uuid, jsonb) from public, anon, authenticated;

-- ─── email signups: from the signup's metadata ───────────────────────────────

-- The profile trigger from the accounts migration, plus the attribution step.
-- Only when the metadata HAS an `attribution` key (the app always sends one on
-- an email signup, empty for a direct visit): a provider signup has none and
-- is left for record_signup_attribution. Attribution never blocks a signup.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, display_name)
  values (
    new.id,
    new.email,
    nullif(left(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', ''), 80), '')
  )
  on conflict (id) do nothing;

  if new.raw_user_meta_data ? 'attribution' then
    begin
      perform public.apply_signup_attribution(new.id, new.raw_user_meta_data -> 'attribution');
    exception when others then
      null;
    end;
  end if;

  return new;
end;
$$;

-- ─── provider signups: from the browser, once signed in ──────────────────────

-- The caller's own profile only, only within an hour of the account being
-- created, and only once. A user could send made-up values about their own
-- signup; that costs a statistic, nothing else.
create function public.record_signup_attribution(attribution jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
begin
  if uid is null then
    return;
  end if;
  if not exists (
    select 1 from public.profiles
    where id = uid and signup_attributed_at is null and created_at > now() - interval '1 hour'
  ) then
    return;
  end if;
  perform public.apply_signup_attribution(uid, attribution);
end;
$$;

revoke all on function public.record_signup_attribution(jsonb) from public, anon;
grant execute on function public.record_signup_attribution(jsonb) to authenticated;

-- ─── reports (run in the SQL editor) ─────────────────────────────────────────
--
-- Signups by source, last 30 days ('(direct)' = no referrer and no tag):
--
--   select coalesce(signup_source, signup_referrer, '(direct)') as source,
--          count(*) as signups
--   from public.profiles
--   where created_at > now() - interval '30 days'
--   group by 1 order by 2 desc;
--
-- More recipes, including paying customers by source: docs/user-accounts.md
