-- Jas memory, lead health, junk and revisit (2026-12-07)
--   Memory layer 1: botw.memory_facts, pinned facts loaded into every run (kept small).
--   Memory layer 2: botw.chat_summaries, a rolling summary per chat + the reset point.
--   Memory layer 3: full-text search over every chat message (bot_messages.tsv) and research.
--   Memory layer 4: botw.lead_research, saved web research per company.
--   botw.agent_runs: tokens and cost per Jas run.
--   Leads: junk_at / junk_reason (hidden from normal CRM pages, still counted in KPIs),
--          revisit_at / revisit_note (leads to pitch again later).
--   botw.lead_health: every open lead classified (on track, overdue, no next step, going cold...).
--   botw.junk_candidates: leads that look like junk, for Jas to propose a clean-up.

-- Memory --------------------------------------------------------------------

create table if not exists botw.memory_facts (
  id bigserial primary key,
  topic text not null default 'general'
    check (topic in ('preference', 'pricing', 'decision', 'process', 'people', 'lead', 'market', 'general')),
  fact text not null check (length(fact) between 3 and 500),
  lead_id uuid references public.leads (id) on delete set null,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);
create index if not exists memory_facts_live_idx on botw.memory_facts (topic) where archived_at is null;

create table if not exists botw.chat_summaries (
  chat_id bigint primary key,
  summary text not null default '',
  summarized_until bigint not null default 0,   -- last bot_messages.id folded into the summary
  reset_after bigint not null default 0,        -- /reset: messages up to this id are no longer "recent"
  updated_at timestamptz not null default now()
);

alter table public.bot_messages add column if not exists tsv tsvector
  generated always as (to_tsvector('english', coalesce(text, ''))) stored;
create index if not exists bot_messages_tsv_idx on public.bot_messages using gin (tsv);
create index if not exists bot_messages_chat_id_idx on public.bot_messages (chat_id, id desc);

create table if not exists botw.lead_research (
  id bigserial primary key,
  lead_id uuid references public.leads (id) on delete set null,
  company text not null,
  domain text,
  summary text not null,
  facts jsonb not null default '{}'::jsonb,
  sources jsonb not null default '[]'::jsonb,
  researched_by text,
  researched_at timestamptz not null default now(),
  tsv tsvector generated always as (to_tsvector('english', company || ' ' || coalesce(domain, '') || ' ' || summary)) stored
);
create index if not exists lead_research_lead_idx on botw.lead_research (lead_id, researched_at desc);
create index if not exists lead_research_domain_idx on botw.lead_research (lower(domain), researched_at desc);
create index if not exists lead_research_company_idx on botw.lead_research (lower(company), researched_at desc);
create index if not exists lead_research_tsv_idx on botw.lead_research using gin (tsv);

create table if not exists botw.agent_runs (
  id bigserial primary key,
  at timestamptz not null default now(),
  chat_id bigint,
  speaker text,
  kind text,
  model text,
  ms int,
  turns int,
  input_tokens int,
  output_tokens int,
  cache_read_tokens int,
  cache_write_tokens int,
  cost_usd numeric(10, 4),
  tools jsonb
);
create index if not exists agent_runs_at_idx on botw.agent_runs (at desc);

grant select, insert, update, delete on botw.memory_facts, botw.chat_summaries, botw.lead_research, botw.agent_runs to crm_bot;
grant usage, select on sequence botw.memory_facts_id_seq, botw.lead_research_id_seq, botw.agent_runs_id_seq to crm_bot;

-- Founders read and edit Jas's pinned facts from the CRM through these two functions.
create or replace function public.list_memory_facts()
returns setof botw.memory_facts language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and role = 'founder') then
    raise exception 'Only founders can see Jas memory';
  end if;
  return query select * from botw.memory_facts where archived_at is null order by topic, updated_at desc;
end;
$$;
revoke all on function public.list_memory_facts() from public, anon;
grant execute on function public.list_memory_facts() to authenticated;

create or replace function public.edit_memory_fact(p_id bigint, p_fact text, p_forget boolean default false)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and role = 'founder') then
    raise exception 'Only founders can edit Jas memory';
  end if;
  if p_forget then
    update botw.memory_facts set archived_at = now(), updated_at = now() where id = p_id;
  else
    if length(btrim(coalesce(p_fact, ''))) < 3 then raise exception 'Write the fact in a few words'; end if;
    update botw.memory_facts set fact = btrim(p_fact), updated_at = now() where id = p_id;
  end if;
end;
$$;
revoke all on function public.edit_memory_fact(bigint, text, boolean) from public, anon;
grant execute on function public.edit_memory_fact(bigint, text, boolean) to authenticated;

-- Junk and revisit ------------------------------------------------------------

alter table public.leads add column if not exists junk_at timestamptz;
alter table public.leads add column if not exists junk_reason text;
alter table public.leads add column if not exists junk_closed boolean not null default false;
alter table public.leads add column if not exists revisit_at timestamptz;
alter table public.leads add column if not exists revisit_note text;
create index if not exists leads_junk_idx on public.leads (junk_at);
create index if not exists leads_revisit_idx on public.leads (revisit_at) where revisit_at is not null;

create or replace function public.junk_reason_label(p text)
returns text language sql immutable set search_path = public as $$
  select case p
    when 'wrong_number' then 'Wrong number'
    when 'do_not_call' then 'Do not call'
    when 'lost' then 'Lost, no reason to return'
    when 'unreachable' then 'Never reachable'
    when 'bad_phone' then 'Invalid phone'
    when 'duplicate' then 'Duplicate'
    when 'not_a_fit' then 'Not a fit'
    when 'other' then 'Other'
    else coalesce(p, 'Other')
  end;
$$;

-- Shared by the bot and the CRM: move leads to / from junk.
create or replace function public._set_junk(p_leads uuid[], p_junk boolean, p_reason text)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_junk then
    update public.leads l set
      junk_at = now(),
      junk_reason = coalesce(nullif(btrim(p_reason), ''), 'other'),
      junk_closed = (l.closed_at is null),
      closed_at = coalesce(l.closed_at, now()),
      closed_reason = coalesce(l.closed_reason, 'junk')
    where l.id = any(p_leads) and l.junk_at is null;
  else
    update public.leads l set
      junk_at = null,
      junk_reason = null,
      closed_at = case when l.junk_closed then null else l.closed_at end,
      closed_reason = case when l.junk_closed then null else l.closed_reason end,
      junk_closed = false
    where l.id = any(p_leads) and l.junk_at is not null;
  end if;
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public._set_junk(uuid[], boolean, text) from public, anon, authenticated;

create or replace function botw.set_junk(p_leads uuid[], p_junk boolean, p_reason text, p_actor uuid, p_by text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare n int; v_id uuid;
begin
  perform botw._begin(p_actor, p_by);
  if coalesce(array_length(p_leads, 1), 0) = 0 then raise exception 'No leads given'; end if;
  if array_length(p_leads, 1) > 500 then raise exception 'At most 500 leads at once'; end if;
  n := public._set_junk(p_leads, p_junk, p_reason);
  foreach v_id in array p_leads loop
    if exists (select 1 from public.leads where id = v_id) then
      perform botw._note(v_id, p_actor, p_by, case when p_junk then 'Moved to junk: ' || junk_reason_label(p_reason) else 'Restored from junk' end);
    end if;
  end loop;
  return jsonb_build_object('changed', n, 'junk', p_junk);
end;
$$;
revoke all on function botw.set_junk(uuid[], boolean, text, uuid, text) from public, anon, authenticated;
grant execute on function botw.set_junk(uuid[], boolean, text, uuid, text) to crm_bot;

-- CRM: founders move a lead to junk or restore it.
create or replace function public.set_lead_junk(p_lead uuid, p_junk boolean, p_reason text default 'other')
returns jsonb language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and role = 'founder') then
    raise exception 'Only a founder can move leads to or from junk';
  end if;
  n := public._set_junk(array[p_lead], p_junk, p_reason);
  insert into public.activities (lead_id, actor, type, summary, source)
  values (p_lead, auth.uid(), 'note', case when p_junk then 'Moved to junk: ' || junk_reason_label(p_reason) else 'Restored from junk' end, 'typed');
  return jsonb_build_object('changed', n);
end;
$$;
revoke all on function public.set_lead_junk(uuid, boolean, text) from public, anon;
grant execute on function public.set_lead_junk(uuid, boolean, text) to authenticated;

create or replace function botw.set_revisit(p_lead uuid, p_at timestamptz, p_note text, p_actor uuid, p_by text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.leads%rowtype;
begin
  perform botw._begin(p_actor, p_by);
  v := botw._lead(p_lead);
  if p_at is null then
    update public.leads set revisit_at = null, revisit_note = null where id = p_lead;
    perform botw._note(p_lead, p_actor, p_by, 'Revisit cleared');
    return jsonb_build_object('lead', v.business_name, 'revisit', null);
  end if;
  if v.junk_at is not null then perform public._set_junk(array[p_lead], false, null); end if;
  update public.leads set revisit_at = p_at, revisit_note = nullif(btrim(coalesce(p_note, '')), '') where id = p_lead;
  perform botw._note(p_lead, p_actor, p_by, 'Revisit on ' || to_char(p_at at time zone 'Asia/Kolkata', 'DD Mon YYYY') || coalesce(': ' || nullif(btrim(p_note), ''), ''));
  return jsonb_build_object('lead', v.business_name, 'revisit_at', p_at);
end;
$$;
revoke all on function botw.set_revisit(uuid, timestamptz, text, uuid, text) from public, anon, authenticated;
grant execute on function botw.set_revisit(uuid, timestamptz, text, uuid, text) to crm_bot;

-- Lead health: why open leads slip --------------------------------------------

create or replace view botw.lead_health as
with pend as (
  select r.lead_id,
         min(r.due_at) filter (where r.kind <> 'demo') as next_follow_up,
         min(r.due_at) filter (where r.kind = 'demo' and r.due_at > now() - interval '2 hours') as next_review,
         max(r.due_at) filter (where r.kind = 'demo') as last_review_slot,
         min(r.due_at) filter (where r.kind <> 'demo' and r.due_at < now() - interval '2 hours') as oldest_overdue
  from public.reminders r
  where r.status <> 'done'
  group by r.lead_id
), talk as (
  select a.lead_id,
         count(*) filter (where a.answered) as conversations,
         max(a.created_at) filter (where a.answered) as last_conversation,
         max(a.created_at) as last_touch
  from public.activities a
  where a.type = 'call'
  group by a.lead_id
)
select
  l.id as lead_id, l.business_name, l.category, l.stage, l.assigned_to, l.team_size,
  l.last_outcome, l.last_note, l.last_called_at, l.details_sent_at, l.review_outcome, l.price_heard,
  coalesce(t.conversations, 0) as conversations, t.last_conversation,
  p.next_follow_up, p.next_review, p.oldest_overdue, l.retry_at,
  floor(extract(epoch from now() - coalesce(t.last_touch, l.created_at)) / 86400)::int as days_since_touch,
  case
    when l.stage = 'meeting_booked' and p.next_review is null and l.review_outcome is null then 'review_no_outcome'
    when p.oldest_overdue is not null then 'overdue'
    when coalesce(t.conversations, 0) > 0 and p.next_follow_up is null and p.next_review is null
         and (l.retry_at is null or l.retry_at < now() - interval '1 day') then 'no_next_step'
    when l.details_sent_at is not null and coalesce(t.last_touch, l.details_sent_at) < now() - interval '4 days'
         and (p.next_follow_up is null or p.next_follow_up > now() + interval '2 days') then 'deck_going_cold'
    when l.last_outcome in ('interested', 'callback') and coalesce(t.last_conversation, l.last_called_at) < now() - interval '7 days'
         and p.next_review is null then 'warm_going_cold'
    else 'on_track'
  end as health,
  case
    when l.stage = 'meeting_booked' or l.last_outcome = 'demo_booked' then 4
    when l.details_sent_at is not null or l.last_outcome = 'interested' then 3
    when coalesce(t.conversations, 0) > 0 then 2
    else 1
  end as warmth
from public.leads l
left join pend p on p.lead_id = l.id
left join talk t on t.lead_id = l.id
where l.closed_at is null and l.junk_at is null and l.stage not in ('won', 'lost');

grant select on botw.lead_health to crm_bot;

create or replace view botw.junk_candidates as
select * from (
select l.id as lead_id, l.business_name, l.category, l.stage, l.last_outcome, l.loss_reason, l.attempt_count,
       l.last_called_at, l.closed_at,
       case
         when l.last_outcome = 'wrong_number' then 'wrong_number'
         when l.last_outcome = 'dnc' then 'do_not_call'
         when length(regexp_replace(coalesce(l.phone, ''), '\D', '', 'g')) not between 10 and 13 then 'bad_phone'
         when l.closed_at is not null and l.last_outcome = 'not_interested'
              and coalesce(l.loss_reason, 'other') in ('has_system', 'too_small', 'agency', 'wrong_person', 'other')
              and l.closed_at < now() - interval '14 days' then 'lost'
         when l.closed_at is null and l.attempt_count >= 6
              and not exists (select 1 from public.activities a where a.lead_id = l.id and a.type = 'call' and a.answered)
              and l.last_called_at < now() - interval '10 days' then 'unreachable'
       end as reason
from public.leads l
where l.junk_at is null and l.revisit_at is null and l.stage <> 'won'
) c where c.reason is not null;

grant select on botw.junk_candidates to crm_bot;

notify pgrst, 'reload schema';
