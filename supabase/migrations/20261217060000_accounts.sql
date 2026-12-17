-- Who has an account, when the free days end, whether a plan is paid, and how much sound was transcribed each month.
-- Nothing of a call is kept here. Only the server (service_role) gets in: RLS is on and there are no policies.
create table accounts (
  google_id  text primary key,                 -- Google's fixed number for the person; an email address can change
  email      text not null,
  created_at timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  trial_ends timestamptz,                      -- null until the first recorded call
  plan       text check (plan in ('monthly', 'yearly')),
  paid_until timestamptz                       -- may also be set by hand, to give somebody free time
);
create table usage (
  google_id text not null references accounts on delete cascade,
  month     date not null,
  seconds   integer not null default 0 check (seconds >= 0),
  primary key (google_id, month)
);
alter table accounts enable row level security;
alter table usage enable row level security;

-- Called whenever the app looks in. Makes the account the first time, and starts the 7 free days with the first call.
create function visit(p_id text, p_email text, p_call boolean) returns json language sql set search_path = '' as $$
  with me as (
    insert into public.accounts as a (google_id, email, trial_ends)
    values (p_id, p_email, case when p_call then now() + interval '7 days' end)
    on conflict (google_id) do update set email = excluded.email, last_seen = now(),
      trial_ends = coalesce(a.trial_ends, case when p_call and a.paid_until is null then now() + interval '7 days' end)
    returning *)
  select json_build_object('email', email, 'trialEnds', trial_ends, 'plan', plan, 'paidUntil', paid_until,
    'usedSeconds', coalesce((select seconds from public.usage u where u.google_id = me.google_id and month = date_trunc('month', now() at time zone 'utc')::date), 0))
  from me
$$;

-- Books seconds before they are transcribed, in one step, so many requests at once can't go over the limit.
-- A negative number gives them back when Google refused.
create function use_seconds(p_id text, p_seconds integer, p_limit integer) returns boolean language plpgsql set search_path = '' as $$
begin
  insert into public.usage as u (google_id, month, seconds)
  values (p_id, date_trunc('month', now() at time zone 'utc')::date, greatest(p_seconds, 0))
  on conflict (google_id, month) do update set seconds = greatest(u.seconds + p_seconds, 0) where u.seconds + p_seconds <= p_limit;
  return found;
end $$;

revoke all on accounts, usage from anon, authenticated;
revoke all on function visit, use_seconds from public, anon, authenticated;
grant select, insert, update, delete on accounts, usage to service_role;
grant execute on function visit, use_seconds to service_role;
