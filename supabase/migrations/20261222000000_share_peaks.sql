-- A share's waveform outline (src/marketing/savedPeaks.js: { cols, scale, off,
-- on }, one byte of peak magnitude per column as base64, ~540 characters), so
-- the listen page draws the waveform before it has fetched the two MP3s.
-- Written by the sharer's browser at create; null on shares made before this
-- migration (the page then draws once the audio is decoded, as before).

alter table public.shares
  add column peaks jsonb
  check (peaks is null or (jsonb_typeof(peaks) = 'object' and pg_column_size(peaks) <= 4096));

grant insert (peaks) on public.shares to authenticated;

-- get_share gains the column; a changed return type needs drop + create.
drop function public.get_share(text);

create function public.get_share(share_id text)
returns table (
  id text, title text, note text, sharer_name text, chain jsonb, seconds real,
  level_off_db real, level_on_db real, peaks jsonb, created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.title, s.note, s.sharer_name, s.chain, s.seconds, s.level_off_db, s.level_on_db, s.peaks, s.created_at
  from public.shares s
  where s.id = share_id and s.ready;
$$;

revoke all on function public.get_share(text) from public;
grant execute on function public.get_share(text) to anon, authenticated;
