-- Delete a lead list. Founders only (CRM: public.delete_lead_category) and the Telegram
-- assistant when a founder asks (botw.delete_list). Leads never disappear with a list: if the
-- list still has leads, they (and its import records) move to the list given in p_move_to first.
-- The last remaining list can't be deleted.

create or replace function botw._drop_category(p_key text, p_move_to text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_label text;
  v_to_label text;
  v_leads int;
begin
  select label into v_label from public.lead_categories where key = p_key;
  if v_label is null then raise exception 'Unknown list %', p_key; end if;
  if (select count(*) from public.lead_categories) <= 1 then
    raise exception 'Can''t delete the only list';
  end if;

  select count(*) into v_leads from public.leads where category = p_key;
  if v_leads > 0 or exists (select 1 from public.sheet_imports where category = p_key) then
    if p_move_to is null or p_move_to = p_key then
      raise exception '"%" still has % lead(s). Choose another list to move them to first.', v_label, v_leads;
    end if;
    select label into v_to_label from public.lead_categories where key = p_move_to;
    if v_to_label is null then raise exception 'Unknown list %', p_move_to; end if;
    update public.leads set category = p_move_to where category = p_key;
    update public.sheet_imports set category = p_move_to where category = p_key;
  end if;

  delete from public.lead_categories where key = p_key;
  return jsonb_build_object('deleted', v_label, 'moved_leads', v_leads, 'moved_to', v_to_label);
end;
$$;

create or replace function public.delete_lead_category(p_key text, p_move_to text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_founder() then raise exception 'Only founders can delete lists'; end if;
  return botw._drop_category(p_key, p_move_to);
end;
$$;
revoke execute on function public.delete_lead_category(text, text) from public, anon;
grant execute on function public.delete_lead_category(text, text) to authenticated;

create or replace function botw.delete_list(p_key text, p_move_to text, p_actor uuid, p_by text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v jsonb;
begin
  perform botw._begin(p_actor, p_by);
  v := botw._drop_category(p_key, p_move_to);
  return v || jsonb_build_object('deleted_by', p_by);
end;
$$;

revoke all on function botw._drop_category(text, text) from public, anon, authenticated;
revoke all on function botw.delete_list(text, text, uuid, text) from public, anon, authenticated;
grant execute on function botw.delete_list(text, text, uuid, text) to crm_bot;

notify pgrst, 'reload schema';
