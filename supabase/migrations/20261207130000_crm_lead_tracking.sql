-- Lead tracking in the CRM (2026-12-07):
--   get_queue: new "save" section (Don't lose these): leads Diksha tried or spoke to with nothing planned,
--   decks and interested leads going cold; junk leads never appear in the queue.
--   get_funnel / get_slipping: the founders' Pipeline page.

create or replace function public.get_queue(p_caller uuid default null, p_new_limit int default 60, p_category text default null)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with b as (
    select
      (date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') as sod,
      ((date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '1 day') at time zone 'Asia/Kolkata') as eod,
      coalesce(p_caller, auth.uid()) as who
  ),
  mine as (
    select l.*
    from public.leads l, b
    where l.assigned_to = b.who and l.closed_at is null and l.junk_at is null and l.stage not in ('won', 'lost')
      and (p_category is null or l.category = p_category)
  ),
  rem as (
    select distinct on (r.lead_id) r.lead_id, r.id as reminder_id, r.due_at, r.note, r.kind
    from public.reminders r
    join mine m on m.id = r.lead_id
    where r.status <> 'done' and r.kind <> 'demo'
    order by r.lead_id, r.due_at
  ),
  classified as (
    select
      m.id, m.business_name, m.city, m.phone, m.stage, m.score, m.attempt_count,
      m.last_called_at, m.last_outcome, m.last_note, m.extra_fields, m.created_at,
      m.details_sent_at, m.category,
      rem.reminder_id, rem.due_at, rem.note as due_note, rem.kind as due_kind, m.retry_at,
      -- Why a lead is slipping (shown in "Don't lose these"): talked or tried, but nothing planned,
      -- or interest going cold while the next follow-up is far away.
      case
        when m.stage in ('meeting_booked', 'proposal_sent') then null
        when rem.due_at is null and m.retry_at is null and m.attempt_count > 0 then 'no_next_step'
        when m.details_sent_at is not null and coalesce(m.last_called_at, m.details_sent_at) < now() - interval '4 days'
             and (rem.due_at is null or rem.due_at > now() + interval '2 days') then 'deck_cold'
        when m.last_outcome in ('interested', 'callback') and m.last_called_at < now() - interval '7 days'
             and (rem.due_at is null or rem.due_at > now() + interval '2 days') then 'warm_cold'
      end as why,
      floor(extract(epoch from now() - coalesce(m.last_called_at, m.created_at)) / 86400)::int as days_silent,
      case
        when rem.due_at is not null and rem.due_at < b.eod and m.details_sent_at is not null then 'deck'
        when rem.due_at is not null and rem.due_at < b.eod then 'due'
        when m.stage not in ('meeting_booked', 'proposal_sent') and (
               (rem.due_at is null and m.retry_at is null and m.attempt_count > 0)
            or (m.details_sent_at is not null and coalesce(m.last_called_at, m.details_sent_at) < now() - interval '4 days'
                and (rem.due_at is null or rem.due_at > now() + interval '2 days'))
            or (m.last_outcome in ('interested', 'callback') and m.last_called_at < now() - interval '7 days'
                and (rem.due_at is null or rem.due_at > now() + interval '2 days'))
          ) then 'save'
        when rem.due_at is null and m.retry_at is not null and m.retry_at < b.eod
             and m.stage not in ('meeting_booked', 'proposal_sent') then 'retry'
        when rem.due_at is null and m.retry_at is null and m.attempt_count = 0
             and m.stage in ('new', 'attempted', 'contacted', 'qualified') then 'new'
        when rem.due_at is not null or m.retry_at is not null then 'later'
      end as section
    from mine m
    cross join b
    left join rem on rem.lead_id = m.id
  ),
  ranked as (
    select c.*,
      row_number() over (
        partition by c.section
        order by
          case when c.section in ('due', 'deck') then c.due_at end,
          case when c.section = 'save' then c.days_silent end desc,
          case when c.section = 'retry' then c.retry_at end,
          case when c.section = 'new' then c.score end desc nulls last,
          c.created_at
      ) as rn
    from classified c
    where c.section in ('due', 'deck', 'save', 'retry', 'new')
  ),
  called as (
    select a.id, a.lead_id, a.outcome, a.summary, a.created_at, a.next_at, a.is_first_attempt,
           l.business_name, l.city, l.phone, l.category
    from public.activities a
    join public.leads l on l.id = a.lead_id
    cross join b
    -- Not filtered by category: the dial meter counts the whole day.
    where a.type = 'call' and a.actor = b.who and a.created_at >= b.sod
    order by a.created_at desc
  ),
  demos as (
    select r.id, r.lead_id, r.due_at, r.note, l.business_name, l.city, l.phone
    from public.reminders r
    join public.leads l on l.id = r.lead_id
    cross join b
    where r.kind = 'demo' and r.status <> 'done' and r.due_at >= b.sod
      and (l.assigned_to = b.who or r.assigned_to = b.who)
      and (p_category is null or l.category = p_category)
    order by r.due_at
    limit 20
  ),
  cat_counts as (
    select l.category, count(*) as n
    from public.leads l, b
    where l.assigned_to = b.who and l.closed_at is null and l.junk_at is null and l.stage not in ('won', 'lost')
    group by l.category
  )
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(to_jsonb(r) - 'rn' - 'created_at' order by
        case r.section when 'due' then 0 when 'deck' then 1 when 'save' then 2 when 'retry' then 3 else 4 end, r.rn)
      from ranked r
      where r.section <> 'new' or r.rn <= p_new_limit
    ), '[]'::jsonb),
    'counts', (
      select jsonb_build_object(
        'due', count(*) filter (where section = 'due'),
        'deck', count(*) filter (where section = 'deck'),
        'save', count(*) filter (where section = 'save'),
        'retry', count(*) filter (where section = 'retry'),
        'new', count(*) filter (where section = 'new'),
        'later', count(*) filter (where section = 'later')
      ) from classified
    ),
    'category_counts', coalesce((select jsonb_object_agg(category, n) from cat_counts), '{}'::jsonb),
    'called', coalesce((select jsonb_agg(to_jsonb(c)) from called c), '[]'::jsonb),
    'demos', coalesce((select jsonb_agg(to_jsonb(d)) from demos d), '[]'::jsonb)
  );
$$;


-- Founders' Pipeline page: the funnel and the slipping leads (same rules as Jas's pictures).

create or replace function public.get_funnel(p_days int default null, p_category text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb; v_since timestamptz := case when p_days is null then '-infinity'::timestamptz else now() - make_interval(days => p_days) end;
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'founder') then raise exception 'Founders only'; end if;
  with l as (
    select * from leads where created_at >= v_since and (p_category is null or category = p_category)
  ), a as (
    select a.lead_id, bool_or(a.answered) as spoke, bool_or(a.outcome = 'demo_booked') as booked
    from activities a join l on l.id = a.lead_id where a.type = 'call' group by a.lead_id
  )
  select jsonb_build_object(
    'total', count(*),
    'called', count(*) filter (where l.attempt_count > 0),
    'spoke', count(*) filter (where a.spoke),
    'interested', count(*) filter (where a.spoke and (l.details_sent_at is not null or l.stage in ('qualified', 'meeting_booked', 'proposal_sent', 'won') or a.booked or l.last_outcome = 'interested')),
    'booked', count(*) filter (where a.booked or l.stage in ('meeting_booked', 'proposal_sent', 'won')),
    'held', count(*) filter (where l.review_outcome in ('fit', 'not_fit')),
    'fit', count(*) filter (where l.review_outcome = 'fit'),
    'won', count(*) filter (where l.stage = 'won'),
    'no_show', count(*) filter (where l.review_outcome = 'no_show'),
    'wrong_number', count(*) filter (where l.last_outcome = 'wrong_number'),
    'junk', count(*) filter (where l.junk_at is not null),
    'reasons', coalesce((select jsonb_object_agg(r, n) from (
        select coalesce(loss_reason, 'unknown') as r, count(*) as n from l
        where closed_at is not null and last_outcome in ('not_interested', 'dnc') group by 1) x), '{}'::jsonb)
  ) into v
  from l left join a on a.lead_id = l.id;
  return v;
end;
$$;
revoke all on function public.get_funnel(int, text) from public, anon;
grant execute on function public.get_funnel(int, text) to authenticated;

create or replace function public.get_slipping(p_category text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_founder boolean := exists (select 1 from profiles where id = auth.uid() and role = 'founder');
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'lead_id', h.lead_id, 'business_name', h.business_name, 'category', h.category, 'stage', h.stage,
      'health', h.health, 'warmth', h.warmth, 'days_since_touch', h.days_since_touch, 'last_outcome', h.last_outcome,
      'last_note', left(h.last_note, 160), 'oldest_overdue', h.oldest_overdue, 'next_follow_up', h.next_follow_up,
      'team_size', h.team_size, 'caller', p.name)
      order by array_position(array['overdue','no_next_step','review_no_outcome','deck_going_cold','warm_going_cold'], h.health), h.warmth desc, h.days_since_touch desc)
    from botw.lead_health h left join profiles p on p.id = h.assigned_to
    where h.health <> 'on_track' and (p_category is null or h.category = p_category)
      and (v_founder or h.assigned_to = auth.uid())
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_slipping(text) from public, anon;
grant execute on function public.get_slipping(text) to authenticated;

notify pgrst, 'reload schema';
