-- New lead lists (categories) beyond Influencer management and Partnership calls.
-- Founders add them from the CRM (public.create_lead_category) and through the Telegram
-- assistant (botw.create_list). Both share botw._make_category, which turns the name into a
-- stable key, refuses duplicates and puts the list last.

create or replace function botw._make_category(p_label text)
returns public.lead_categories
language plpgsql
security definer
set search_path = public
as $$
declare
  v_label text := regexp_replace(btrim(coalesce(p_label, '')), '\s+', ' ', 'g');
  v_base text;
  v_key text;
  v_n int := 1;
  v_row public.lead_categories;
begin
  if length(v_label) < 2 then raise exception 'Give the list a name'; end if;
  if length(v_label) > 60 then raise exception 'Keep the list name under 60 characters'; end if;
  if exists (select 1 from public.lead_categories where lower(label) = lower(v_label)) then
    raise exception 'A list called "%" already exists', v_label;
  end if;

  v_base := left(btrim(regexp_replace(lower(v_label), '[^a-z0-9]+', '_', 'g'), '_'), 40);
  if v_base = '' then v_base := 'list'; end if;
  v_key := v_base;
  while exists (select 1 from public.lead_categories where key = v_key) loop
    v_n := v_n + 1;
    v_key := v_base || '_' || v_n;
  end loop;

  insert into public.lead_categories (key, label, sort)
  values (v_key, v_label, coalesce((select max(sort) from public.lead_categories), 0) + 1)
  returning * into v_row;
  return v_row;
end;
$$;

-- CRM: founders only.
create or replace function public.create_lead_category(p_label text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v public.lead_categories;
begin
  if not public.is_founder() then raise exception 'Only founders can add lists'; end if;
  v := botw._make_category(p_label);
  return jsonb_build_object('key', v.key, 'label', v.label);
end;
$$;
revoke execute on function public.create_lead_category(text) from public, anon;
grant execute on function public.create_lead_category(text) to authenticated;

-- Telegram assistant (only offered when a founder is speaking).
create or replace function botw.create_list(p_label text, p_actor uuid, p_by text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v public.lead_categories;
begin
  v := botw._make_category(p_label);
  return jsonb_build_object('key', v.key, 'label', v.label, 'created_by', p_by);
end;
$$;

revoke all on function botw._make_category(text) from public, anon, authenticated;
revoke all on function botw.create_list(text, uuid, text) from public, anon, authenticated;
grant execute on function botw.create_list(text, uuid, text) to crm_bot;

notify pgrst, 'reload schema';
