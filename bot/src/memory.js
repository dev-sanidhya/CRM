// Jas's memory, in four layers, built so the tokens per run stay small and flat:
//   1. Pinned facts (botw.memory_facts): lasting facts the founders told Jas. Always loaded,
//      capped at MAX_FACT_CHARS so the block never grows without limit.
//   2. Chat summary (botw.chat_summaries): the last RECENT messages word for word, everything
//      older in the chat folded into a short rolling summary (updated after replies by Haiku).
//   3. Archive: every message ever (bot_messages, never deleted) + research, searched with
//      Postgres full-text search through the recall tool, only when needed.
//   4. Research (botw.lead_research): saved web research per company, reused for 30 days.
// Plus botw.agent_runs: tokens and cost of every run.
import { z } from 'zod';
import { tool, query } from '@anthropic-ai/claude-agent-sdk';
import { sql } from './db.js';

export const RECENT = 6;
const MAX_FACT_CHARS = 6000;
const SUMMARY_MODEL = process.env.BOT_SUMMARY_MODEL || 'claude-haiku-5-5';
const RESEARCH_FRESH_DAYS = 30;
const TOPICS = ['preference', 'pricing', 'decision', 'process', 'people', 'lead', 'market', 'general'];

const ok = (o) => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) }] });
const err = (m) => ({ content: [{ type: 'text', text: `ERROR: ${m}` }], isError: true });
const write = (fn) => sql.begin('read write', fn);

// Layer 1 ----------------------------------------------------------------------

export async function pinnedFacts() {
  return sql`select f.id, f.topic, f.fact, f.updated_at, l.business_name as lead
             from botw.memory_facts f left join public.leads l on l.id = f.lead_id
             where f.archived_at is null order by f.topic, f.id`;
}

/** The pinned facts as a prompt block. Stable between runs (good for the prompt cache). */
export async function factsBlock() {
  const rows = await pinnedFacts();
  if (!rows.length) return '# What you remember (pinned facts)\nNothing yet. Save lasting facts with remember.';
  const by = new Map();
  for (const r of rows) by.set(r.topic, [...(by.get(r.topic) || []), r]);
  const lines = [...by].map(([t, rs]) => `${t}:\n${rs.map((r) => `- [m${r.id}] ${r.fact}${r.lead ? ` (lead: ${r.lead})` : ''}`).join('\n')}`);
  return `# What you remember (pinned facts, told to you by the founders; ids in brackets)\n${lines.join('\n')}`;
}

// Layer 2 ----------------------------------------------------------------------

async function summaryRow(chatId) {
  const [r] = await sql`select summary, summarized_until, reset_after from botw.chat_summaries where chat_id = ${chatId}`;
  return r || { summary: '', summarized_until: 0, reset_after: 0 };
}

/** Summary + the last RECENT messages of this chat (after the last /reset). */
export async function chatContext(chatId) {
  const s = await summaryRow(chatId);
  const rows = await sql`select id, role, text, at from bot_messages
                         where chat_id = ${chatId} and id > ${s.reset_after} order by id desc limit ${RECENT}`;
  const recent = rows.reverse().map((r) => (r.role === 'user' ? r.text : `[You] ${r.text}`)).join('\n');
  return { summary: s.summary, recent };
}

/** /reset: start this chat fresh. Messages stay in the archive (recall can still find them). */
export async function resetChat(chatId) {
  await write((tx) => tx`
    insert into botw.chat_summaries (chat_id, summary, summarized_until, reset_after, updated_at)
    values (${chatId}, '', coalesce((select max(id) from bot_messages where chat_id = ${chatId}), 0),
            coalesce((select max(id) from bot_messages where chat_id = ${chatId}), 0), now())
    on conflict (chat_id) do update set summary = '', summarized_until = excluded.summarized_until,
      reset_after = excluded.reset_after, updated_at = now()`);
}

async function haiku(prompt) {
  let out = '';
  for await (const m of query({
    prompt,
    options: { model: SUMMARY_MODEL, tools: [], allowedTools: [], maxTurns: 1, persistSession: false, settingSources: [],
      systemPrompt: 'You compress chat history for an assistant called Jas (a CRM analyst for the Aperture founders). Reply with only the new summary text.' },
  })) {
    if (m.type === 'result' && m.subtype === 'success') out = m.result || '';
  }
  return out.trim();
}

const summarizing = new Set();
/** Fold messages that have left the recent window into the summary. Runs after a reply, in the background. */
export async function updateSummary(chatId) {
  if (summarizing.has(chatId)) return;
  summarizing.add(chatId);
  try {
    const s = await summaryRow(chatId);
    const from = Math.max(s.summarized_until, s.reset_after);
    // Everything older than the last RECENT messages and not yet summarised.
    const rows = await sql`
      select id, role, text from bot_messages where chat_id = ${chatId} and id > ${from}
        and id < coalesce((select min(id) from (select id from bot_messages where chat_id = ${chatId} order by id desc limit ${RECENT}) x), 0)
      order by id limit 60`;
    if (rows.length < 4) return; // wait until a few have piled up: fewer, cheaper summary calls
    const text = rows.map((r) => `${r.role === 'user' ? '' : '[Jas] '}${r.text.slice(0, 1500)}`).join('\n');
    const next = await haiku(`Current summary of this chat (may be empty):\n${s.summary || '(empty)'}\n\nNew messages to fold in (oldest first):\n${text}\n\nWrite the updated summary in at most 180 words: what was asked, what Jas did or found (lead names, numbers, decisions, promises, open questions, anything pending). Drop small talk and anything already done and no longer relevant. Plain sentences, no headings.`);
    if (!next) return;
    await write((tx) => tx`
      insert into botw.chat_summaries (chat_id, summary, summarized_until, updated_at)
      values (${chatId}, ${next.slice(0, 2500)}, ${rows[rows.length - 1].id}, now())
      on conflict (chat_id) do update set summary = excluded.summary, summarized_until = excluded.summarized_until, updated_at = now()`);
  } catch (e) {
    console.error('summary failed', e.message);
  } finally {
    summarizing.delete(chatId);
  }
}

// Run log ------------------------------------------------------------------------

export async function logRun(r) {
  try {
    await write((tx) => tx`
      insert into botw.agent_runs (chat_id, speaker, kind, model, ms, turns, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, tools)
      values (${r.chatId ?? null}, ${r.speaker ?? null}, ${r.kind}, ${r.model}, ${r.ms}, ${r.turns ?? null},
              ${r.usage?.input_tokens ?? null}, ${r.usage?.output_tokens ?? null},
              ${r.usage?.cache_read_input_tokens ?? null}, ${r.usage?.cache_creation_input_tokens ?? null},
              ${r.cost ?? null}, ${sql.json(r.tools || {})})`);
  } catch (e) {
    console.error('run log failed', e.message);
  }
}

// Layer 4 helpers --------------------------------------------------------------

const domainOf = (w) => {
  if (!w) return null;
  try { return new URL(/^https?:/i.test(w) ? w : `https://${w}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
};

// Tools --------------------------------------------------------------------------

export function memoryTools(speaker) {
  return [
    tool('remember',
      `Save a lasting fact to your pinned memory (loaded into every future conversation). Use it when a founder tells you something that should still matter next week: a preference, a pricing rule, a decision, a process, a fact about a person, a lead or the market. Not for one-off requests or things already stored in the CRM (notes, stages, follow-ups). One short sentence per fact, in plain words. If it replaces or contradicts a fact you already have, update that one with edit_memory instead. Memory is capped at about ${MAX_FACT_CHARS} characters, so merge related facts.`,
      {
        fact: z.string().min(3).max(500),
        topic: z.enum(TOPICS),
        lead_id: z.string().uuid().optional().describe('If the fact is about one lead'),
      },
      async (a) => {
        try {
          const live = await pinnedFacts();
          const f = a.fact.trim();
          const dup = live.find((r) => r.fact.toLowerCase() === f.toLowerCase());
          if (dup) return ok({ already_remembered: `m${dup.id}` });
          const used = live.reduce((n, r) => n + r.fact.length, 0);
          if (used + f.length > MAX_FACT_CHARS) {
            return err(`Memory is full (${used} of ${MAX_FACT_CHARS} characters). Merge or forget older facts with edit_memory first, then save this.`);
          }
          const [r] = await write((tx) => tx`insert into botw.memory_facts (topic, fact, lead_id, created_by)
            values (${a.topic}, ${f}, ${a.lead_id ?? null}, ${speaker}) returning id`);
          return ok({ remembered: `m${r.id}`, memory_used_chars: used + f.length, memory_cap_chars: MAX_FACT_CHARS });
        } catch (e) { return err(e.message); }
      }),

    tool('edit_memory',
      'Change or forget a pinned fact by its id (e.g. "m12"): pass a new fact to rewrite it (also to merge two facts: rewrite one, forget the other), or forget true to drop it. Use it when a founder corrects something you remember or says to forget it.',
      { id: z.string().regex(/^m?\d+$/), fact: z.string().min(3).max(500).optional(), forget: z.boolean().optional() },
      async (a) => {
        try {
          const id = Number(a.id.replace(/^m/, ''));
          const [r] = a.forget
            ? await write((tx) => tx`update botw.memory_facts set archived_at = now(), updated_at = now() where id = ${id} and archived_at is null returning id`)
            : a.fact
              ? await write((tx) => tx`update botw.memory_facts set fact = ${a.fact.trim()}, updated_at = now() where id = ${id} and archived_at is null returning id`)
              : [];
          if (!r) return err(a.forget || a.fact ? `No pinned fact m${id}` : 'Pass a new fact or forget true');
          return ok({ done: true, id: `m${id}`, forgotten: Boolean(a.forget) });
        } catch (e) { return err(e.message); }
      }),

    tool('recall',
      'Search your long-term memory: every past Telegram message (yours and the founders\', in all chats, beyond the recent window and the chat summary), saved web research and forgotten facts. Use it when someone refers to something from earlier ("what did we decide about X", "the studio you found last week", "what did Atharva say about pricing") and it is not in the recent messages or summary. Write a few key words, not a sentence.',
      {
        query: z.string().min(2).max(200),
        days: z.number().int().min(1).max(3650).optional().describe('Only look back this many days'),
        limit: z.number().int().min(1).max(30).optional(),
      },
      async ({ query: q, days = 3650, limit = 12 }) => {
        try {
          const since = new Date(Date.now() - days * 86400000);
          const [msgs, research, old] = await Promise.all([
            sql`select m.id, m.chat_id, m.role, m.at,
                       ts_headline('english', m.text, websearch_to_tsquery('english', ${q}), 'MaxWords=45, MinWords=15, MaxFragments=2') as snippet,
                       ts_rank(m.tsv, websearch_to_tsquery('english', ${q})) as rank
                from bot_messages m
                where m.tsv @@ websearch_to_tsquery('english', ${q}) and m.at >= ${since}
                order by rank desc, m.id desc limit ${limit}`,
            sql`select id, company, domain, researched_at, left(summary, 400) as summary from botw.lead_research
                where tsv @@ websearch_to_tsquery('english', ${q}) and researched_at >= ${since}
                order by ts_rank(tsv, websearch_to_tsquery('english', ${q})) desc limit 5`,
            sql`select id, fact, archived_at from botw.memory_facts
                where archived_at is not null and to_tsvector('english', fact) @@ websearch_to_tsquery('english', ${q}) limit 5`,
          ]);
          if (!msgs.length && !research.length && !old.length) return ok(`Nothing found for "${q}". Try other key words (a company name, a person, a topic).`);
          return ok({
            messages: msgs.map((m) => ({ when: m.at, chat: m.chat_id < 0 ? 'group' : 'private', from: m.role === 'user' ? 'founder' : 'you', snippet: m.snippet.replace(/<\/?b>/g, '') })),
            research: research.map((r) => ({ id: r.id, company: r.company, domain: r.domain, when: r.researched_at, summary: r.summary })),
            forgotten_facts: old.map((f) => ({ fact: f.fact, forgotten_at: f.archived_at })),
          });
        } catch (e) { return err(e.message); }
      }),

    tool('find_research',
      `Look up saved web research on a company before researching it again (by lead, website or name). Research less than ${RESEARCH_FRESH_DAYS} days old is reused: answer from it and only search the web for what is missing or when asked to refresh.`,
      { lead_id: z.string().uuid().optional(), website: z.string().optional(), company: z.string().optional() },
      async (a) => {
        try {
          const d = domainOf(a.website);
          const rows = await sql`
            select id, lead_id, company, domain, summary, facts, sources, researched_by, researched_at,
                   floor(extract(epoch from now() - researched_at) / 86400)::int as age_days
            from botw.lead_research
            where (${a.lead_id ?? null}::uuid is not null and lead_id = ${a.lead_id ?? null}::uuid)
               or (${d}::text is not null and lower(domain) = ${d}::text)
               or (${a.company ?? null}::text is not null and lower(company) = lower(${a.company ?? null}::text))
            order by researched_at desc limit 3`;
          if (!rows.length) return ok('No saved research. Research it on the web, then save it with save_research.');
          return ok(rows.map((r) => ({ ...r, fresh: r.age_days <= RESEARCH_FRESH_DAYS })));
        } catch (e) { return err(e.message); }
      }),

    tool('save_research',
      'Save what you found about a company on the web, so it is reused instead of researched again, and shows up in recall. Call it after researching any company (a lead before a call, or a new prospect). Keep the summary tight: what they do, size, who decides, signs they need us, talking points.',
      {
        company: z.string().min(1),
        lead_id: z.string().uuid().optional(),
        website: z.string().optional(),
        summary: z.string().min(20).max(4000),
        facts: z.record(z.string(), z.any()).optional().describe('Structured bits: phones, emails, founders, team_size_estimate, socials, tools_on_site, fit_score...'),
        sources: z.array(z.string()).max(20).optional(),
      },
      async (a) => {
        try {
          const [r] = await write((tx) => tx`
            insert into botw.lead_research (lead_id, company, domain, summary, facts, sources, researched_by)
            values (${a.lead_id ?? null}, ${a.company.trim()}, ${domainOf(a.website)}, ${a.summary.trim()},
                    ${sql.json(a.facts || {})}, ${sql.json(a.sources || [])}, ${speaker}) returning id`);
          return ok({ saved: r.id });
        } catch (e) { return err(e.message); }
      }),
  ];
}
