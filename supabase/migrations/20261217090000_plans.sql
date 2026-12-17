-- What Dodo says about a coach's plan, as the server last read it. `paid_until` stays for free time given by hand.
alter table accounts
  add column dodo_customer text unique,
  add column dodo_until    timestamptz,      -- calls are recorded until then, the days of grace included
  add column dodo_renews   timestamptz,      -- the next payment, or the last day when it was cancelled
  add column dodo_state    text check (dodo_state in ('active', 'ending', 'failed', 'cancelled')),
  add column dodo_read     timestamptz;

create or replace function visit(p_id text, p_email text, p_call boolean) returns json language sql set search_path = '' as $$
  with me as (
    insert into public.accounts as a (google_id, email, trial_ends)
    values (p_id, p_email, case when p_call then now() + interval '7 days' end)
    on conflict (google_id) do update set email = excluded.email, last_seen = now(),
      trial_ends = coalesce(a.trial_ends, case when p_call and a.paid_until is null and a.dodo_until is null then now() + interval '7 days' end)
    returning *)
  select json_build_object('email', email, 'trialEnds', trial_ends, 'plan', plan, 'paidUntil', greatest(paid_until, dodo_until),
    'state', dodo_state, 'renews', dodo_renews, 'customer', dodo_customer, 'read', dodo_read,
    'usedSeconds', coalesce((select seconds from public.usage u where u.google_id = me.google_id and month = date_trunc('month', now() at time zone 'utc')::date), 0))
  from me
$$;

-- Supabase gives every new table and function to everyone by default, and leaves row level security to us. From here on
-- nothing new is open: what the server needs is granted by name.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated, public;
alter default privileges for role postgres revoke execute on functions from public;
