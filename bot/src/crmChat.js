// Ask Jas inside the CRM. The CRM's server forwards the signed-in person's Supabase session; the bot
// checks it with Supabase and looks the person up itself (name, role), so nothing the CRM sends about
// who they are is trusted. The answer runs in the background and the CRM polls the history.
// Each profile has its own chat (a fixed chat id derived from the profile id), separate from Telegram.
import crypto from 'node:crypto';
import { runAgent } from './agent.js';
import { sql } from './db.js';

const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_ANON_KEY || '';
const pending = new Map(); // chatId -> { since, error }
const seen = new Map(); // token -> { profile, until }
let lastWhy = '';

/** A stable bigint chat id for a profile, far away from Telegram ids. */
export function chatIdFor(profileId) {
  const hex = String(profileId).replace(/-/g, '').slice(0, 12);
  return 8_000_000_000_000_000 + (parseInt(hex, 16) % 1_000_000_000_000_000);
}

let jwks = { keys: [], at: 0 };
async function signingKey(kid) {
  if (Date.now() - jwks.at > 3600_000 || !jwks.keys.some((k) => k.kid === kid)) {
    const r = await fetch(`${SB_URL}/auth/v1/.well-known/jwks.json`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    const d = r?.ok ? await r.json().catch(() => null) : null;
    if (d?.keys) jwks = { keys: d.keys, at: Date.now() };
  }
  const jwk = jwks.keys.find((k) => k.kid === kid);
  return jwk ? crypto.createPublicKey({ key: jwk, format: 'jwk' }) : null;
}

/** Verify a Supabase access token (ES256) the same way the CRM does: signature, expiry, audience. */
async function verify(token) {
  const [h, p, sig] = token.split('.');
  if (!h || !p || !sig) return null;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (header.alg !== 'ES256') return null;
  const key = await signingKey(header.kid);
  if (!key) return null;
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  if (!ok || !claims.sub || claims.aud !== 'authenticated' || (claims.exp ?? 0) * 1000 < Date.now()) return null;
  if (claims.iss && !String(claims.iss).startsWith(SB_URL)) return null;
  return claims.sub;
}

/** The CRM user behind this request, from their Supabase session token. */
async function whoIs(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !SB_URL) { lastWhy = !token ? 'no token' : 'no supabase config'; return null; }
  const hit = seen.get(token);
  if (hit && hit.until > Date.now()) return hit.profile;
  const userId = await verify(token).catch(() => null);
  if (!userId) { lastWhy = 'bad token'; return null; }
  const [profile] = await sql`select id, name, role from profiles where id = ${userId}`;
  if (!profile) { lastWhy = 'no profile'; return null; }
  seen.set(token, { profile, until: Date.now() + 5 * 60_000 });
  if (seen.size > 200) seen.delete(seen.keys().next().value);
  return profile;
}

async function body(req) {
  const chunks = [];
  for await (const c of req) { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 100_000) throw new Error('too big'); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };

async function save(chatId, role, text) {
  const [r] = await sql.begin('read write', (tx) => tx`insert into bot_messages (chat_id, role, text) values (${chatId}, ${role}, ${text}) returning id`);
  return r.id;
}

async function answer({ chatId, name, role, text, leadId }) {
  try {
    let lead = '';
    if (leadId) {
      const [l] = await sql`select business_name from leads where id = ${leadId}`;
      if (l) lead = ` They are asking about the lead "${l.business_name}" (lead id ${leadId}), opened from its page in the CRM.`;
    }
    const out = await runAgent({
      task: `Answer ${name}'s latest message. They are typing in the "Ask Jas" chat inside the CRM (not Telegram); your final text is shown there.${lead} Pictures and files you make are shown in the chat. This is a quick chat on a phone: keep the reply to at most 6 short lines (the answer or recommendation first, then only what is needed to act; a line they can say on the call if relevant). No section headings. Go longer only if they ask for detail.`,
      chatId, speaker: name, role, kind: 'crm_chat',
    });
    const id = await save(chatId, 'assistant', `${out.text}${out.files.length ? `\n[Sent: ${out.files.map((f) => f.name).join(', ')}]` : ''}`);
    for (const f of out.files) {
      await sql.begin('read write', (tx) => tx`insert into botw.chat_files (chat_id, message_id, name, mime, data) values (${chatId}, ${id}, ${f.name}, ${f.mime}, ${f.buffer})`);
    }
    pending.delete(chatId);
  } catch (e) {
    console.error('crm chat failed', e);
    pending.set(chatId, { since: Date.now(), error: 'Sorry, I hit a problem answering that. Please try again.' });
  }
}

/** Handles /crm/* routes. Returns true when it handled the request. */
export async function handleCrm(req, res, url) {
  if (!url.pathname.startsWith('/crm/')) return false;
  try {
    const who = await whoIs(req);
    if (!who) { json(res, 401, { error: 'Jas could not confirm who you are. Refresh the page and try again.', why: lastWhy }); return true; }
    const chatId = chatIdFor(who.id);

    if (req.method === 'POST' && url.pathname === '/crm/ask') {
      const b = await body(req);
      const text = String(b.text || '').trim().slice(0, 4000);
      const name = who.name;
      const role = who.role === 'founder' ? 'founder' : 'caller';
      const leadId = /^[0-9a-f-]{36}$/i.test(b.leadId || '') ? b.leadId : null;
      if (!text || !name) { json(res, 400, { error: 'empty' }); return true; }
      if (pending.get(chatId) && !pending.get(chatId).error) { json(res, 409, { error: 'busy' }); return true; }
      await save(chatId, 'user', `[${name}] ${text}`);
      pending.set(chatId, { since: Date.now() });
      json(res, 202, { ok: true });
      answer({ chatId, name, role, text, leadId });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/crm/history') {
      const rows = await sql`select id, role, text, at from bot_messages where chat_id = ${chatId} order by id desc limit 40`;
      const ids = rows.filter((r) => r.role === 'assistant').map((r) => r.id);
      const files = ids.length ? await sql`select id, message_id, name, mime from botw.chat_files where chat_id = ${chatId} and message_id = any(${ids})` : [];
      const p = pending.get(chatId);
      json(res, 200, {
        messages: rows.reverse().map((r) => ({
          id: String(r.id), role: r.role, at: r.at,
          text: r.role === 'user' ? r.text.replace(/^\[[^\]]+\]\s*/, '') : r.text.replace(/\n\[Sent: [^\]]*\]$/, ''),
          files: files.filter((f) => String(f.message_id) === String(r.id)).map((f) => ({ id: String(f.id), name: f.name, mime: f.mime })),
        })),
        pending: Boolean(p && !p.error), error: p?.error || null,
      });
      if (p?.error) pending.delete(chatId);
      return true;
    }

    const fm = url.pathname.match(/^\/crm\/file\/(\d+)$/);
    if (req.method === 'GET' && fm) {
      const [f] = await sql`select name, mime, data from botw.chat_files where id = ${fm[1]} and chat_id = ${chatId}`;
      if (!f) { json(res, 404, { error: 'not found' }); return true; }
      res.writeHead(200, { 'Content-Type': f.mime, 'Content-Disposition': `inline; filename="${f.name.replace(/"/g, '')}"`, 'Cache-Control': 'private, max-age=86400' });
      res.end(f.data);
      return true;
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('crm route failed', e.message);
    if (!res.headersSent) json(res, 500, { error: 'failed' });
  }
  return true;
}
