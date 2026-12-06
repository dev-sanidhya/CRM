// Files Jas can make and send in Telegram: Excel exports, PDF reports and PDF decks.
// PDFs are drawn with pdfkit (no browser needed on the free server) in the Aperture deck theme:
// cream / ink / orange, Archivo Black uppercase headlines with orange highlight blocks behind key
// words (*like this*), JetBrains Mono labels, 3px borders with hard offset shadows, light text.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import * as XLSX from 'xlsx';
import { sql } from './db.js';
import { istParts, longNow } from './time.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FONT = {
  black: path.join(ROOT, 'assets/fonts/ArchivoBlack.ttf'),
  body: path.join(ROOT, 'assets/fonts/Archivo.ttf'),
  mono: path.join(ROOT, 'assets/fonts/JetBrainsMono.ttf'),
};
const C = { cream: '#F2EEE7', ink: '#0B0B0A', orange: '#F26A21', card: '#FAF8F3', mute: '#6B6760', line: '#0B0B0A', dim: '#B9B3A8' };

export const safeName = (s, ext) => `${String(s || 'aperture').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'aperture'}_${istParts().date}.${ext}`;

// ---------------------------------------------------------------- Excel

const IST = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function cell(v) {
  if (v == null) return '';
  if (v instanceof Date) {
    const p = Object.fromEntries(IST.formatToParts(v).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }
  if (Array.isArray(v)) return v.map(cell).join(', ');
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}: ${cell(x)}`).join(' | ');
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 15 && !v.startsWith('+') && !/^0\d/.test(v)) return Number(v);
  return v;
}
const pretty = (k) => String(k).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Run one read-only query for an export (bigger cap than chat answers). */
async function exportQuery(text) {
  const q = String(text || '').trim().replace(/;+\s*$/, '');
  if (!/^(select|with)\b/i.test(q)) throw new Error('Only SELECT / WITH queries are allowed.');
  if (q.includes(';')) throw new Error('One statement at a time.');
  return sql.begin('read only', (tx) => tx.unsafe(`select * from (${q}) as q limit 5000`));
}

export async function makeExcel({ filename, sheets }) {
  const wb = XLSX.utils.book_new();
  const counts = [];
  for (const s of sheets) {
    const rows = await exportQuery(s.sql);
    const cols = rows.columns?.map((c) => c.name) ?? Object.keys(rows[0] ?? {});
    const aoa = [cols.map(pretty), ...rows.map((r) => cols.map((c) => cell(r[c])))];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = cols.map((c, i) => ({ wch: Math.min(60, Math.max(8, ...aoa.slice(0, 200).map((r) => String(r[i] ?? '').length + 2))) }));
    if (rows.length) ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: cols.length - 1 } }) };
    const name = String(s.name || `Sheet${counts.length + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, ws, name);
    counts.push({ sheet: name, rows: rows.length, columns: cols.length });
  }
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return { buffer: buf, name: safeName(filename, 'xlsx'), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', counts };
}

// ---------------------------------------------------------------- PDF helpers

function newDoc(size) {
  const doc = new PDFDocument({ size, margin: 0, autoFirstPage: false, info: { Title: 'Aperture', Author: 'Aperture' } });
  doc.registerFont('black', FONT.black);
  doc.registerFont('body', FONT.body);
  doc.registerFont('mono', FONT.mono);
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((res) => doc.on('end', () => res(Buffer.concat(chunks))));
  return { doc, done };
}

/** Headline with *highlighted* words drawn on an orange block. Returns the height used. */
function headline(doc, text, x, y, { size, width, color = C.ink, hlText = C.ink, lineGap = 0.12 }) {
  const tokens = [];
  String(text || '').toUpperCase().split(/(\*[^*]+\*)/).forEach((part) => {
    const hl = part.startsWith('*') && part.endsWith('*');
    part.replace(/\*/g, '').split(/\s+/).filter(Boolean).forEach((w) => tokens.push({ w, hl }));
  });
  doc.font('black').fontSize(size);
  const space = doc.widthOfString(' ');
  const lh = size * (1 + lineGap);
  const lines = [[]];
  let lw = 0;
  for (const t of tokens) {
    const w = doc.widthOfString(t.w);
    if (lw && lw + space + w > width) { lines.push([]); lw = 0; }
    lines[lines.length - 1].push({ ...t, width: w });
    lw += (lw ? space : 0) + w;
  }
  lines.forEach((ln, i) => {
    let cx = x;
    const cy = y + i * lh;
    ln.forEach((t, j) => {
      if (t.hl) {
        const padX = size * 0.12;
        const ext = j < ln.length - 1 && ln[j + 1].hl ? space : 0;
        doc.rect(cx - padX, cy - size * 0.02, t.width + padX * 2 + ext, size * 1.02).fill(C.orange);
      }
      cx += t.width + space;
    });
    cx = x;
    ln.forEach((t) => {
      doc.fillColor(t.hl ? hlText : color).text(t.w, cx, cy, { lineBreak: false });
      cx += t.width + space;
    });
  });
  return lines.length * lh;
}

function mono(doc, text, x, y, { size = 8, color = C.ink, width, align = 'left', spacing = 1.2 } = {}) {
  doc.font('mono').fontSize(size).fillColor(color).text(String(text || '').toUpperCase(), x, y, { width, align, characterSpacing: spacing, lineBreak: !!width });
}

function eyebrow(doc, text, x, y, color = C.ink) {
  doc.rect(x, y + 3.5, 18, 2.2).fill(C.orange);
  mono(doc, text, x + 26, y, { size: 8.5, color });
}

/** Card with a 3px border and a hard offset shadow. */
function card(doc, x, y, w, h, { fill = C.card, shadow = C.ink, border = C.ink, offset = 6 } = {}) {
  doc.rect(x + offset, y + offset, w, h).fill(shadow);
  doc.rect(x, y, w, h).fill(fill);
  doc.lineWidth(2.5).rect(x, y, w, h).stroke(border);
}

/** The shutter mark: a tilted orange square with a six-blade aperture. */
function mark(doc, cx, cy, s, rot = -8) {
  doc.save().rotate(rot, { origin: [cx, cy] });
  doc.rect(cx - s / 2 + s * 0.07, cy - s / 2 + s * 0.07, s, s).fill(C.ink);
  doc.rect(cx - s / 2, cy - s / 2, s, s).fill(C.orange);
  doc.lineWidth(Math.max(2, s * 0.03)).rect(cx - s / 2, cy - s / 2, s, s).stroke(C.ink);
  const r = s * 0.3;
  doc.lineWidth(Math.max(2, s * 0.035)).circle(cx, cy, r).stroke(C.ink);
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i;
    doc.moveTo(cx + Math.cos(a) * r * 0.42, cy + Math.sin(a) * r * 0.42)
      .lineTo(cx + Math.cos(a + 0.9) * r, cy + Math.sin(a + 0.9) * r).stroke(C.ink);
  }
  doc.restore();
}

const plainText = (t) => String(t || '').replace(/\*/g, '');

/** Draw a big number on one line, shrinking the font until it fits the width. */
function bigValue(doc, value, x, y, w, size) {
  const t = fmtNum(value);
  let s = size;
  doc.font('black');
  while (s > 12 && doc.fontSize(s).widthOfString(t) > w) s -= 1;
  doc.fontSize(s).fillColor(C.ink).text(t, x, y + (size - s) * 0.6, { lineBreak: false });
}

const fmtNum = (v) => (typeof v === 'number' ? v.toLocaleString('en-IN') : String(v ?? ''));

// ---------------------------------------------------------------- PDF report (A4)

const A4 = { w: 595.28, h: 841.89, m: 44 };

export async function makeReport({ title, subtitle, sections = [] }) {
  const { doc, done } = newDoc('A4');
  let page = 0;
  let y = 0;
  const W = A4.w - A4.m * 2;

  const chrome = (dark = false) => {
    page += 1;
    doc.addPage();
    doc.rect(0, 0, A4.w, A4.h).fill(dark ? C.ink : C.cream);
    const fg = dark ? C.cream : C.ink;
    mono(doc, 'Aperture', A4.m, 24, { size: 7.5, color: fg });
    mono(doc, plainText(title || 'Report').slice(0, 48), A4.m, 24, { size: 7.5, color: dark ? C.dim : C.mute, width: W, align: 'center' });
    mono(doc, 'aperturecm.in', A4.m, 24, { size: 7.5, color: fg, width: W, align: 'right' });
    doc.rect(A4.m, 38, W, 1.5).fill(fg);
    mono(doc, String(page).padStart(2, '0'), A4.m, A4.h - 28, { size: 7.5, color: fg });
    mono(doc, `Generated ${longNow()} IST`, A4.m, A4.h - 28, { size: 7, color: dark ? C.dim : C.mute, width: W, align: 'right' });
    y = 62;
  };
  const need = (h) => { if (y + h > A4.h - 56) chrome(); };

  // Cover band
  chrome();
  y = 92;
  eyebrow(doc, subtitle ? plainText(subtitle).slice(0, 70) : 'Report', A4.m, y);
  y += 26;
  y += headline(doc, title || 'Report', A4.m, y, { size: 34, width: W - 110 }) + 14;
  mark(doc, A4.w - A4.m - 40, 150, 62, 8);
  mono(doc, istParts().date, A4.m, y, { size: 8, color: C.mute });
  y += 30;

  for (const s of sections) {
    need(70);
    if (s.heading) {
      eyebrow(doc, s.kicker || 'Section', A4.m, y);
      y += 18;
      y += headline(doc, s.heading, A4.m, y, { size: 17, width: W }) + 10;
    }
    if (s.text) {
      doc.font('body').fontSize(10).fillColor(C.ink);
      const h = doc.heightOfString(s.text, { width: W, lineGap: 2.5 });
      need(h + 6);
      doc.text(s.text, A4.m, y, { width: W, lineGap: 2.5 });
      y += h + 12;
    }
    if (s.stats?.length) {
      const n = Math.min(4, s.stats.length);
      const gap = 12;
      const cw = (W - gap * (n - 1) - 6) / n;
      for (let i = 0; i < s.stats.length; i += n) {
        need(84);
        s.stats.slice(i, i + n).forEach((st, j) => {
          const x = A4.m + j * (cw + gap);
          card(doc, x, y, cw, 70, { fill: st.highlight ? C.orange : C.card, offset: 5 });
          bigValue(doc, st.value, x + 12, y + 12, cw - 24, 24);
          mono(doc, st.label, x + 12, y + 46, { size: 7, color: C.ink, width: cw - 24 });
        });
        y += 88;
      }
    }
    if (s.bullets?.length) {
      doc.font('body').fontSize(10);
      for (const b of s.bullets) {
        const h = doc.heightOfString(String(b), { width: W - 18, lineGap: 2 });
        need(h + 8);
        doc.rect(A4.m, y + 4.5, 7, 7).fill(C.orange);
        doc.font('body').fontSize(10).fillColor(C.ink).text(String(b), A4.m + 18, y, { width: W - 18, lineGap: 2 });
        y += h + 7;
      }
      y += 6;
    }
    if (s.table?.columns?.length) {
      const cols = s.table.columns;
      const rows = (s.table.rows || []).slice(0, 300);
      const cw = W / cols.length;
      const drawHead = () => {
        doc.rect(A4.m, y, W, 20).fill(C.ink);
        cols.forEach((c, i) => mono(doc, c, A4.m + i * cw + 6, y + 6.5, { size: 6.5, color: C.cream, width: cw - 10 }));
        y += 20;
      };
      need(44);
      drawHead();
      rows.forEach((r, ri) => {
        doc.font('body').fontSize(8.5);
        const h = Math.max(18, ...cols.map((_, i) => doc.heightOfString(String(r[i] ?? ''), { width: cw - 12 }) + 9));
        if (y + h > A4.h - 56) { chrome(); drawHead(); }
        if (ri % 2) doc.rect(A4.m, y, W, h).fill(C.card);
        cols.forEach((_, i) => doc.font(i === 0 ? 'black' : 'body').fontSize(i === 0 ? 8 : 8.5).fillColor(C.ink).text(String(r[i] ?? ''), A4.m + i * cw + 6, y + 5, { width: cw - 12 }));
        doc.lineWidth(0.6).moveTo(A4.m, y + h).lineTo(A4.m + W, y + h).stroke(C.ink);
        y += h;
      });
      y += 16;
    }
    y += 6;
  }

  doc.end();
  return { buffer: await done, name: safeName(plainText(title), 'pdf'), mime: 'application/pdf', pages: page };
}

// ---------------------------------------------------------------- PDF deck (16:9)

const S = { w: 960, h: 540, m: 56 };

export async function makeDeck({ title, slides = [] }) {
  const { doc, done } = newDoc([S.w, S.h]);
  const total = slides.length;
  const W = S.w - S.m * 2;

  slides.forEach((sl, i) => {
    const type = sl.type || 'bullets';
    const dark = sl.dark ?? ['statement', 'close'].includes(type);
    const fg = dark ? C.cream : C.ink;
    doc.addPage();
    doc.rect(0, 0, S.w, S.h).fill(dark ? C.ink : C.cream);
    // header strip + footer
    mono(doc, 'Aperture', S.m, 26, { size: 8, color: fg });
    mono(doc, plainText(sl.kicker || title || ''), S.m, 26, { size: 8, color: dark ? C.dim : C.mute, width: W, align: 'center' });
    mono(doc, 'aperturecm.in', S.m, 26, { size: 8, color: fg, width: W, align: 'right' });
    doc.rect(S.m, 42, W, 1.5).fill(fg);
    mono(doc, `${String(i + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`, S.m, S.h - 30, { size: 8, color: fg });

    const body = (text, x, y, w, size = 12.5, color = dark ? C.dim : C.mute) => {
      if (!text) return 0;
      doc.font('body').fontSize(size).fillColor(color).text(String(text), x, y, { width: w, lineGap: 3 });
      return doc.heightOfString(String(text), { width: w, lineGap: 3 });
    };

    if (type === 'cover' || type === 'close') {
      mark(doc, S.w - S.m - 120, S.h / 2 - 6, 150, type === 'cover' ? -8 : 8);
      let y = 150;
      if (sl.eyebrow) { eyebrow(doc, sl.eyebrow, S.m, y, fg); y += 30; }
      y += headline(doc, sl.heading || title, S.m, y, { size: type === 'cover' ? 54 : 46, width: W - 260, color: fg, hlText: C.ink }) + 18;
      body(sl.body, S.m, y, W - 300, 13);
      if (type === 'close' && sl.contact) mono(doc, sl.contact, S.m, S.h - 78, { size: 9, color: C.orange, width: W - 260 });
      return;
    }

    let y = 84;
    if (sl.eyebrow) { eyebrow(doc, sl.eyebrow, S.m, y, fg); y += 26; }

    if (type === 'statement') {
      y = 150;
      y += headline(doc, sl.heading, S.m, y, { size: 46, width: W - 60, color: fg, hlText: C.ink }) + 22;
      body(sl.body, S.m, y, W * 0.6, 13.5);
      return;
    }

    y += headline(doc, sl.heading, S.m, y, { size: 32, width: W, color: fg, hlText: C.ink }) + 8;
    if (sl.body) y += body(sl.body, S.m, y, W * 0.7, 12) + 10;
    y += 10;
    const bottom = S.h - 58;

    if (type === 'stats' && sl.stats?.length) {
      const n = Math.min(4, sl.stats.length);
      const gap = 22;
      const cw = (W - gap * (n - 1) - 10) / n;
      const ch = Math.min(230, bottom - y - 14);
      y += Math.max(0, (bottom - y - ch) / 2 - 8);
      sl.stats.slice(0, 4).forEach((st, j) => {
        const x = S.m + j * (cw + gap);
        card(doc, x, y, cw, ch, { fill: st.highlight ? C.orange : C.card, offset: 10 });
        bigValue(doc, st.value, x + 20, y + 28, cw - 40, 58);
        mono(doc, st.label, x + 20, y + ch - 78, { size: 8.5, color: C.ink, width: cw - 40 });
        if (st.note) doc.font('body').fontSize(11).fillColor(C.ink).text(st.note, x + 20, y + ch - 56, { width: cw - 40, height: 44, ellipsis: true });
      });
      return;
    }

    if (type === 'table' && sl.table?.columns?.length) {
      const cols = sl.table.columns;
      const rows = (sl.table.rows || []).slice(0, 8);
      const cw = W / cols.length;
      const rh = Math.min(36, (bottom - y - 26) / Math.max(rows.length, 1));
      y += Math.max(0, (bottom - y - (26 + rh * rows.length)) / 2 - 8);
      card(doc, S.m, y, W, 26 + rh * rows.length, { fill: C.card, offset: 8 });
      doc.rect(S.m, y, W, 26).fill(C.ink);
      cols.forEach((c, k) => mono(doc, c, S.m + k * cw + 12, y + 9, { size: 7.5, color: C.cream, width: cw - 20 }));
      rows.forEach((r, ri) => {
        const ry = y + 26 + ri * rh;
        if (ri) doc.lineWidth(0.8).moveTo(S.m, ry).lineTo(S.m + W, ry).stroke(C.ink);
        cols.forEach((_, k) => doc.font(k === 0 ? 'black' : 'body').fontSize(10).fillColor(C.ink)
          .text(String(r[k] ?? ''), S.m + k * cw + 12, ry + rh / 2 - 6, { width: cw - 20, height: rh - 4, lineBreak: false, ellipsis: true }));
      });
      doc.lineWidth(2.5).rect(S.m, y, W, 26 + rh * rows.length).stroke(C.ink);
      return;
    }

    // bullets / cards (default): up to 4 boxed points
    const items = (sl.points || sl.bullets || []).slice(0, 4).map((p) => (typeof p === 'string' ? { title: p } : p));
    if (!items.length) return;
    const n = items.length;
    const gap = 20;
    const cw = (W - gap * (n - 1) - 10) / n;
    const ch = Math.min(250, bottom - y - 14);
    y += Math.max(0, (bottom - y - ch) / 2 - 8);
    items.forEach((it, j) => {
      const x = S.m + j * (cw + gap);
      card(doc, x, y, cw, ch, { fill: it.highlight ? C.orange : C.card, offset: 10 });
      doc.lineWidth(2).rect(x + 18, y + 18, 28, 28).stroke(C.ink);
      mono(doc, String(j + 1).padStart(2, '0'), x + 18, y + 28, { size: 8, color: C.ink, width: 28, align: 'center', spacing: 0 });
      doc.font('black').fontSize(17).fillColor(C.ink).text(String(it.title || '').toUpperCase(), x + 18, y + 64, { width: cw - 36, lineGap: 1, height: 84, ellipsis: true });
      if (it.text) doc.font('body').fontSize(11.5).fillColor(C.ink).text(it.text, x + 18, y + ch - 74, { width: cw - 36, height: 62, ellipsis: true, lineGap: 2 });
    });
  });

  doc.end();
  return { buffer: await done, name: safeName(plainText(title), 'pdf'), mime: 'application/pdf', pages: total };
}

// ---------------------------------------------------------------- sending

export async function sendDocument(chatId, file, caption = '', replyTo = null) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  if (replyTo) form.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  // Pictures (charts, timelines) go as photos so they show inline; everything else as a file.
  const method = file.photo ? 'sendPhoto' : 'sendDocument';
  form.append(file.photo ? 'photo' : 'document', new Blob([file.buffer], { type: file.mime }), file.name);
  const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method} failed: ${data.description || res.status}`);
}

/** Save locally (for scripts/tests). */
export function saveFile(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, file.name);
  fs.writeFileSync(p, file.buffer);
  return p;
}
