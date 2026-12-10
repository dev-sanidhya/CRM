// Telegram: founders link once with their own code; the bot then knows who is who in private
// chats and in groups. Works with long polling (always-on) or a webhook (hosts that sleep).
import dns from 'node:dns';
import net from 'node:net';
import { getState, setState, saveMessage } from './db.js';
import { runAgent, DIGEST_TASK } from './agent.js';
import { sendDocument } from './docs.js';
import { attachmentOf, rememberFile, fileNote } from './files.js';
import { resetChat } from './memory.js';
import { voiceOf, voiceEnabled, transcribe, MAX_VOICE_SECONDS } from './voice.js';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

// BOT_FOUNDERS="Sanidhya:CODE1,Atharva:CODE2"
const codes = (v) => String(v || '')
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => { const i = s.indexOf(':'); return { name: s.slice(0, i).trim(), code: s.slice(i + 1).trim() }; })
  .filter((f) => f.name && f.code);
export const FOUNDERS = codes(process.env.BOT_FOUNDERS);
// BOT_CALLERS="Diksha:CODE": callers get quick, read-only help on leads in a private chat.
export const CALLERS = codes(process.env.BOT_CALLERS);

let me = null; // the bot's own Telegram user

// Reaching Telegram from the host: prefer IPv4 and give each connection attempt time. Node's default
// tries IPv6 and IPv4 with a 250 ms cut-off, which on a slow route fails with ETIMEDOUT
// ("fetch failed"); that is what once dropped replies for a few minutes.
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Call the Telegram Bot API. Network errors, 5xx and 429 are retried with backoff (about 40 s in
 * total by default), so a short blip does not lose a reply. Errors Telegram reports for the request
 * itself (4xx) are not retried.
 */
export async function tg(method, params = {}, { retries = 5, timeoutMs = 20000 } = {}) {
  if (!TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const delays = [1000, 3000, 6000, 10000, 15000];
  for (let attempt = 0; ; attempt++) {
    let retryAfterMs = null;
    try {
      const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) return data.result;
      const retryable = res.status >= 500 || res.status === 429;
      if (!retryable || attempt >= retries) throw Object.assign(new Error(data.description || `HTTP ${res.status}`), { final: true });
      if (data.parameters?.retry_after) retryAfterMs = data.parameters.retry_after * 1000;
    } catch (e) {
      if (e.final || attempt >= retries) throw e;
    }
    const wait = retryAfterMs ?? delays[Math.min(attempt, delays.length - 1)];
    console.warn(`telegram ${method} failed, retry ${attempt + 1}/${retries} in ${Math.round(wait / 1000)} s`);
    await sleep(wait);
  }
}

async function whoAmI() {
  if (!me) me = await tg('getMe');
  return me;
}

export async function send(chatId, text, replyTo = null) {
  const t = String(text || '').trim() || '(nothing to report)';
  for (let i = 0; i < t.length; i += 3900) {
    const params = { chat_id: chatId, text: t.slice(i, i + 3900), disable_web_page_preview: true };
    if (replyTo && i === 0) params.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    await tg('sendMessage', params);
  }
}

// ---- who is linked ----
// people: [{ name, user_id, chat_id (their private chat), linked_at, role ('founder' when missing | 'caller') }]
// groups: [{ chat_id, title, enabled_by, at }]
export const people = async () => (await getState('people', [])) || [];
export const groups = async () => (await getState('groups', [])) || [];
const personFor = async (userId) => (await people()).find((p) => p.user_id === userId) || null;
const isCaller = (p) => p?.role === 'caller';
const founders = async () => (await people()).filter((p) => !isCaller(p));

/** Where the daily update goes: the founders' group(s) if any, else each founder privately. */
export async function broadcast(text, files = []) {
  const g = await groups();
  const targets = g.length ? g.map((x) => x.chat_id) : (await founders()).map((p) => p.chat_id).filter(Boolean);
  for (const chatId of targets) {
    try {
      await send(chatId, text);
      for (const f of files) await sendDocument(chatId, f).catch((e) => console.error('broadcast file failed', e.message));
      await saveMessage(chatId, 'assistant', `${text}${files.length ? `\n[Sent: ${files.map((f) => f.name).join(', ')}]` : ''}`);
    } catch (e) { console.error('broadcast failed', chatId, e.message); }
  }
  return targets.length;
}
export async function hasAudience() {
  return (await groups()).length > 0 || (await founders()).some((p) => p.chat_id);
}

function typingLoop(chatId) {
  const ping = () => tg('sendChatAction', { chat_id: chatId, action: 'typing' }, { retries: 0, timeoutMs: 8000 }).catch(() => {});
  ping();
  const t = setInterval(ping, 4500);
  return () => clearInterval(t);
}

const help = (username, inGroup) => `I'm Jas, the Aperture CRM analyst. ${inGroup ? `In this group, mention me (@${username}) or reply to one of my messages. Voice notes work too: reply to me or say "Jas".` : 'Just ask, by text or voice note. To import leads, paste a Google Sheet link or send the .xlsx/.csv file.'} For example:
- How did today go?
- Who are the hottest leads right now?
- What happened with StoryBizz?
- Compare this week with last week

Commands: /report (today's update now), /reset (forget this chat's history), /help`;

const callerHelp = (name) => `Hi ${name}, I'm Jas. Ask me anything about a lead and I'll help you quickly, by text or voice note. For example:
- What happened with Global Tree, and what should I say when I call?
- Who should I call first today?
- Research Studio Square before my call
- They said "we already have a CRM". How do I answer?

I can read the CRM but I don't change it: log your calls in the CRM as usual. /reset starts this chat fresh.`;

async function link(msg, code) {
  const caller = CALLERS.find((f) => f.code === code);
  const founder = FOUNDERS.find((f) => f.code === code) || caller;
  if (!founder) return null;
  if (caller && msg.chat.type !== 'private') return null; // callers only talk to Jas privately
  const list = await people();
  const others = list.filter((p) => p.name !== founder.name && p.user_id !== msg.from.id);
  const entry = {
    name: founder.name,
    user_id: msg.from.id,
    chat_id: msg.chat.type === 'private' ? msg.chat.id : (list.find((p) => p.name === founder.name)?.chat_id ?? null),
    linked_at: new Date().toISOString(),
    role: caller ? 'caller' : 'founder',
  };
  await setState('people', [...others, entry]);
  return entry;
}

async function enableGroup(chat, person) {
  const g = await groups();
  if (g.some((x) => x.chat_id === chat.id)) return false;
  await setState('groups', [...g, { chat_id: chat.id, title: chat.title || '', enabled_by: person.name, at: new Date().toISOString() }]);
  return true;
}

// One question at a time per chat.
const busy = new Map();

export async function handleUpdate(update) {
  const msg = update.message;
  if (!msg || !msg.chat || !msg.from || msg.from.is_bot) return;
  const bot = await whoAmI();
  const chat = msg.chat;
  const inGroup = chat.type === 'group' || chat.type === 'supergroup';
  if (!inGroup && chat.type !== 'private') return;
  const raw = String(msg.text || msg.caption || '').trim();
  const person = await personFor(msg.from.id);

  // Bot added to a group: enable it only if a linked founder added it.
  if (inGroup && Array.isArray(msg.new_chat_members) && msg.new_chat_members.some((u) => u.id === bot.id)) {
    if (!person || isCaller(person)) return send(chat.id, 'I only work for the Aperture founders. A founder needs to link first: message me privately with /start and your code.');
    await enableGroup(chat, person);
    return send(chat.id, `Thank you, Sir. I'm set up for this group: the daily update will come here at 7:00 pm IST.\n\n${help(bot.username, true)}`);
  }

  // Commands may be addressed as /cmd@BotName in groups.
  const cmdMatch = raw.match(/^\/(\w+)(?:@(\w+))?(?:\s+(.*))?$/s);
  const cmd = cmdMatch && (!cmdMatch[2] || cmdMatch[2].toLowerCase() === bot.username.toLowerCase()) ? cmdMatch[1].toLowerCase() : null;
  const arg = cmdMatch ? (cmdMatch[3] || '').trim() : '';

  // "Ask Jas about this lead" from the CRM opens t.me/<bot>?start=lead_<id without dashes>.
  const hex = !inGroup && person && cmd === 'start' ? arg.match(/^lead_([0-9a-f]{32})$/i)?.[1] : null;
  const deepLead = hex ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toLowerCase() : null;

  if ((cmd === 'start' || cmd === 'link') && !deepLead) {
    if (arg) {
      const linked = await link(msg, arg);
      if (!linked) return send(chat.id, 'That code is not right. Check it and send /start followed by your code.');
      if (inGroup) await enableGroup(chat, linked);
      if (isCaller(linked)) return send(chat.id, `Linked. Welcome, ${linked.name}.\n\n${callerHelp(linked.name)}`);
      return send(chat.id, `Linked. Welcome, Sir.\n\n${help(bot.username, inGroup)}`, inGroup ? msg.message_id : null);
    }
    if (person) return send(chat.id, isCaller(person) ? `You're already linked, ${person.name}.\n\n${callerHelp(person.name)}` : `You're already linked, Sir.\n\n${help(bot.username, inGroup)}`);
    return inGroup ? null : send(chat.id, 'This bot is private. Send /start followed by your personal code.');
  }

  // Everyone else is ignored (silently in groups).
  if (!person) return inGroup ? null : send(chat.id, 'This bot is private. Send /start followed by your personal code.');
  // Callers use Jas only in their own private chat, and only for help on leads.
  const caller = isCaller(person);
  if (caller && inGroup) return;
  if (caller && (cmd === 'report' || cmd === 'enable')) return send(chat.id, `That's for the founders, ${person.name}. Ask me about any lead instead.`);
  if (caller && cmd === 'help') return send(chat.id, callerHelp(person.name));

  if (inGroup) {
    const g = await groups();
    if (!g.some((x) => x.chat_id === chat.id)) {
      if (cmd === 'enable' || (raw.includes(`@${bot.username}`))) await enableGroup(chat, person);
      else return;
    }
  }

  if (cmd === 'help') return send(chat.id, help(bot.username, inGroup));
  if (cmd === 'reset') { await resetChat(chat.id); return send(chat.id, caller ? `Done, ${person.name}. Starting fresh.` : 'Done, Boss. Starting fresh in this chat. I still remember the pinned facts, and older messages stay searchable if you need them.'); }

  // Remember every file sent here (even without a mention), so it can be read later on request.
  const ownFile = attachmentOf(msg);
  const ownRef = ownFile ? await rememberFile(chat.id, ownFile, person.name).catch((e) => { console.error('file remember failed', e.message); return null; }) : null;

  const mentioned = raw.toLowerCase().includes(`@${bot.username.toLowerCase()}`);
  const repliedToMe = msg.reply_to_message?.from?.id === bot.id;
  const replyTo = inGroup ? msg.message_id : null;

  // Voice notes: Claude cannot hear audio, so turn them into text first (Whisper on Cloudflare).
  // Either this message is a voice note, or it is a text reply to a voice note ("listen to this").
  const ownVoice = cmd ? null : voiceOf(msg);
  const quoted = msg.reply_to_message;
  const quotedVoice = !ownVoice && quoted && !quoted.from?.is_bot ? voiceOf(quoted) : null;
  const voice = ownVoice || quotedVoice;
  // In a group a voice note can't @mention me: answer it if it replies to me or says my name.
  // A text reply to a voice note is answered on the usual rules (mention or reply to me).
  const mayAnswer = !inGroup || repliedToMe || mentioned;
  let heard = null;
  if (voice && (ownVoice || mayAnswer)) {
    if (!voiceEnabled()) return mayAnswer ? send(chat.id, "Sorry Sir, I can't listen to voice notes yet. Please type it for now.", replyTo) : null;
    if (voice.seconds > MAX_VOICE_SECONDS) return mayAnswer ? send(chat.id, 'That voice note is too long for me, Sir. Please keep it under 10 minutes.', replyTo) : null;
    const stopRec = mayAnswer ? typingLoop(chat.id) : () => {};
    try {
      heard = await transcribe(voice);
    } catch (e) {
      stopRec();
      console.error('voice failed', e.message);
      return mayAnswer ? send(chat.id, "Sorry Sir, I couldn't process that voice note. Please try again or type it.", replyTo) : null;
    }
    stopRec();
    if (!heard) return mayAnswer ? send(chat.id, "Sorry Sir, I couldn't make out anything in that voice note.", replyTo) : null;
    if (!mayAnswer && !/\b(jas|jaz|jazz|jass|bot)\b/i.test(heard)) return;
  }

  // In a group, only answer when spoken to: a mention, a reply to me, a command, or a voice note for me.
  if (inGroup && !mentioned && !repliedToMe && !heard && cmd !== 'report' && cmd !== 'ask') return;

  const typed = deepLead
    ? `I opened this lead from the CRM (lead id ${deepLead}). In short: what has happened, and what should I do or say next?`
    : (cmd === 'ask' ? arg : raw).replace(new RegExp(`@${bot.username}`, 'ig'), '').trim();
  let text = typed;
  if (heard && quotedVoice) {
    const from = (await personFor(quoted.from?.id))?.name || quoted.from?.first_name || 'someone';
    text = `${typed || 'Listen to this voice note and act on it.'}\n[Voice note from ${from}, transcribed]: ${heard}`;
  } else if (heard) {
    text = typed ? `${typed}\n[Voice note, transcribed]: ${heard}` : heard;
  }
  // Files sent in chat (or the one being replied to): tell the agent what it is and how to open it.
  const quotedFile = !ownFile && quoted && !quoted.from?.is_bot ? attachmentOf(quoted) : null;
  if (ownFile && ownRef) {
    const isSheet = /\.(xlsx|xls|csv)$/i.test(ownFile.name);
    if (!text) {
      // A bare file: a sheet means "import it" (as before); anything else is just acknowledged.
      if (!isSheet) return inGroup ? null : send(chat.id, `Got it, Sir: ${ownFile.name}. I'll keep it for reference. What should I do with it?`);
      text = 'Import this sheet into the CRM.';
    }
    text = `${text}\n${fileNote(ownRef, ownFile)}`;
  } else if (quotedFile) {
    const ref = await rememberFile(chat.id, quotedFile, (await personFor(quoted.from?.id))?.name || quoted.from?.first_name || 'someone').catch(() => null);
    if (ref) text = `${text || 'Read this file.'}\n[The message being replied to has a file] ${fileNote(ref, quotedFile)}`;
  }
  if (cmd !== 'report' && !text) return send(chat.id, 'Yes Sir? Ask me anything about the CRM.', replyTo);

  if (busy.get(chat.id)) return send(chat.id, 'Still working on the last question, one moment.', inGroup ? msg.message_id : null);
  busy.set(chat.id, true);
  const stop = typingLoop(chat.id);
  try {
    const isReport = cmd === 'report';
    if (!isReport) await saveMessage(chat.id, 'user', `[${person.name}]${heard ? ' (voice note)' : ''} ${text}`);
    const everyone = (await founders()).map((p) => p.name);
    const out = await runAgent(isReport
      ? { task: DIGEST_TASK, speaker: person.name, inGroup, everyone }
      : { task: `Answer ${person.name}'s latest message. Use the CRM tools; your final text is sent to the chat on Telegram.${heard ? ' It includes a voice note that was transcribed automatically for you (you do get voice notes as text now): company names may be misspelt or split (e.g. "story biz" for StoryBizz), so match leads loosely, and if you are unsure what was said or which lead is meant, ask before changing anything.' : ''}`, chatId: chat.id, speaker: person.name, inGroup, everyone, role: caller ? 'caller' : 'founder' });
    stop();
    const reply = heard ? `Heard: "${heard.length > 300 ? `${heard.slice(0, 300)}...` : heard}"\n\n${out.text}` : out.text;
    await send(chat.id, reply, replyTo);
    for (const f of out.files || []) {
      await tg('sendChatAction', { chat_id: chat.id, action: f.photo ? 'upload_photo' : 'upload_document' }).catch(() => {});
      await sendDocument(chat.id, f, '', replyTo).catch(async (e) => {
        console.error('file send failed', e.message);
        await send(chat.id, `Sorry Sir, I made ${f.name} but couldn't send it. Please ask again.`, replyTo);
      });
    }
    await saveMessage(chat.id, 'assistant', `${out.text}${out.files?.length ? `\n[Sent files: ${out.files.map((f) => f.name).join(', ')}]` : ''}`);
    console.log(`answered ${person.name} in ${inGroup ? 'group' : 'private'} in ${out.ms} ms`);
  } catch (e) {
    stop();
    console.error('agent error', e);
    const authFail = /authenticate|oauth|token revoked|401/i.test(String(e?.message || ''));
    await send(chat.id, authFail
      ? 'Sorry Sir, my Claude login has expired, so I cannot think right now. The CRM is fine. A founder needs to give me a new Claude token.'
      : 'Sorry Sir, something went wrong while I was answering. Please ask again in a moment.', inGroup ? msg.message_id : null);
  } finally {
    busy.set(chat.id, false);
  }
}

/** Long polling, for an always-on process. */
export async function startPolling() {
  await tg('deleteWebhook').catch(() => {});
  const bot = await whoAmI();
  console.log(`Telegram polling as @${bot.username}; founders configured: ${FOUNDERS.map((f) => f.name).join(', ') || 'none'}`);
  let offset = Number(await getState('tg_offset', 0)) || 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, { retries: 0, timeoutMs: 40000 });
      for (const u of updates) {
        offset = u.update_id + 1;
        await setState('tg_offset', offset);
        handleUpdate(u).catch((e) => console.error('update failed', e));
      }
    } catch (e) {
      console.error('polling error', e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
