-- Every review (demo) booked, moved or cancelled in the CRM is mirrored on the Aperture Google
-- Calendar by the Telegram bot, inviting only the founders. A trigger on reminders (kind 'demo')
-- calls the bot right away through pg_net; the bot re-syncs everything, so a missed call is
-- harmless (it also re-syncs every 10 minutes).
--
-- One-off setup, NOT in this public file: put the hook secret in ops.settings and the same value
-- in the bot's DEMO_HOOK_SECRET env var:
--   insert into ops.settings (key, value) values ('demo_hook_secret', '<random>')
--   on conflict (key) do update set value = excluded.value;

create table if not exists ops.settings (key text primary key, value text not null);
revoke all on ops.settings from public, anon, authenticated;

-- Which calendar event belongs to which lead's review (one live review event per lead).
create table if not exists botw.review_events (
  lead_id uuid primary key references public.leads (id) on delete cascade,
  reminder_id uuid,
  event_id text not null,
  due_at timestamptz not null,
  synced_at timestamptz not null default now()
);
revoke all on botw.review_events from public, anon, authenticated;
grant select, insert, update, delete on botw.review_events to crm_bot;

create or replace function ops.notify_review_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_secret text;
  v_id uuid;
begin
  if tg_op = 'DELETE' then
    if old.kind <> 'demo' then return null; end if;
    v_id := old.id;
  elsif tg_op = 'UPDATE' then
    if new.kind <> 'demo' and old.kind <> 'demo' then return null; end if;
    if new.due_at is not distinct from old.due_at and new.status is not distinct from old.status and new.kind is not distinct from old.kind then return null; end if;
    v_id := new.id;
  else
    if new.kind <> 'demo' then return null; end if;
    v_id := new.id;
  end if;
  select value #>> '{}' into v_url from public.bot_state where key = 'render_url';
  select value into v_secret from ops.settings where key = 'demo_hook_secret';
  if v_url is null or v_url = '' or v_secret is null then
    return null;
  end if;
  perform net.http_post(
    url := rtrim(v_url, '/') || '/hooks/reviews/' || v_secret,
    body := jsonb_build_object('reminder_id', v_id, 'op', tg_op),
    timeout_milliseconds := 30000
  );
  return null;
exception when others then
  return null; -- never block a call log because the bot can't be reached
end;
$$;
revoke all on function ops.notify_review_change() from public, anon, authenticated;

drop trigger if exists reminders_review_sync on public.reminders;
create trigger reminders_review_sync
  after insert or update or delete on public.reminders
  for each row execute function ops.notify_review_change();

-- Closing a lead with a review still pending should cancel the event too.
create or replace function ops.notify_lead_closed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (new.closed_at is not null and old.closed_at is null) or (new.stage = 'lost' and old.stage <> 'lost') then
    if exists (select 1 from botw.review_events where lead_id = new.id) then
      perform ops.notify_review_change_for(new.id);
    end if;
  end if;
  return null;
exception when others then
  return null;
end;
$$;

create or replace function ops.notify_review_change_for(p_lead uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_url text; v_secret text;
begin
  select value #>> '{}' into v_url from public.bot_state where key = 'render_url';
  select value into v_secret from ops.settings where key = 'demo_hook_secret';
  if v_url is null or v_url = '' or v_secret is null then return; end if;
  perform net.http_post(url := rtrim(v_url, '/') || '/hooks/reviews/' || v_secret,
    body := jsonb_build_object('lead_id', p_lead, 'op', 'closed'), timeout_milliseconds := 30000);
end;
$$;
revoke all on function ops.notify_review_change_for(uuid) from public, anon, authenticated;
revoke all on function ops.notify_lead_closed() from public, anon, authenticated;

drop trigger if exists leads_review_closed on public.leads;
create trigger leads_review_closed
  after update of closed_at, stage on public.leads
  for each row execute function ops.notify_lead_closed();
