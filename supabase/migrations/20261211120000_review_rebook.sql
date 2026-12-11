-- Fresh review bookings vs reschedules (2026-12-11).
-- Moving an already booked review is logged as another "Review booked" call, and it was counted as a
-- new booking. activities.rebook marks such calls: a demo_booked call on a lead that already has a
-- booking made after its last review outcome (fit / not fit / no-show). After an outcome is logged,
-- the next booking counts as fresh again.

alter table public.activities add column if not exists rebook boolean not null default false;

create or replace function public.mark_rebook()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.type = 'call' and new.outcome = 'demo_booked' then
    new.rebook := exists (
      select 1
      from public.activities a
      join public.leads l on l.id = a.lead_id
      where a.lead_id = new.lead_id
        and a.type = 'call' and a.outcome = 'demo_booked'
        and a.id is distinct from new.id
        and a.created_at < coalesce(new.created_at, now())
        and a.created_at > coalesce(l.review_outcome_at, '-infinity'::timestamptz)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists activities_mark_rebook on public.activities;
create trigger activities_mark_rebook before insert on public.activities
  for each row execute function public.mark_rebook();

-- Backfill: every demo_booked call after the first one in the same booking cycle.
update public.activities a
set rebook = true
from public.leads l
where l.id = a.lead_id and a.type = 'call' and a.outcome = 'demo_booked'
  and exists (
    select 1 from public.activities p
    where p.lead_id = a.lead_id and p.type = 'call' and p.outcome = 'demo_booked'
      and p.created_at < a.created_at
      and (l.review_outcome_at is null or p.created_at > l.review_outcome_at or a.created_at < l.review_outcome_at)
  );

-- The CRM shows a reschedule as "Review moved" (outcome 'demo_moved' in lists), so the Today counters,
-- the end-of-day report and the activity feed only count fresh bookings.
do $$
declare r record; d text; n text;
begin
  for r in select p.oid, p.proname from pg_proc p join pg_namespace s on s.oid = p.pronamespace
           where s.nspname = 'public' and p.proname in ('get_queue', 'get_activity_feed') loop
    d := pg_get_functiondef(r.oid);
    n := d;
    if r.proname = 'get_queue' then
      n := replace(n, 'select a.id, a.lead_id, a.outcome, a.summary,', 'select a.id, a.lead_id, case when a.rebook then ''demo_moved'' else a.outcome end as outcome, a.summary,');
    else
      n := replace(n, 'a.type, a.outcome,', 'a.type, case when a.rebook then ''demo_moved'' else a.outcome end as outcome,');
    end if;
    if n = d then raise exception 'Could not update %', r.proname; end if;
    execute n;
  end loop;
end $$;

notify pgrst, 'reload schema';
