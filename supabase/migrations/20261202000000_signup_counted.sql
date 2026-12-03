-- Count each signup ONCE, decided by the database.
--
-- The browser used to decide whether a sign-in was a new account's first by
-- comparing created_at with its own clock, and fired the Signup goal in every
-- tab that saw the sign-in (supabase-js passes auth events to the other open
-- tabs). record_signup_attribution now answers that question itself: it
-- returns true to exactly one call per account, within an hour of creation,
-- and the browser fires the goal only on that answer.
--
-- Apply after 20261201000000_signup_attribution.sql.

alter table public.profiles
  add column signup_counted_at timestamptz;

-- The return type changes, so the function is replaced, not altered.
drop function if exists public.record_signup_attribution(jsonb);

-- Records the caller's signup source if it has none yet (as before), and
-- returns true only to the first call for a profile under an hour old — the
-- UPDATE ... WHERE signup_counted_at IS NULL is atomic, so two tabs racing get
-- one true between them.
create function public.record_signup_attribution(attribution jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid     uuid := (select auth.uid());
  counted boolean;
begin
  if uid is null then
    return false;
  end if;

  if exists (
    select 1 from public.profiles
    where id = uid and signup_attributed_at is null and created_at > now() - interval '1 hour'
  ) then
    perform public.apply_signup_attribution(uid, attribution);
  end if;

  update public.profiles
     set signup_counted_at = now()
   where id = uid and signup_counted_at is null and created_at > now() - interval '1 hour'
  returning true into counted;

  return coalesce(counted, false);
end;
$$;

revoke all on function public.record_signup_attribution(jsonb) from public, anon;
grant execute on function public.record_signup_attribution(jsonb) to authenticated;
