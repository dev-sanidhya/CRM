// The agent: one Claude Agent SDK run per question (or per daily update).
// System prompt (stable, so the prompt cache reuses it): AGENT.md + people / lists + pinned facts.
// Prompt (changes every run): live clock + chat summary + the last few messages + the task.
// Older history, research and files are fetched by tools only when needed (see memory.js).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { crmTools } from './tools.js';
import { writeTools } from './writeTools.js';
import { calendarTools, calendarEnabled } from './calendarTools.js';
import { docTools } from './docTools.js';
import { fileTools } from './files.js';
import { researchTools } from './research.js';
import { clockBlock } from './time.js';
import { sql } from './db.js';
import { memoryTools, factsBlock, chatContext, logRun, updateSummary } from './memory.js';
import { chartTools } from './charts.js';
import { leadReadTools, leadWriteTools } from './leadOps.js';

const MODEL = process.env.BOT_MODEL || 'claude-sonnet-5-5';
const EFFORT = process.env.BOT_EFFORT || 'high'; // a thinker: reason before answering
const TIMEOUT_MS = Number(process.env.BOT_AGENT_TIMEOUT_MS || 600000); // research runs can take a few minutes
const WEB = ['WebSearch', 'WebFetch'];
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGENT_MD = fs.readFileSync(path.join(ROOT, 'agent', 'AGENT.md'), 'utf8');

async function peopleBlock() {
  const [people, lists] = await Promise.all([
    sql`select id, name, role from profiles order by role, name`,
    sql`select key, label from lead_categories order by sort`,
  ]);
  return `# People (profiles)\n${people.map((p) => `- ${p.name} (${p.role}) id=${p.id}`).join('\n')}\n\n# Lists\n${lists.map((l) => `- ${l.key} = ${l.label}`).join('\n')}`;
}

function conversationBlock({ speaker, inGroup, everyone }) {
  const where = inGroup
    ? `a Telegram group with the founders (${everyone.join(' and ') || 'the founders'}). Several people talk here; each founder line in the history is tagged with who said it.`
    : 'a private Telegram chat.';
  return `\n\n# This conversation\nYou are in ${where}${speaker ? `\nThe message you are answering is from ${speaker}.` : ''}\nHow to address the founders: they are your bosses. Address them only as "Boss" or "Sir" (e.g. "Sure Boss", "Sir, here's ..."). Never address or greet them by their names. Vary it naturally; do not use it in every line. In the group your reply is attached to the message you are answering, so there is no need to say whom you are answering. For the daily update to the group, greet them together without names (e.g. "Good evening, Sir" or "Good evening, Bosses").`;
}

function callerBlock(name) {
  return `\n\n# This conversation: ${name}, the caller (not a founder)
You are in a private Telegram chat with ${name}, Aperture's outbound caller. Everything above about the founders ("Boss", "Sir", founders-only rules, daily updates, memory, cleaning up, booking calls) does not apply in this chat. Here:
- Address her as ${name}, friendly and quick, like a helpful teammate. She is mid-call or between calls: answer in at most 5 short lines (what happened in one line, the one next step, one line she can say). More only if she asks.
- Help her with leads: what happened with a lead (lead_journey, find_lead, chart_lead_timeline), what to say on the next call and how to open, how to handle an objection, who to call first (lead_health for her leads), quick research on a company (scan_website, web search) before a call. Give her the one next step from lead_journey and a line she can actually say.
- You cannot change anything in the CRM in this chat. If she asks you to log a call, set a follow-up, close a lead or change anything, tell her to do it in the CRM (it takes a few seconds there).
- Never share: the founders' private discussions or memory, pricing beyond the Rs 30K she already quotes, partner deals or revenue splits, other people's performance, or what the founders said about her. If asked, say that is for the founders.
- Don't make reports, decks or exports for her; point her to the CRM.`;
}

/** Plain text for Telegram: drop markdown the model may slip in. */
export const plain = (t) => String(t || '')
  .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2')
  .replace(/\*\*(.+?)\*\*/gs, '$1').replace(/__(.+?)__/gs, '$1').replace(/`+/g, '')
  .replace(/^#{1,6}\s+/gm, '').replace(/^\s*[*•]\s+/gm, '- ').replace(/—/g, ' - ').replace(/–/g, '-').trim();

export async function runAgent({ task, chatId = null, speaker = null, inGroup = false, everyone = [], kind = 'chat', role = 'founder' }) {
  // Write tools only when a founder is speaking (never for the automatic updates). The caller
  // (Diksha) gets read-only help on leads: no changes, no founders' memory, no archive search.
  const caller = role === 'caller';
  const outbox = []; // files and pictures made during this run, sent after the reply
  const read = [...crmTools({ caller }), ...leadReadTools(), ...chartTools(outbox)];
  const tools = caller
    ? [...read, ...(chatId ? fileTools(chatId) : []), ...researchTools(speaker).filter((t) => ['scan_website', 'crm_check_leads'].includes(t.name))]
    : speaker
      ? [...read, ...writeTools(speaker), ...leadWriteTools(speaker), ...memoryTools(speaker),
        ...(calendarEnabled() ? calendarTools() : []), ...docTools(outbox), ...(chatId ? fileTools(chatId) : []), ...researchTools(speaker)]
      : read;
  const server = createSdkMcpServer({ name: 'crm', version: '1.0.0', tools });
  const [people, facts] = await Promise.all([peopleBlock(), caller ? '' : factsBlock()]);
  const system = caller
    ? [AGENT_MD, '\n\n', people, callerBlock(speaker)].join('')
    : [AGENT_MD, '\n\n', people, '\n\n', facts, conversationBlock({ speaker, inGroup, everyone })].join('');

  const parts = [clockBlock()];
  if (chatId) {
    const ctx = await chatContext(chatId);
    if (ctx.summary) parts.push(`Earlier in this chat (summary):\n${ctx.summary}`);
    // Founder messages are stored as "[Name] text", so the speaker of each line is known.
    if (ctx.recent) parts.push(`Recent messages (oldest first):\n${ctx.recent}`);
  }
  parts.push(task);
  const prompt = parts.join('\n\n');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let final = '';
  let result = null;
  const used = {};
  const t0 = Date.now();
  try {
    for await (const m of query({
      prompt,
      options: {
        systemPrompt: system,
        model: MODEL,
        effort: EFFORT,
        mcpServers: { crm: server },
        // No built-in file or shell tools. Founders also get Claude's web search and page reader
        // (free with the Claude subscription) for lead research.
        tools: speaker ? WEB : [],
        allowedTools: [...tools.map((t) => `mcp__crm__${t.name}`), ...(speaker ? WEB : [])],
        maxTurns: 80,
        persistSession: false,
        settingSources: [],
        abortController: ctrl,
      },
    })) {
      if (m.type === 'assistant') {
        for (const b of m.message?.content || []) if (b.type === 'tool_use') { const n = b.name.replace('mcp__crm__', ''); used[n] = (used[n] || 0) + 1; }
      }
      if (m.type === 'result') {
        result = m;
        if (m.subtype === 'success') final = m.result || '';
        else throw new Error(`agent run ended: ${m.subtype}`);
      }
    }
  } finally {
    clearTimeout(timer);
    const ms = Date.now() - t0;
    logRun({ chatId, speaker, kind, model: MODEL, ms, turns: result?.num_turns, usage: result?.usage, cost: result?.total_cost_usd, tools: used });
  }
  if (chatId) setTimeout(() => updateSummary(chatId), 2000); // fold old messages into the summary, off the reply path
  return { text: plain(final), ms: Date.now() - t0, cost: result?.total_cost_usd ?? null, usage: result?.usage, files: outbox };
}

export const SUNDAY_TASK = 'Write this Sunday\'s update for the founders now, following the "Sunday update" section: only upcoming follow-ups, demos and important items for the coming days. Use the CRM tools (run_sql for the next days, lead_signals, day_overview for context; lead_health for anything slipping). Text only, no pictures. Reply with only the update text.';

export const DIGEST_TASK = 'Write today\'s daily update for the founders now, following the "Daily update" section. Use day_overview for today first, then lead_signals and day_activity as needed (lead_health for anything slipping). Text only, no pictures. Reply with only the update text.';
