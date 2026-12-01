-- Qualifying fields and review tracking (2026-12-02):
--   1. A loss reason is required to log Not interested / Do not call.
--   2. "Demo booked" is now "Review booked"; price_heard = the prospect heard the price and still booked.
--   3. review_outcome (fit / not_fit / no_show), set by a founder after the review.
--   4. team_size, the main qualifier (sortable and filterable).

-- 1. Columns -------------------------------------------------------------

alter table public.leads add column if not exists loss_reason text;
alter table public.leads drop constraint if exists leads_loss_reason_check;
alter table public.leads add constraint leads_loss_reason_check
  check (loss_reason is null or loss_reason in ('has_system', 'too_small', 'budget', 'not_now', 'agency', 'wrong_person', 'other'));

alter table public.leads add column if not exists price_heard boolean;
alter table public.leads add column if not exists review_outcome text;
alter table public.leads drop constraint if exists leads_review_outcome_check;
alter table public.leads add constraint leads_review_outcome_check
  check (review_outcome is null or review_outcome in ('fit', 'not_fit', 'no_show'));
alter table public.leads add column if not exists review_outcome_at timestamptz;
alter table public.leads add column if not exists team_size int;
alter table public.leads drop constraint if exists leads_team_size_check;
alter table public.leads add constraint leads_team_size_check check (team_size is null or (team_size >= 1 and team_size <= 100000));
create index if not exists leads_team_size_idx on public.leads (team_size);

alter table public.activities add column if not exists loss_reason text;

create or replace function public.loss_reason_label(p text)
returns text language sql immutable set search_path = public as $$
  select case p
    when 'has_system' then 'Already has a system'
    when 'too_small' then 'Too small'
    when 'budget' then 'Budget'
    when 'not_now' then 'Not now'
    when 'agency' then 'Agency'
    when 'wrong_person' then 'Wrong person'
    when 'other' then 'Other'
    else p
  end;
$$;

create or replace function public.outcome_label(p text)
returns text
language sql immutable
set search_path = public
as $$
  select case p
    when 'no_answer' then 'No answer'
    when 'busy' then 'Busy / cut'
    when 'switched_off' then 'Switched off'
    when 'wrong_number' then 'Wrong number'
    when 'callback' then 'Call back'
    when 'interested' then 'Interested'
    when 'details_sent' then 'Deck / details sent'
    when 'demo_booked' then 'Review booked'
    when 'not_interested' then 'Not interested'
    when 'dnc' then 'Do not call'
    when 'connected' then 'Spoke'
    else p
  end;
$$;

-- 2. log_call with loss reason, price heard and team size -----------------

drop function if exists public.log_call(uuid, text, text, timestamptz, timestamptz, int, text, text);

create or replace function public.log_call(
  p_lead_id uuid,
  p_outcome text,
  p_note text default null,
  p_next_at timestamptz default null,
  p_call_started_at timestamptz default null,
  p_away_seconds int default null,
  p_source text default 'typed',
  p_transcript text default null,
  p_loss_reason text default null,
  p_price_heard boolean default null,
  p_team_size int default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_lead public.leads%rowtype;
  v_eod timestamptz := (date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '1 day') at time zone 'Asia/Kolkata';
  v_is_miss boolean := p_outcome in ('no_answer', 'busy', 'switched_off');
  v_is_close boolean := p_outcome in ('wrong_number', 'not_interested', 'dnc');
  v_needs_reason boolean := p_outcome in ('not_interested', 'dnc');
  v_base public.lead_stage;
  v_stage public.lead_stage;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_reason text := nullif(btrim(coalesce(p_loss_reason, '')), '');
  v_summary text;
  v_activity_id uuid;
  v_stage_activity_id uuid;
  v_reminder_id uuid;
  v_closed uuid[];
  v_retry timestamptz;
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;
  if p_outcome not in ('no_answer', 'busy', 'switched_off', 'wrong_number', 'callback',
                       'interested', 'details_sent', 'demo_booked', 'not_interested', 'dnc') then
    raise exception 'Unknown outcome: %', p_outcome;
  end if;
  if p_outcome in ('callback', 'interested', 'details_sent', 'demo_booked') and p_next_at is null then
    raise exception 'Pick a time for %', outcome_label(p_outcome);
  end if;
  if v_needs_reason and v_reason is null then
    raise exception 'Pick a reason for %', outcome_label(p_outcome);
  end if;
  if v_reason is not null and v_reason not in ('has_system', 'too_small', 'budget', 'not_now', 'agency', 'wrong_person', 'other') then
    raise exception 'Unknown reason: %', v_reason;
  end if;
  if not v_needs_reason then
    v_reason := null;
  end if;

  select * into v_lead from public.leads where id = p_lead_id for update;
  if not found then
    raise exception 'Lead not found';
  end if;

  v_base := case when v_lead.stage = 'lost' and not v_is_miss and not v_is_close then 'new' else v_lead.stage end;
  v_stage := case p_outcome
    when 'wrong_number' then 'lost'
    when 'not_interested' then 'lost'
    when 'dnc' then 'lost'
    when 'demo_booked' then greatest(v_base, 'meeting_booked')
    when 'interested' then greatest(v_base, 'qualified')
    when 'details_sent' then greatest(v_base, 'contacted')
    when 'callback' then greatest(v_base, 'contacted')
    else greatest(v_base, 'attempted')
  end;

  v_summary := coalesce(v_note, outcome_label(p_outcome));
  if v_reason is not null then
    v_summary := outcome_label(p_outcome) || ' (' || loss_reason_label(v_reason) || ')' || coalesce(': ' || v_note, '');
  end if;
  v_retry := case when v_is_miss then next_workday_ist(now()) end;

  with closed as (
    update public.reminders
    set status = 'done',
        completed_at = now(),
        resolution_note = outcome_label(p_outcome) || coalesce(': ' || v_note, '')
    where lead_id = p_lead_id
      and status <> 'done'
      and kind <> 'demo'
      and (due_at < v_eod or p_next_at is not null or v_is_close)
    returning id
  )
  select coalesce(array_agg(id), '{}') into v_closed from closed;

  insert into public.activities (
    lead_id, actor, type, summary, source, raw_transcript, answered, outcome,
    call_started_at, away_seconds, is_first_attempt, next_at, loss_reason
  ) values (
    p_lead_id, v_uid, 'call', v_summary,
    case when p_source = 'voice' then 'voice' else 'typed' end,
    p_transcript, not v_is_miss and p_outcome <> 'wrong_number', p_outcome,
    p_call_started_at, p_away_seconds, v_lead.attempt_count = 0, p_next_at, v_reason
  ) returning id into v_activity_id;

  if v_stage <> v_lead.stage then
    insert into public.activities (lead_id, actor, type, summary, source, to_stage)
    values (p_lead_id, v_uid, 'status_change', 'Stage changed to ' || replace(v_stage::text, '_', ' '), 'typed', v_stage)
    returning id into v_stage_activity_id;
  end if;

  if p_next_at is not null then
    insert into public.reminders (lead_id, assigned_to, due_at, note, source, kind)
    values (
      p_lead_id,
      coalesce(v_lead.assigned_to, v_uid),
      p_next_at,
      coalesce(v_note, case when p_outcome = 'details_sent' then 'Deck sent, follow up' else outcome_label(p_outcome) end),
      'call',
      case p_outcome when 'callback' then 'callback' when 'demo_booked' then 'demo' else 'follow_up' end
    ) returning id into v_reminder_id;
  end if;

  update public.leads set
    stage = v_stage,
    attempt_count = v_lead.attempt_count + 1,
    last_called_at = now(),
    last_outcome = p_outcome,
    last_note = v_summary,
    retry_at = v_retry,
    closed_at = case when v_is_close then now() end,
    closed_reason = case when v_is_close then p_outcome end,
    loss_reason = case when v_is_close then v_reason when v_stage <> 'lost' then null else v_lead.loss_reason end,
    price_heard = case when p_outcome = 'demo_booked' then coalesce(p_price_heard, false) else coalesce(p_price_heard, v_lead.price_heard) end,
    review_outcome = case when p_outcome = 'demo_booked' then null else v_lead.review_outcome end,
    review_outcome_at = case when p_outcome = 'demo_booked' then null else v_lead.review_outcome_at end,
    team_size = coalesce(p_team_size, v_lead.team_size),
    details_sent_at = case when p_outcome = 'details_sent' then coalesce(v_lead.details_sent_at, now()) else v_lead.details_sent_at end
  where id = p_lead_id;

  update public.activities set undo = jsonb_build_object(
    'lead', jsonb_build_object(
      'stage', v_lead.stage,
      'attempt_count', v_lead.attempt_count,
      'last_called_at', v_lead.last_called_at,
      'last_outcome', v_lead.last_outcome,
      'last_note', v_lead.last_note,
      'retry_at', v_lead.retry_at,
      'closed_at', v_lead.closed_at,
      'closed_reason', v_lead.closed_reason,
      'details_sent_at', v_lead.details_sent_at,
      'loss_reason', v_lead.loss_reason,
      'price_heard', v_lead.price_heard,
      'review_outcome', v_lead.review_outcome,
      'review_outcome_at', v_lead.review_outcome_at,
      'team_size', v_lead.team_size
    ),
    'closed_reminders', to_jsonb(v_closed),
    'reminder_id', v_reminder_id,
    'stage_activity_id', v_stage_activity_id
  ) where id = v_activity_id;

  return jsonb_build_object(
    'activity_id', v_activity_id,
    'stage', v_stage,
    'retry_at', v_retry,
    'reminder_id', v_reminder_id
  );
end;
$$;
revoke execute on function public.log_call(uuid, text, text, timestamptz, timestamptz, int, text, text, text, boolean, int) from anon, public;
grant execute on function public.log_call(uuid, text, text, timestamptz, timestamptz, int, text, text, text, boolean, int) to authenticated;

-- 3. Undo restores the new fields too ---------------------------------------

create or replace function public.delete_call(p_activity_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_act public.activities%rowtype;
  v_is_latest boolean;
  v_lead jsonb;
begin
  select * into v_act from public.activities where id = p_activity_id and type = 'call';
  if not found then
    raise exception 'Call not found';
  end if;

  select not exists (
    select 1 from public.activities
    where lead_id = v_act.lead_id and type = 'call' and created_at > v_act.created_at
  ) into v_is_latest;

  if v_is_latest and v_act.undo is not null then
    v_lead := v_act.undo -> 'lead';
    update public.leads set
      stage = (v_lead ->> 'stage')::public.lead_stage,
      attempt_count = (v_lead ->> 'attempt_count')::int,
      last_called_at = (v_lead ->> 'last_called_at')::timestamptz,
      last_outcome = v_lead ->> 'last_outcome',
      last_note = v_lead ->> 'last_note',
      retry_at = (v_lead ->> 'retry_at')::timestamptz,
      closed_at = (v_lead ->> 'closed_at')::timestamptz,
      closed_reason = v_lead ->> 'closed_reason',
      details_sent_at = case when v_lead ? 'details_sent_at' then (v_lead ->> 'details_sent_at')::timestamptz else details_sent_at end,
      loss_reason = case when v_lead ? 'loss_reason' then v_lead ->> 'loss_reason' else loss_reason end,
      price_heard = case when v_lead ? 'price_heard' then (v_lead ->> 'price_heard')::boolean else price_heard end,
      review_outcome = case when v_lead ? 'review_outcome' then v_lead ->> 'review_outcome' else review_outcome end,
      review_outcome_at = case when v_lead ? 'review_outcome_at' then (v_lead ->> 'review_outcome_at')::timestamptz else review_outcome_at end,
      team_size = case when v_lead ? 'team_size' then (v_lead ->> 'team_size')::int else team_size end
    where id = v_act.lead_id;

    update public.reminders
    set status = 'pending', completed_at = null, resolution_note = null
    where id in (select jsonb_array_elements_text(coalesce(v_act.undo -> 'closed_reminders', '[]'))::uuid);

    delete from public.reminders where id = (v_act.undo ->> 'reminder_id')::uuid;
    delete from public.activities where id = (v_act.undo ->> 'stage_activity_id')::uuid;
    delete from public.activities where id = v_act.id;
  else
    delete from public.activities where id = v_act.id;
    update public.leads l set
      attempt_count = s.n,
      last_called_at = s.last,
      last_outcome = s.outcome,
      last_note = s.summary
    from (
      select count(*)::int as n,
             max(created_at) as last,
             (array_agg(outcome order by created_at desc))[1] as outcome,
             (array_agg(summary order by created_at desc))[1] as summary
      from public.activities where lead_id = v_act.lead_id and type = 'call'
    ) s
    where l.id = v_act.lead_id;
  end if;

  return jsonb_build_object('lead_id', v_act.lead_id, 'restored', v_is_latest and v_act.undo is not null);
end;
$$;

-- 4. Jas: set review outcome, price heard, team size, loss reason -------------

create or replace function botw.set_lead_info(
  p_lead uuid, p_review_outcome text, p_price_heard boolean, p_team_size int, p_loss_reason text, p_actor uuid, p_by text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.leads%rowtype; v_changed text[] := '{}';
begin
  perform botw._begin(p_actor, p_by);
  v := botw._lead(p_lead);
  if p_review_outcome is not null then
    if p_review_outcome not in ('fit', 'not_fit', 'no_show') then raise exception 'Review outcome must be fit, not_fit or no_show'; end if;
    update public.leads set review_outcome = p_review_outcome, review_outcome_at = now() where id = p_lead;
    v_changed := v_changed || ('review: ' || replace(p_review_outcome, '_', ' '));
  end if;
  if p_price_heard is not null then
    update public.leads set price_heard = p_price_heard where id = p_lead;
    v_changed := v_changed || ('price heard: ' || case when p_price_heard then 'yes' else 'no' end);
  end if;
  if p_team_size is not null then
    if p_team_size < 1 then raise exception 'Team size must be at least 1'; end if;
    update public.leads set team_size = p_team_size where id = p_lead;
    v_changed := v_changed || ('team size: ' || p_team_size);
  end if;
  if p_loss_reason is not null then
    if p_loss_reason not in ('has_system', 'too_small', 'budget', 'not_now', 'agency', 'wrong_person', 'other') then raise exception 'Unknown loss reason %', p_loss_reason; end if;
    update public.leads set loss_reason = p_loss_reason where id = p_lead;
    v_changed := v_changed || ('lost because: ' || loss_reason_label(p_loss_reason));
  end if;
  if array_length(v_changed, 1) is null then raise exception 'Nothing to change'; end if;
  perform botw._note(p_lead, p_actor, p_by, 'Updated ' || array_to_string(v_changed, ', '));
  return jsonb_build_object('lead', v.business_name, 'changed', v_changed);
end;
$$;
revoke all on function botw.set_lead_info(uuid, text, boolean, int, text, uuid, text) from public, anon, authenticated;
grant execute on function botw.set_lead_info(uuid, text, boolean, int, text, uuid, text) to crm_bot;

notify pgrst, 'reload schema';
