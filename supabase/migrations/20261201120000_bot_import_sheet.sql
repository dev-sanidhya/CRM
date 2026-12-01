-- Let the Telegram assistant import a lead sheet when a founder asks (link or file sent in chat).
-- Same rules as public.import_leads (match by phone, update existing, never duplicate), but:
--   * the bot cannot be auth.uid(), so the founder who asked is recorded as imported_by,
--   * new leads (and existing unassigned ones) go to p_assign, normally the caller, so they show
--     up on her Today list; a founder importing in the CRM leaves them unassigned instead,
--   * the column layout is cached in sheet_layouts exactly like the CRM does.

create or replace function botw.import_sheet(
  p_signature text,
  p_layout_label text,
  p_mapping jsonb,
  p_rows jsonb,
  p_sheet_url text,
  p_sheet_tab text,
  p_category text,
  p_assign uuid,
  p_actor uuid,
  p_by text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_layout uuid;
  v_row jsonb;
  v_new int := 0;
  v_updated int := 0;
  v_lead uuid;
  v_assigned uuid;
  v_import uuid;
  v_label text;
begin
  perform botw._begin(p_actor, p_by);
  select label into v_label from public.lead_categories where key = p_category;
  if v_label is null then raise exception 'Unknown list %', p_category; end if;
  if p_assign is not null and not exists (select 1 from public.profiles where id = p_assign) then
    raise exception 'Unknown person to assign the leads to';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'No lead rows to import';
  end if;

  insert into public.sheet_layouts (header_signature, label, column_mapping, status_map)
  values (p_signature, p_layout_label, p_mapping, '{}'::jsonb)
  on conflict (header_signature) do update set header_signature = excluded.header_signature
  returning id into v_layout;

  insert into public.sheet_imports (sheet_url, sheet_tab, layout_id, imported_by, row_count, new_lead_count, updated_lead_count, category)
  values (p_sheet_url, p_sheet_tab, v_layout, p_actor, jsonb_array_length(p_rows), 0, 0, p_category)
  returning id into v_import;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_lead := null;
    select id, assigned_to into v_lead, v_assigned from public.leads where phone = (v_row->>'phone');
    if v_lead is not null then
      v_assigned := coalesce(v_assigned, p_assign);
      update public.leads set
        business_name = v_row->>'business_name',
        city = v_row->>'city',
        website = v_row->>'website',
        score = nullif(v_row->>'score', '')::numeric,
        extra_fields = coalesce(v_row->'extra_fields', '{}'::jsonb),
        sheet_import_id = v_import,
        assigned_to = v_assigned,
        category = p_category
      where id = v_lead;
      v_updated := v_updated + 1;
    else
      insert into public.leads (business_name, phone, city, website, stage, score, extra_fields, sheet_import_id, assigned_to, category)
      values (
        v_row->>'business_name', v_row->>'phone', v_row->>'city', v_row->>'website',
        coalesce(v_row->>'stage', 'new')::lead_stage,
        nullif(v_row->>'score', '')::numeric,
        coalesce(v_row->'extra_fields', '{}'::jsonb),
        v_import, p_assign, p_category
      )
      returning id into v_lead;
      v_assigned := p_assign;
      v_new := v_new + 1;
    end if;

    if (v_row->>'follow_up_date') is not null then
      insert into public.reminders (lead_id, assigned_to, due_at, note, source, requested_by)
      values (v_lead, v_assigned, (v_row->>'follow_up_date')::timestamptz, v_row->>'follow_up_note', 'telegram', p_by);
    end if;
  end loop;

  update public.sheet_imports set new_lead_count = v_new, updated_lead_count = v_updated where id = v_import;
  return jsonb_build_object('import_id', v_import, 'list', v_label, 'new_count', v_new, 'updated_count', v_updated);
end;
$$;

revoke all on function botw.import_sheet(text, text, jsonb, jsonb, text, text, text, uuid, uuid, text) from public, anon, authenticated;
grant execute on function botw.import_sheet(text, text, jsonb, jsonb, text, text, text, uuid, uuid, text) to crm_bot;

notify pgrst, 'reload schema';
