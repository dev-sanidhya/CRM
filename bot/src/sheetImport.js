// Import a lead sheet from Telegram: a Google Sheet link, or an .xlsx/.xls/.csv file sent in chat.
// Mirrors the CRM's import (src/app/(app)/sheets/actions.ts): pick the tab that holds the leads,
// find the header row, reuse a cached column layout or ask Groq to map the columns, then write
// through botw.import_sheet. preview() reads everything but writes nothing.
import * as XLSX from 'xlsx';
import { sql } from './db.js';

const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const GROQ_KEY = process.env.GROQ_API_KEY || '';
const HEADER_SCAN_ROWS = 10;
const PHONE_RE = /(?:\+?\d[\d\s().-]{8,}\d)/;

export function normalizePhone(raw) {
  const first = String(raw || '').trim().split(/[/,;]| or /i)[0].trim();
  const hasPlus = first.startsWith('+');
  const digits = first.replace(/\D/g, '');
  if (hasPlus) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  return digits ? `+${digits}` : '';
}

/** Rows of the tab that looks most like a lead list (most rows carrying a phone number). */
function leadTab(workbook) {
  const hidden = new Set((workbook.Workbook?.Sheets ?? []).filter((s) => s.Hidden).map((s) => s.name));
  let best = null;
  for (const name of workbook.SheetNames) {
    if (hidden.has(name)) continue;
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: false, defval: '' });
    const score = rows.filter((r) => r.some((c) => PHONE_RE.test(String(c ?? '')))).length * 1000 + rows.length;
    if (!best || score > best.score) best = { name, rows, score };
  }
  return best;
}

async function telegramFile(fileId) {
  const meta = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getFile`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file_id: fileId }),
    signal: AbortSignal.timeout(20000),
  }).then((r) => r.json());
  if (!meta.ok) throw new Error(meta.description || 'Could not get the file from Telegram');
  const res = await fetch(`https://api.telegram.org/file/bot${TG_TOKEN}/${meta.result.file_path}`, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Telegram file download failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

/** source: a Google Sheets link, or "telegram:<file_id>|<file name>" for a file sent in chat. */
async function readSource(source) {
  if (source && typeof source === 'object' && source.research) return source; // rows built by web research
  const s = String(source || '').trim();
  if (s.startsWith('telegram:')) {
    const [fileId, name = 'file.xlsx'] = s.slice('telegram:'.length).split('|');
    const buf = await telegramFile(fileId);
    const wb = name.toLowerCase().endsWith('.csv') ? XLSX.read(buf.toString('utf8'), { type: 'string' }) : XLSX.read(buf, { type: 'buffer' });
    const tab = leadTab(wb);
    return { label: `file:${name}`, tab: tab?.name ?? null, rows: tab?.rows ?? [], tabs: wb.SheetNames };
  }
  const id = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)?.[1];
  if (!id) throw new Error('That is not a Google Sheets link or a file I can read.');
  const gid = s.match(/[#&?]gid=(\d+)/)?.[1] ?? null;
  const url = `https://docs.google.com/spreadsheets/d/${id}/export?format=${gid ? `csv&gid=${gid}` : 'xlsx'}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Could not open that sheet (${res.status}). It must be shared as "anyone with the link can view".`);
  if (gid) {
    const wb = XLSX.read(await res.text(), { type: 'string' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
    return { label: s, tab: gid, rows, tabs: null };
  }
  const wb = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
  const tab = leadTab(wb);
  return { label: s, tab: tab?.name ?? null, rows: tab?.rows ?? [], tabs: wb.SheetNames };
}

async function inferMapping(headers, sample) {
  if (!GROQ_KEY) return null;
  const system = `You map spreadsheet column headers to a fixed CRM schema for a cold-call lead sheet. You will be given the exact list of column headers and one example data row.

Return strict JSON, using ONLY header names that appear EXACTLY in the given list (or null if no column fits):
{
  "business_name": header name for the company/business name, or null,
  "phone": header name for the phone number, or null,
  "city": header name for city/location, or null,
  "website": header name for a website URL, or null,
  "score": header name for a numeric priority/lead score, or null,
  "status": header name for call outcome/disposition/status, or null,
  "follow_up_date": header name for a follow-up/callback date, or null
}

business_name and phone are required — give your best guess for these even if uncertain. Do not invent header names that are not in the given list.`;
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-oss-20b', temperature: 0.1, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: `Headers: ${JSON.stringify(headers)}\n\nExample row:\n${JSON.stringify(sample, null, 2)}` }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return null;
  try {
    const m = JSON.parse((await res.json()).choices?.[0]?.message?.content || '{}');
    const ok = (v) => (typeof v === 'string' && headers.includes(v) ? v : null);
    const out = Object.fromEntries(['business_name', 'phone', 'city', 'website', 'score', 'status', 'follow_up_date'].map((k) => [k, ok(m[k])]));
    return out.business_name && out.phone ? out : null;
  } catch {
    return null;
  }
}

/** Read and map the sheet; returns everything needed to import, plus a summary. Writes nothing. */
export async function prepare(source) {
  const src = await readSource(source);
  const rows = src.rows.map((r) => r.map((c) => String(c ?? ''))).filter((r) => r.some((c) => c.trim()));
  if (!rows.length) throw new Error('That sheet looks empty.');

  const layouts = await sql`select id, label, column_mapping, status_map, header_signature from sheet_layouts`;
  let headerIdx = -1;
  let layout = null;
  for (let i = 0; i < Math.min(HEADER_SCAN_ROWS, rows.length); i++) {
    const hit = layouts.find((l) => l.header_signature === rows[i].join('|'));
    if (hit && hit.column_mapping?.phone && hit.column_mapping?.business_name) { headerIdx = i; layout = hit; break; }
  }
  if (!layout && src.mapping) {
    headerIdx = 0;
    layout = { id: null, label: 'Web research', column_mapping: src.mapping, status_map: {}, header_signature: rows[0].join('|') };
  }
  if (!layout) {
    headerIdx = rows.findIndex((r, i) => i < HEADER_SCAN_ROWS && r.filter((c) => c.trim()).length >= 3);
    if (headerIdx < 0) headerIdx = 0;
    const headers = rows[headerIdx];
    const sample = Object.fromEntries(headers.map((h, i) => [h, rows[headerIdx + 1]?.[i] ?? '']));
    const mapping = await inferMapping(headers, sample);
    if (!mapping) throw new Error(`I couldn't work out this sheet's columns. It needs clear headers for at least the business name and phone. Columns I found: ${headers.filter(Boolean).join(', ')}`);
    layout = { id: null, label: `Auto-detected (${headers.slice(0, 3).join(', ')}…)`, column_mapping: mapping, status_map: {}, header_signature: headers.join('|') };
  }

  const headers = rows[headerIdx];
  const map = layout.column_mapping;
  const statusMap = layout.status_map || {};
  const fixed = new Set([map.business_name, map.phone, map.city, map.website, map.score].filter(Boolean));
  const payload = [];
  let skipped = 0;
  for (const r of rows.slice(headerIdx + 1)) {
    const row = Object.fromEntries(headers.map((h, i) => [h, r[i] ?? '']));
    const phone = normalizePhone(row[map.phone]);
    const name = String(row[map.business_name] ?? '').trim();
    if (!phone || !name) { skipped++; continue; }
    const extra = {};
    for (const h of headers) { if (!fixed.has(h) && String(row[h] ?? '').trim()) extra[h] = String(row[h]).trim(); }
    let follow = null;
    if (map.follow_up_date && String(row[map.follow_up_date] ?? '').trim()) {
      const d = new Date(row[map.follow_up_date]);
      if (!isNaN(d.getTime())) follow = d.toISOString();
    }
    const scoreRaw = map.score ? row[map.score] : '';
    payload.push({
      business_name: name, phone,
      city: map.city ? String(row[map.city] ?? '').trim() || null : null,
      website: map.website ? String(row[map.website] ?? '').trim() || null : null,
      stage: statusMap[String(map.status ? row[map.status] ?? '' : '').trim()] ?? 'new',
      score: scoreRaw && !isNaN(Number(scoreRaw)) ? Number(scoreRaw) : null,
      extra_fields: extra,
      follow_up_date: follow,
      follow_up_note: follow ? 'Follow-up imported from sheet' : null,
    });
  }
  if (!payload.length) throw new Error(`No usable rows: all ${skipped} rows were missing a business name or phone.`);

  // Dedupe within the sheet by phone (the last row wins, as in the CRM).
  const byPhone = new Map(payload.map((p) => [p.phone, p]));
  const phones = [...byPhone.keys()];
  const existing = await sql`select l.phone, l.business_name, c.label as list from leads l left join lead_categories c on c.key = l.category where l.phone = any(${phones})`;
  return {
    src, layout, rows: [...byPhone.values()],
    summary: {
      read_from: src.label.startsWith('file:') ? src.label.slice(5) : 'Google Sheet',
      tab: src.tab, tabs_in_file: src.tabs,
      columns: Object.fromEntries(Object.entries(map).filter(([, v]) => v)),
      rows_read: rows.length - headerIdx - 1, usable: byPhone.size, skipped_no_name_or_phone: skipped,
      duplicates_in_sheet: payload.length - byPhone.size,
      new_leads: byPhone.size - existing.length, already_in_crm: existing.length,
      already_in_crm_examples: existing.slice(0, 5).map((e) => ({ name: e.business_name, current_list: e.list })),
      what_happens_to_existing: 'They keep their stage, calls, notes, follow-ups and caller. Only name, city, website, score, the extra sheet columns and the list are refreshed, and they move to the chosen list.',
      sample: [...byPhone.values()].slice(0, 3).map((p) => `${p.business_name}, ${p.city || 'no city'}, ${p.phone}`),
    },
  };
}

/** The caller (or a named person) who should get the new leads. */
export async function assignee(name) {
  const people = await sql`select id, name, role from profiles order by role desc, name`;
  if (name) {
    const n = name.toLowerCase();
    const hit = people.find((p) => p.name.toLowerCase() === n) || people.find((p) => p.name.toLowerCase().includes(n));
    if (!hit) throw new Error(`No one called ${name} in the CRM.`);
    return hit;
  }
  const callers = people.filter((p) => p.role === 'caller');
  return callers.length === 1 ? callers[0] : null;
}

export async function importSheet({ source, list, assignTo, actor, by }) {
  return importRows({ source, list, who: await assignee(assignTo), actor, by });
}

export async function importRows({ source, list, who, actor, by }) {
  const prep = await prepare(source);
  const [{ r }] = await sql.begin('read write', (tx) => tx`
    select botw.import_sheet(${prep.layout.header_signature}, ${prep.layout.label}, ${sql.json(prep.layout.column_mapping)},
      ${sql.json(prep.rows)}, ${prep.src.label}, ${prep.src.tab}, ${list}, ${who?.id ?? null}, ${actor}, ${by}) as r`);
  return { ...r, assigned_to: who?.name ?? 'nobody', summary: prep.summary };
}
