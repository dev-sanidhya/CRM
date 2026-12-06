// Pictures Jas can send on Telegram (PNG, drawn as SVG in the Aperture style, rendered with
// resvg, free): a lead's timeline, the follow-up / leak radar, the pipeline flowchart and
// generic bar / line charts for any KPI. Phone first: tall, 1080 px wide, big text.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Resvg } from '@resvg/resvg-js';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { sql } from './db.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FONTS = ['ArchivoBlack.ttf', 'Archivo.ttf', 'JetBrainsMono.ttf'].map((f) => path.join(ROOT, 'assets/fonts', f));
const C = { bg: '#F2EEE7', ink: '#0B0B0A', orange: '#F26A21', grey: '#8A857C', line: '#D9D3C8', card: '#FFFFFF', red: '#C8371D', green: '#2F7D4F', soft: '#E7E1D6' };
const W = 1080;
const PAD = 56;
const H1 = 'Archivo Black';
const BODY = 'Archivo';
const MONO = 'JetBrains Mono';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fit = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const text = (x, y, s, { size = 26, font = BODY, color = C.ink, anchor = 'start', weight = 400, spacing = 0 } = {}) =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" fill="${color}" text-anchor="${anchor}" font-weight="${weight}" letter-spacing="${spacing}">${esc(s)}</text>`;
const rect = (x, y, w, h, fill, { r = 0, stroke = 'none', sw = 0, dash = '' } = {}) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`;
/** Wrap text into lines of at most n characters. */
function wrap(s, n, max = 3) {
  const words = String(s ?? '').replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((`${cur} ${w}`).trim().length > n) { if (cur) lines.push(cur); cur = w; } else cur = `${cur} ${w}`.trim();
    if (lines.length === max) break;
  }
  if (cur && lines.length < max) lines.push(cur);
  if (lines.length === max && words.join(' ').length > lines.join(' ').length) lines[max - 1] = `${lines[max - 1].replace(/[.…,;:\s]+$/, '').slice(0, n - 1)}…`;
  return lines;
}

const IST = (d, opts) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', ...opts });
const day = (d) => IST(d, { day: 'numeric', month: 'short' });
const dayTime = (d) => IST(d, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(' am', 'am').replace(' pm', 'pm');

function header(title, subtitle, kicker) {
  let s = rect(0, 0, W, 10, C.orange);
  s += text(PAD, 70, kicker.toUpperCase(), { font: MONO, size: 20, color: C.grey, spacing: 3 });
  const lines = wrap(title, 30, 2);
  lines.forEach((l, i) => { s += text(PAD, 128 + i * 56, l, { font: H1, size: 48 }); });
  const y = 128 + (lines.length - 1) * 56 + 46;
  if (subtitle) s += text(PAD, y, fit(subtitle, 70), { size: 24, color: C.grey });
  return { svg: s, y: y + 34 };
}
const footer = (h) => text(W - PAD, h - 28, `APERTURE CRM · JAS · ${IST(new Date(), { day: 'numeric', month: 'short', year: 'numeric' }).toUpperCase()}`, { font: MONO, size: 16, color: C.grey, anchor: 'end', spacing: 2 });

function render(body, h, name) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}">${rect(0, 0, W, h, C.bg)}${body}${footer(h)}</svg>`;
  const png = new Resvg(svg, { font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: BODY }, fitTo: { mode: 'width', value: W } }).render().asPng();
  const safe = String(name).replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'chart';
  return { name: `${safe}.png`, mime: 'image/png', buffer: png, photo: true };
}

const OUTCOME = {
  no_answer: ['No answer', C.grey], busy: ['Busy / cut', C.grey], switched_off: ['Switched off', C.grey], wrong_number: ['Wrong number', C.red],
  callback: ['Call back', C.ink], interested: ['Interested', C.orange], details_sent: ['Deck sent', C.orange], demo_booked: ['Review booked', C.green],
  not_interested: ['Not interested', C.red], dnc: ['Do not call', C.red], connected: ['Spoke', C.ink],
};
const STAGE = { new: 'New', attempted: 'Tried', contacted: 'Spoke', qualified: 'Interested', meeting_booked: 'Review booked', proposal_sent: 'Proposal sent', won: 'Won', lost: 'Lost' };
const HEALTH = {
  overdue: ['Overdue follow-up', C.red], no_next_step: ['Spoke, but no next step', C.red], review_no_outcome: ['Review passed, no outcome', C.orange],
  deck_going_cold: ['Deck going cold', C.orange], warm_going_cold: ['Warm lead going cold', C.orange], on_track: ['On track', C.green],
};

// 1. Lead timeline --------------------------------------------------------------

export async function leadTimeline(leadId) {
  const [lead] = await sql`select l.*, c.label as list, p.name as caller from leads l
    left join lead_categories c on c.key = l.category left join profiles p on p.id = l.assigned_to where l.id = ${leadId}`;
  if (!lead) throw new Error('Lead not found');
  const [health] = await sql`select health from botw.lead_health where lead_id = ${leadId}`;
  const [ins] = await sql`select cause, hint from public.lead_insights where id = ${leadId}`;
  const acts = await sql`select a.type, a.outcome, a.summary, a.answered, a.created_at, a.to_stage, a.next_at, p.name as who
    from activities a left join profiles p on p.id = a.actor where a.lead_id = ${leadId} order by a.created_at desc limit 40`;
  const rems = await sql`select kind, due_at, note, status from reminders where lead_id = ${leadId} and status <> 'done' order by due_at`;

  const events = acts.reverse().map((a) => {
    if (a.type === 'call') {
      const [label, color] = OUTCOME[a.outcome] || ['Call', C.ink];
      const note = a.summary && a.summary !== label ? a.summary : '';
      return { at: a.created_at, title: `${a.answered ? 'Call · ' : 'Dial · '}${label}`, note, color, filled: true, who: a.who };
    }
    if (a.type === 'status_change') return { at: a.created_at, title: `Stage → ${STAGE[a.to_stage] || a.to_stage}`, note: '', color: C.ink, filled: false, who: a.who };
    return { at: a.created_at, title: 'Note', note: a.summary, color: C.grey, filled: false, who: a.who };
  });
  const future = rems.map((r) => ({
    at: r.due_at, planned: true, overdue: new Date(r.due_at) < new Date(),
    title: `${r.kind === 'demo' ? 'Review' : r.kind === 'callback' ? 'Callback' : 'Follow-up'} ${new Date(r.due_at) < new Date() ? '(overdue)' : '(planned)'}`,
    note: r.note || '', color: new Date(r.due_at) < new Date() ? C.red : C.orange,
  }));

  const sub = [lead.list, STAGE[lead.stage], lead.city, lead.team_size ? `team ${lead.team_size}` : null, lead.caller ? `caller ${lead.caller}` : null].filter(Boolean).join(' · ');
  const hd = header(lead.business_name, sub, 'Lead timeline');
  let s = hd.svg;
  let y = hd.y;

  // Status strip
  const [hl, hc] = HEALTH[health?.health] || (lead.closed_at ? [lead.junk_at ? 'In junk' : 'Closed', C.grey] : ['On track', C.green]);
  s += rect(PAD, y, W - 2 * PAD, 64, C.card, { r: 10, stroke: C.line, sw: 2 });
  s += `<circle cx="${PAD + 34}" cy="${y + 32}" r="11" fill="${hc}"/>`;
  s += text(PAD + 58, y + 41, hl, { font: H1, size: 26, color: hc });
  const calls = acts.filter((a) => a.type === 'call');
  s += text(W - PAD - 24, y + 41, `${calls.length} call${calls.length === 1 ? '' : 's'} · ${calls.filter((a) => a.answered).length} spoke`, { font: MONO, size: 20, color: C.grey, anchor: 'end' });
  y += 84;
  if (ins) {
    s += text(PAD, y + 30, fit(ins.cause, 60), { font: H1, size: 24, color: C.ink });
    wrap(`Next: ${ins.hint}`, 70, 2).forEach((l, i) => { s += text(PAD, y + 66 + i * 30, l, { size: 22, color: C.grey }); });
    y += 120;
  } else y += 20;

  const x0 = PAD + 190; // the vertical line
  if (!events.length && !future.length) { s += text(PAD, y + 20, 'No calls or notes yet.', { size: 28, color: C.grey }); return render(s, y + 120, `${lead.business_name} timeline`); }
  const nowT = Date.now();
  const drawItem = (e) => {
    const lines = e.note ? wrap(e.note, 52, 2) : [];
    const h = 46 + lines.length * 32 + 18;
    s += `<line x1="${x0}" y1="${y - 6}" x2="${x0}" y2="${y + h}" stroke="${e.planned ? C.line : C.ink}" stroke-width="4"${e.planned ? ' stroke-dasharray="8 8"' : ''}/>`;
    s += text(x0 - 30, y + 30, day(e.at), { font: MONO, size: 20, color: e.overdue ? C.red : C.grey, anchor: 'end' });
    s += text(x0 - 30, y + 56, IST(e.at, { hour: 'numeric', minute: '2-digit', hour12: true }), { font: MONO, size: 17, color: C.grey, anchor: 'end' });
    s += e.filled || e.planned
      ? `<circle cx="${x0}" cy="${y + 22}" r="13" fill="${e.planned ? C.bg : e.color}" stroke="${e.color}" stroke-width="${e.planned ? 5 : 0}"/>`
      : `<circle cx="${x0}" cy="${y + 22}" r="10" fill="${C.bg}" stroke="${e.color}" stroke-width="4"/>`;
    s += text(x0 + 34, y + 32, e.title, { font: H1, size: 26, color: e.planned ? e.color : (e.color === C.grey ? C.ink : e.color) });
    if (e.who) s += text(W - PAD, y + 32, e.who, { font: MONO, size: 17, color: C.grey, anchor: 'end' });
    lines.forEach((l, i) => { s += text(x0 + 34, y + 70 + i * 32, l, { size: 23, color: C.ink }); });
    y += h;
  };
  const gapMark = (days, label) => {
    const col = days >= 5 ? C.red : C.grey;
    s += `<line x1="${x0}" y1="${y - 6}" x2="${x0}" y2="${y + 40}" stroke="${col}" stroke-width="4" stroke-dasharray="6 8"/>`;
    s += text(x0 + 34, y + 26, label, { font: MONO, size: 20, color: col });
    y += 54;
  };
  const section = (label, col) => {
    s += text(PAD, y + 34, label, { font: MONO, size: 18, color: col, spacing: 2 });
    s += `<line x1="${PAD + label.length * 13 + 16}" y1="${y + 28}" x2="${W - PAD}" y2="${y + 28}" stroke="${C.line}" stroke-width="2"/>`;
    y += 62;
  };

  section('WHAT HAPPENED', C.grey);
  let prev = null;
  for (const e of events) {
    if (prev) {
      const gap = Math.floor((new Date(e.at) - new Date(prev.at)) / 86400000);
      if (gap >= 5) gapMark(gap, `${gap} days of silence`);
    }
    drawItem(e);
    prev = e;
  }
  if (!events.length) { s += text(x0 + 34, y + 20, 'No calls yet', { size: 24, color: C.grey }); y += 50; }
  if (prev) {
    const since = Math.floor((nowT - new Date(prev.at)) / 86400000);
    if (since >= 1) gapMark(since, `${since} day${since === 1 ? '' : 's'} since the last touch`);
  }
  const overdue = future.filter((f) => f.overdue);
  const planned = future.filter((f) => !f.overdue);
  if (overdue.length) { y += 10; section('MISSED, STILL OPEN', C.red); overdue.forEach(drawItem); }
  // TODAY line
  y += 14;
  s += `<line x1="${PAD}" y1="${y + 4}" x2="${W - PAD}" y2="${y + 4}" stroke="${C.ink}" stroke-width="3"/>`;
  s += rect(x0 - 70, y - 14, 140, 36, C.ink, { r: 18 }) + text(x0, y + 11, 'TODAY', { font: MONO, size: 18, color: C.bg, anchor: 'middle', spacing: 2 });
  y += 40;
  if (planned.length) { section('PLANNED NEXT', C.orange); planned.forEach(drawItem); }
  else if (!lead.closed_at) { s += text(PAD, y + 34, overdue.length ? 'Nothing new planned: do the missed step first.' : 'Nothing planned next. This lead will slip.', { font: H1, size: 26, color: C.red }); y += 60; }
  return render(s, y + 90, `${lead.business_name} timeline`);
}

// 2. Leak radar ------------------------------------------------------------------

const ACTION = {
  overdue: 'Do it: call them today, or move the follow-up to a real date.',
  no_next_step: 'They spoke to us but nothing is scheduled. Set a follow-up.',
  review_no_outcome: 'Tell Jas how each review went: fit, not fit or no-show.',
  deck_going_cold: 'Deck sent, no follow-up for 4+ days. Call before it dies.',
  warm_going_cold: 'Was interested, silent 7+ days. Call this week.',
};

export async function leakRadar({ callerName = null, category = null } = {}) {
  const rows = await sql`
    select h.*, p.name as caller, c.label as list from botw.lead_health h
    left join profiles p on p.id = h.assigned_to left join lead_categories c on c.key = h.category
    where (${category}::text is null or h.category = ${category}::text)
      and (${callerName}::text is null or p.name ilike ${callerName}::text)`;
  const load = await sql`
    select (r.due_at at time zone 'Asia/Kolkata')::date as d, count(*)::int as n,
           count(*) filter (where r.kind = 'demo')::int as reviews
    from reminders r join leads l on l.id = r.lead_id
    where r.status <> 'done' and l.junk_at is null
      and r.due_at >= (date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')
      and r.due_at < (date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '14 days') at time zone 'Asia/Kolkata'
    group by 1 order by 1`;
  const [rev] = await sql`select count(*)::int as n from leads where revisit_at is not null and revisit_at <= now() + interval '3 days'`;

  const buckets = ['overdue', 'no_next_step', 'review_no_outcome', 'deck_going_cold', 'warm_going_cold'];
  const by = Object.fromEntries(buckets.map((b) => [b, rows.filter((r) => r.health === b).sort((a, b2) => b2.warmth - a.warmth || b2.days_since_touch - a.days_since_touch)]));
  const atRisk = buckets.reduce((n, b) => n + by[b].length, 0);
  const warmOpen = rows.filter((r) => r.warmth >= 2).length;

  const hd = header('Where leads are slipping', [category && `list ${category}`, callerName && `caller ${callerName}`, `${rows.length} open leads`].filter(Boolean).join(' · '), 'Leak radar');
  let s = hd.svg;
  let y = hd.y;

  // Big numbers
  const stats = [[atRisk, 'leads slipping', atRisk ? C.red : C.green], [warmOpen, 'leads we spoke to, still open', C.ink], [by.review_no_outcome.length, 'reviews missing outcome', by.review_no_outcome.length ? C.orange : C.green], [rev.n, 'to pitch again soon', rev.n ? C.orange : C.grey]];
  const bw = (W - 2 * PAD - 3 * 16) / 4;
  stats.forEach(([n, l, col], i) => {
    const x = PAD + i * (bw + 16);
    s += rect(x, y, bw, 130, C.card, { r: 10, stroke: C.line, sw: 2 });
    s += text(x + 22, y + 72, n, { font: H1, size: 58, color: col });
    wrap(l, 16, 2).forEach((t, j) => { s += text(x + 22, y + 102 + j * 22, t.toUpperCase(), { font: MONO, size: 15, color: C.grey, spacing: 1 }); });
  });
  y += 170;

  // 14-day follow-up load
  s += text(PAD, y, 'FOLLOW-UPS DUE, NEXT 14 DAYS', { font: MONO, size: 18, color: C.grey, spacing: 2 });
  y += 44;
  const max = Math.max(4, ...load.map((l) => l.n));
  const cw = (W - 2 * PAD) / 14;
  const startDay = new Date(IST(new Date(), { year: 'numeric', month: '2-digit', day: '2-digit' }).split('/').reverse().join('-'));
  for (let i = 0; i < 14; i++) {
    const d = new Date(startDay.getTime() + i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const l = load.find((r) => new Date(r.d).toISOString().slice(0, 10) === key) || { n: 0, reviews: 0 };
    const bh = Math.round((l.n / max) * 120);
    const x = PAD + i * cw;
    s += rect(x + 6, y + 130 - bh, cw - 12, Math.max(bh, 2), i === 0 ? C.orange : C.ink, { r: 4 });
    if (l.reviews) s += `<circle cx="${x + cw / 2}" cy="${y + 120 - bh}" r="7" fill="${C.green}"/>`;
    if (l.n) s += text(x + cw / 2, y + 122 - bh - (l.reviews ? 16 : 0), l.n, { font: MONO, size: 16, anchor: 'middle', color: C.ink });
    s += text(x + cw / 2, y + 158, i === 0 ? 'TODAY' : d.toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' }).slice(0, 2).toUpperCase(), { font: MONO, size: 14, anchor: 'middle', color: i === 0 ? C.orange : C.grey });
    s += text(x + cw / 2, y + 178, d.getUTCDate(), { font: MONO, size: 14, anchor: 'middle', color: C.grey });
  }
  s += `<circle cx="${W - PAD - 150}" cy="${y - 26}" r="7" fill="${C.green}"/>` + text(W - PAD, y - 20, 'has a review', { font: MONO, size: 15, color: C.grey, anchor: 'end' });
  y += 220;

  // Buckets
  for (const b of buckets) {
    const list = by[b];
    if (!list.length) continue;
    const [label, col] = HEALTH[b];
    s += rect(PAD, y, W - 2 * PAD, 54, col, { r: 8 });
    s += text(PAD + 22, y + 37, label, { font: H1, size: 26, color: C.bg });
    s += text(W - PAD - 22, y + 37, list.length, { font: H1, size: 28, color: C.bg, anchor: 'end' });
    y += 54;
    s += text(PAD + 4, y + 28, ACTION[b], { size: 21, color: C.grey });
    y += 46;
    for (const r of list.slice(0, 8)) {
      const last = r.last_outcome ? (OUTCOME[r.last_outcome]?.[0] || r.last_outcome) : 'not called';
      const detail = b === 'overdue' ? `was due ${day(r.oldest_overdue)}` : `${r.days_since_touch} days silent`;
      s += rect(PAD, y, W - 2 * PAD, 76, C.card, { r: 8, stroke: C.line, sw: 2 });
      s += rect(PAD, y, 8, 76, col, { r: 2 });
      s += text(PAD + 26, y + 34, fit(r.business_name, 38), { font: H1, size: 24 });
      s += text(PAD + 26, y + 62, fit(`${r.list || r.category} · ${last}${r.team_size ? ` · team ${r.team_size}` : ''}`, 56), { size: 20, color: C.grey });
      s += text(W - PAD - 20, y + 34, detail, { font: MONO, size: 19, color: col, anchor: 'end' });
      y += 86;
    }
    if (list.length > 8) { s += text(PAD + 26, y + 16, `+ ${list.length - 8} more`, { font: MONO, size: 19, color: C.grey }); y += 36; }
    y += 18;
  }
  if (!atRisk) { s += text(PAD, y + 30, 'Nothing is slipping right now.', { font: H1, size: 30, color: C.green }); y += 60; }
  return render(s, y + 80, 'Leak radar');
}

// 3. Pipeline flowchart ------------------------------------------------------------

export async function pipelineFlow({ days = null, category = null } = {}) {
  const since = days ? new Date(Date.now() - days * 86400000) : new Date(0);
  const [f] = await sql`
    with l as (
      select l.* from leads l where l.created_at >= ${since} and (${category}::text is null or l.category = ${category}::text)
    ), a as (
      select a.lead_id, bool_or(a.answered) as spoke, bool_or(a.outcome = 'demo_booked') as booked
      from activities a join l on l.id = a.lead_id where a.type = 'call' group by a.lead_id
    )
    select count(*)::int as total,
      count(*) filter (where l.attempt_count > 0)::int as called,
      count(*) filter (where a.spoke)::int as spoke,
      count(*) filter (where a.spoke and (l.details_sent_at is not null or l.stage in ('qualified', 'meeting_booked', 'proposal_sent', 'won') or a.booked or l.last_outcome = 'interested'))::int as interested,
      count(*) filter (where a.booked or l.stage in ('meeting_booked', 'proposal_sent', 'won'))::int as booked,
      count(*) filter (where l.review_outcome in ('fit', 'not_fit'))::int as held,
      count(*) filter (where l.review_outcome = 'fit')::int as fit,
      count(*) filter (where l.stage = 'won')::int as won,
      count(*) filter (where l.review_outcome = 'no_show')::int as no_show,
      count(*) filter (where l.review_outcome = 'not_fit')::int as not_fit,
      count(*) filter (where l.attempt_count > 0 and not coalesce(a.spoke, false) and l.last_outcome = 'wrong_number')::int as wrong_number,
      count(*) filter (where a.spoke and l.closed_at is not null and l.last_outcome in ('not_interested', 'dnc'))::int as lost_after_talk,
      count(*) filter (where l.junk_at is not null)::int as junk
    from l left join a on a.lead_id = l.id`;
  const reasons = await sql`
    select coalesce(loss_reason, 'unknown') as r, count(*)::int as n from leads
    where created_at >= ${since} and (${category}::text is null or category = ${category}::text)
      and closed_at is not null and last_outcome in ('not_interested', 'dnc')
    group by 1 order by 2 desc limit 4`;
  const [stuck] = await sql`
    select count(*) filter (where health in ('overdue', 'no_next_step'))::int as leaking,
           count(*) filter (where health in ('deck_going_cold', 'warm_going_cold'))::int as cooling,
           count(*) filter (where health = 'review_no_outcome')::int as no_outcome
    from botw.lead_health where (${category}::text is null or category = ${category}::text)`;

  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '–');
  const RL = { has_system: 'has a system', too_small: 'too small', budget: 'budget', not_now: 'not now', agency: 'agency', wrong_person: 'wrong person', other: 'other', unknown: 'no reason' };
  const parts = (arr) => arr.filter(([n]) => n > 0).map(([n, l]) => `${n} ${l}`).join(', ');
  const topReason = reasons.find((r) => r.r !== 'unknown');
  const steps = [
    { n: f.total, label: 'Leads in the CRM' },
    { n: f.called, label: 'Called at least once', why: 'not called yet' },
    { n: f.spoke, label: 'Picked up and spoke', why: `never picked up${f.wrong_number ? ` (${f.wrong_number} wrong numbers)` : ''}` },
    { n: f.interested, label: 'Interested / deck sent', why: `not interested${topReason ? ` (top reason: ${RL[topReason.r]})` : ''}` },
    { n: f.booked, label: 'Review booked', why: `interested, review not booked${stuck.cooling ? ` (${stuck.cooling} going cold)` : ''}` },
    { n: f.held, label: 'Review happened', why: parts([[stuck.no_outcome, 'reviews with no outcome logged'], [f.no_show, 'no-shows']]) || 'not held yet' },
    { n: f.fit, label: 'Good fit', why: 'not a fit' },
    { n: f.won, label: 'Won (client)', why: 'not closed yet' },
  ].map((st, i, arr) => ({ ...st, drop: i ? arr[i - 1].n - st.n : 0 }));
  const worst = steps.slice(1).reduce((a, b) => (b.drop > a.drop ? b : a), steps[1]);

  const hd = header('How leads flow, and where they drop', [days ? `last ${days} days` : 'all time', category && `list ${category}`, f.junk ? `${f.junk} in junk (counted)` : null].filter(Boolean).join(' · '), 'Pipeline flowchart');
  let s = hd.svg;
  let y = hd.y;
  if (worst && worst.drop > 0) {
    s += rect(PAD, y, W - 2 * PAD, 74, C.card, { r: 10, stroke: C.red, sw: 3 });
    s += text(PAD + 24, y + 47, fit(`Biggest drop: ${worst.drop} ${worst.why.replace(/ \(.*\)$/, '')}`, 52), { font: H1, size: 26, color: C.red });
    y += 110;
  }
  y += 10;
  const bx = PAD;
  const bwid = 470;
  const boxH = 104;
  const gapY = 64;
  const max = Math.max(1, f.total);
  steps.forEach((st, i) => {
    const prev = steps[i - 1];
    if (i > 0) {
      s += `<line x1="${bx + bwid / 2}" y1="${y - gapY}" x2="${bx + bwid / 2}" y2="${y - 10}" stroke="${C.ink}" stroke-width="4"/>`;
      s += `<polygon points="${bx + bwid / 2 - 11},${y - 18} ${bx + bwid / 2 + 11},${y - 18} ${bx + bwid / 2},${y - 2}" fill="${C.ink}"/>`;
      if (prev.n) s += text(bx + bwid / 2 + 22, y - gapY / 2 + 8, `${pct(st.n, prev.n)} go on`, { font: MONO, size: 20, color: C.grey });
    }
    const last = i === steps.length - 1;
    s += rect(bx, y, bwid, boxH, last ? C.orange : C.ink, { r: 12 });
    const barW = Math.max(6, Math.round(((bwid - 40) * st.n) / max));
    s += rect(bx + 20, y + boxH - 22, bwid - 40, 8, '#3A3935', { r: 4 }) + rect(bx + 20, y + boxH - 22, barW, 8, last ? C.ink : C.orange, { r: 4 });
    s += text(bx + 24, y + 58, st.n, { font: H1, size: 46, color: C.bg });
    s += text(bx + 24 + String(st.n).length * 33 + 18, y + 54, fit(st.label, 24), { size: 24, color: C.bg });
    if (i > 0 && st.drop > 0) {
      const dx = bx + bwid + 60;
      s += `<line x1="${bx + bwid}" y1="${y - gapY / 2 - 6}" x2="${dx - 8}" y2="${y - gapY / 2 - 6}" stroke="${C.red}" stroke-width="3" stroke-dasharray="7 7"/>`;
      s += `<polygon points="${dx - 16},${y - gapY / 2 - 15} ${dx - 16},${y - gapY / 2 + 3} ${dx},${y - gapY / 2 - 6}" fill="${C.red}"/>`;
      const dl = wrap(st.why, 28, 2);
      const dh = 50 + dl.length * 28;
      s += rect(dx, y - gapY / 2 - 6 - 30, W - PAD - dx, dh, C.card, { r: 10, stroke: C.red, sw: 2 });
      s += text(dx + 18, y - gapY / 2 - 6 + 4, `−${st.drop}`, { font: H1, size: 30, color: C.red });
      dl.forEach((t, j) => { s += text(dx + 18, y - gapY / 2 - 6 + 36 + j * 28, t, { size: 21, color: C.ink }); });
    }
    y += boxH + gapY;
  });
  y -= gapY - 20;
  if (stuck.leaking) {
    s += rect(PAD, y, W - 2 * PAD, 80, C.red, { r: 10 });
    s += text(PAD + 24, y + 50, `${stuck.leaking} open leads are slipping right now. Ask Jas for the leak radar.`, { font: H1, size: 23, color: C.bg });
    y += 100;
  }
  return render(s, y + 70, 'Pipeline flowchart');
}

// 4. Generic chart ------------------------------------------------------------------

export function makeChart({ title, subtitle, type, labels, series, unit = '' }) {
  const hd = header(title, subtitle, type === 'line' ? 'Trend' : 'Chart');
  let s = hd.svg;
  let y = hd.y + 10;
  const colors = [C.orange, C.ink, C.grey];
  if (series.length > 1) {
    series.forEach((se, i) => { s += rect(PAD + i * 260, y - 16, 22, 22, colors[i], { r: 4 }) + text(PAD + i * 260 + 34, y + 2, fit(se.name, 16), { size: 22 }); });
    y += 40;
  }
  const all = series.flatMap((se) => se.values.map(Number)).filter((v) => Number.isFinite(v));
  const max = Math.max(1, ...all);
  const fmt = (v) => `${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 })}${unit}`;
  if (type === 'bar' && series.length === 1) {
    const order = labels.map((l, i) => i).sort((i, j) => (Number(series[0].values[j]) || 0) - (Number(series[0].values[i]) || 0));
    labels = order.map((i) => labels[i]);
    series = [{ ...series[0], values: order.map((i) => series[0].values[i]) }];
  }
  if (type === 'bar') {
    const labelW = 330;
    const rowH = series.length > 1 ? 30 * series.length + 26 : 58;
    labels.forEach((lab, i) => {
      s += text(PAD, y + 34, fit(lab, 22), { size: 24, color: C.ink });
      series.forEach((se, j) => {
        const v = Number(se.values[i]) || 0;
        const bw = Math.round(((W - 2 * PAD - labelW - 110) * v) / max);
        const by = y + 12 + j * 30;
        s += rect(PAD + labelW, by, Math.max(bw, 3), series.length > 1 ? 24 : 34, colors[j], { r: 4 });
        s += text(PAD + labelW + Math.max(bw, 3) + 12, by + (series.length > 1 ? 19 : 26), fmt(v), { font: MONO, size: 20, color: C.ink });
      });
      y += rowH;
    });
    return render(s, y + 90, title);
  }
  // line
  const ch = 520;
  const x0 = PAD + 70;
  const x1 = W - PAD;
  const top = y + 10;
  for (let g = 0; g <= 4; g++) {
    const gy = top + ch - (ch * g) / 4;
    s += `<line x1="${x0}" y1="${gy}" x2="${x1}" y2="${gy}" stroke="${C.line}" stroke-width="2"/>`;
    s += text(x0 - 12, gy + 7, fmt((max * g) / 4), { font: MONO, size: 17, color: C.grey, anchor: 'end' });
  }
  const step = labels.length > 1 ? (x1 - x0) / (labels.length - 1) : 0;
  series.forEach((se, j) => {
    const pts = se.values.map((v, i) => [x0 + i * step, top + ch - (ch * (Number(v) || 0)) / max]);
    s += `<polyline points="${pts.map((p) => p.join(',')).join(' ')}" fill="none" stroke="${colors[j]}" stroke-width="5" stroke-linejoin="round"/>`;
    pts.forEach(([px, py]) => { s += `<circle cx="${px}" cy="${py}" r="6" fill="${colors[j]}"/>`; });
    const lastP = pts[pts.length - 1];
    if (lastP) s += text(lastP[0], lastP[1] - 16, fmt(se.values[se.values.length - 1]), { font: MONO, size: 19, anchor: 'end', color: colors[j] });
  });
  const every = Math.ceil(labels.length / 8);
  labels.forEach((lab, i) => { if (i % every === 0 || i === labels.length - 1) s += text(x0 + i * step, top + ch + 34, fit(lab, 8), { font: MONO, size: 16, color: C.grey, anchor: 'middle' }); });
  return render(s, top + ch + 120, title);
}

// Tools --------------------------------------------------------------------------------

export function chartTools(outbox) {
  const keep = (f) => { outbox.push(f); return { made: f.name, sent_after_reply: true }; };
  const ok = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
  const err = (m) => ({ content: [{ type: 'text', text: `ERROR: ${m}` }], isError: true });
  return [
    tool('chart_lead_timeline',
      'Draw one lead\'s timeline as a picture (sent in the chat after your reply): every dial, conversation, note and stage change in order, silent gaps of 5+ days in red, planned and overdue follow-ups after the TODAY line, and its health (on track / overdue / no next step / going cold). Use it when a founder asks about a lead\'s history, or to show why a lead is slipping.',
      { lead_id: z.string().uuid() },
      async (a) => { try { return ok(keep(await leadTimeline(a.lead_id))); } catch (e) { return err(e.message); } }),
    tool('chart_leak_radar',
      'Draw the leak radar picture: open leads at risk grouped by why (overdue follow-up, spoke but no next step, review passed without outcome, deck going cold, warm going cold), big numbers, and the follow-up load for the next 14 days. Use it for "what are we losing", follow-up questions, and in daily or weekly updates when anything is at risk.',
      { category: z.string().optional().describe('List key to limit to'), caller: z.string().optional().describe('Caller name to limit to') },
      async (a) => { try { return ok(keep(await leakRadar({ category: a.category || null, callerName: a.caller || null }))); } catch (e) { return err(e.message); } }),
    tool('chart_pipeline_flow',
      'Draw the pipeline flowchart: leads → called → conversation → interested / deck → review booked → review held → fit → won, with the conversion % between steps and red boxes for where leads drop off (never picked up, loss reasons, no-shows, not booked yet). Junk leads are included, so the numbers are true. Use it for funnel, conversion, "where do we lose leads" and efficiency questions.',
      { days: z.number().int().min(1).max(3650).optional().describe('Only leads added in the last N days; omit for all time'), category: z.string().optional() },
      async (a) => { try { return ok(keep(await pipelineFlow({ days: a.days || null, category: a.category || null }))); } catch (e) { return err(e.message); } }),
    tool('chart_custom',
      'Draw any KPI as a picture from numbers you already queried: a horizontal bar chart (compare lists, callers, reasons, cities...) or a line chart (a trend over days or weeks). Up to 3 series, up to 40 labels.',
      {
        title: z.string().max(80), subtitle: z.string().max(90).optional(), type: z.enum(['bar', 'line']),
        labels: z.array(z.string()).min(1).max(40),
        series: z.array(z.object({ name: z.string(), values: z.array(z.number()) })).min(1).max(3),
        unit: z.string().max(4).optional().describe('e.g. "%"'),
      },
      async (a) => {
        try {
          if (a.series.some((se) => se.values.length !== a.labels.length)) return err('Each series needs one value per label');
          return ok(keep(makeChart(a)));
        } catch (e) { return err(e.message); }
      }),
  ];
}
