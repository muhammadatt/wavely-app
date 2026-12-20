-- Personal invites (`/hi/@<handle>`), for people who commented on a social
-- post ("comment below and I'll send you this plugin / this exact chain").
--
-- Two tables:
--   invite_gifts  one row per OFFER (usually one per post): a plugin, or a
--                 saved Plugin Chain, with the title and line the page shows.
--                 Its `code` is short and readable ("room-denoise", "vox-1")
--                 because it can also travel in the link: /hi/@user/vox-1.
--   invites       one row per PERSON: their handle, where we found them and
--                 which gift they asked for. The bare link /hi/@user4567 is
--                 short enough to type from a YouTube Shorts reply, where
--                 links are not clickable, so the gift is looked up here.
--
-- Neither table is readable by clients. The page calls:
--   get_invite(handle, code)   anon: the invite's gift, or — with no row for
--                              the handle — the gift named by `code`, or null.
--                              One handle in, one gift out; nothing listable.
--   claim_invite(handle, code) signed in: records who signed up from the
--                              invite (first claim wins) and returns the gift.
--
-- A gift is not secret or scarce — everything in it is free to try in the
-- editor — so a guessed handle costs nothing. What the invite adds is the
-- personal greeting and the record of who converted.
--
-- Rows are written by the team (SQL editor, or `npm run invite`, which uses
-- the service role): there is no insert policy for any client role.
--
-- Apply with the Supabase CLI (`supabase db push`) or paste into the SQL editor.

-- ─── gifts ───────────────────────────────────────────────────────────────────

create table public.invite_gifts (
  code        text primary key check (code ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  kind        text not null check (kind in ('plugin', 'chain')),
  -- The plugin's registry / window id (`spectral-denoise`), for kind 'plugin'.
  plugin_id   text check (plugin_id is null or plugin_id ~ '^[a-z0-9-]{1,48}$'),
  -- The saved-chain params ({ slots: [...] }, src/audio/pluginPresets/
  -- pluginChain.js) for kind 'chain'. Re-checked by every plugin's own
  -- whitelist when the editor loads it, like a saved chain. A plugin WITH
  -- particular settings is a one-slot chain; kind 'plugin' opens the plugin
  -- as it ships.
  chain       jsonb check (chain is null or (jsonb_typeof(chain) = 'object' and pg_column_size(chain) <= 65536)),
  title       text not null check (char_length(btrim(title)) between 1 and 60),
  -- One line under the title ("The exact chain from the video"), may be empty.
  blurb       text not null default '' check (char_length(blurb) <= 200),
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  check (kind <> 'plugin' or (plugin_id is not null and chain is null)),
  check (kind <> 'chain' or (chain is not null and jsonb_typeof(chain -> 'slots') = 'array'))
);

-- ─── invites ─────────────────────────────────────────────────────────────────

create table public.invites (
  -- Lower case, without the @. Covers YouTube (letters, digits, . _ -),
  -- X (letters, digits, _) and Instagram / TikTok (letters, digits, . _).
  handle      text primary key check (handle ~ '^[a-z0-9._-]{1,30}$'),
  platform    text check (platform is null or platform in ('youtube', 'x', 'instagram', 'tiktok', 'other')),
  gift_code   text not null references public.invite_gifts (code) on update cascade,
  created_at  timestamptz not null default now(),
  claimed_by  uuid references auth.users (id) on delete set null,
  claimed_at  timestamptz
);

create index invites_gift_code_idx on public.invites (gift_code);
create index invites_claimed_by_idx on public.invites (claimed_by);

alter table public.invite_gifts enable row level security;
alter table public.invites enable row level security;
-- No policies: clients read through the functions below, and only the
-- service role (which bypasses RLS) writes.
revoke all on public.invite_gifts from anon, authenticated;
revoke all on public.invites from anon, authenticated;

-- ─── reading ─────────────────────────────────────────────────────────────────

-- The handle as the page sends it, made the table's form: trimmed, lower case,
-- a leading @ dropped. Anything that is not a handle reads as null.
create function public.normalize_invite_handle(p_handle text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when h ~ '^[a-z0-9._-]{1,30}$' then h
    else null
  end
  from (select lower(regexp_replace(btrim(coalesce(p_handle, '')), '^@', '')) as h) s;
$$;

-- What the page shows: { handle, platform, claimed, gift: { code, kind,
-- plugin_id, chain, title, blurb } }, or null when there is nothing to show.
-- An invite row wins over the code in the link; an inactive gift shows nothing.
create function public.get_invite(p_handle text, p_code text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  h   text := public.normalize_invite_handle(p_handle);
  inv public.invites%rowtype;
  g   public.invite_gifts%rowtype;
begin
  if h is null then
    return null;
  end if;
  select * into inv from public.invites where handle = h;
  if found then
    select * into g from public.invite_gifts where code = inv.gift_code and active;
  elsif p_code is not null then
    select * into g from public.invite_gifts where code = lower(btrim(p_code)) and active;
  end if;
  if g.code is null then
    return null;
  end if;
  return jsonb_build_object(
    'handle', h,
    'platform', inv.platform,
    'claimed', inv.claimed_by is not null,
    'gift', jsonb_build_object(
      'code', g.code, 'kind', g.kind, 'plugin_id', g.plugin_id,
      'chain', g.chain, 'title', g.title, 'blurb', g.blurb
    )
  );
end;
$$;

revoke all on function public.get_invite(text, text) from public;
grant execute on function public.get_invite(text, text) to anon, authenticated;

-- Record that the signed-in user took the invite (the first claim stands; a
-- second account opening the same link gets the gift but changes nothing),
-- and return the gift exactly as get_invite does. Best effort from the page:
-- a failure here never blocks the gift.
create function public.claim_invite(p_handle text, p_code text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  h   text := public.normalize_invite_handle(p_handle);
begin
  if uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if h is not null then
    update public.invites
       set claimed_by = uid, claimed_at = now()
     where handle = h and claimed_by is null;
  end if;
  return public.get_invite(p_handle, p_code);
end;
$$;

revoke all on function public.claim_invite(text, text) from public, anon;
grant execute on function public.claim_invite(text, text) to authenticated;
