-- The name a share shows beside its note (`/s/<id>`'s name line, owner,
-- December 2026: "Mika · Nov 25" above the player, like a comment).
--
-- It is what the SHARER typed in the Share dialog (prefilled from their
-- display name, editable, may be left empty), stored on the share itself —
-- never looked up from the profile, so changing a display name later does not
-- rename old shares, and a share never reveals anything about the account
-- behind it beyond what its sharer chose to show.

alter table public.shares
  add column sharer_name text not null default ''
  check (char_length(sharer_name) <= 60);

grant insert (sharer_name) on public.shares to authenticated;

-- `get_share` gains the column. Its return type changes, so it is dropped and
-- made again (CREATE OR REPLACE cannot change a function's result columns).
drop function public.get_share(text);

create function public.get_share(share_id text)
returns table (
  id text, title text, note text, sharer_name text, chain jsonb, seconds real,
  level_off_db real, level_on_db real, created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.title, s.note, s.sharer_name, s.chain, s.seconds, s.level_off_db, s.level_on_db, s.created_at
  from public.shares s
  where s.id = share_id and s.ready;
$$;

revoke all on function public.get_share(text) from public;
grant execute on function public.get_share(text) to anon, authenticated;
