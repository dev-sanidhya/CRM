// Keeping leads from slipping, and the CRM clean:
// - lead_health: every open lead classified (overdue, spoke but no next step, review without
//   outcome, deck / warm going cold, on track), from the botw.lead_health view.
// - crm_clean_up / crm_junk: move junk (wrong numbers, do-not-call, old hopeless losses, never
//   reachable, bad phones) out of the normal CRM pages. Junk still counts in KPIs and can be restored.
// - crm_set_revisit / future_pitch: leads to pitch again later, and when.
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { sql } from './db.js';
import { founderProfile } from './writeTools.js';

const ok = (o) => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) }] });
const err = (m) => ({ content: [{ type: 'text', text: `ERROR: ${m}` }], isError: true });
const JUNK = ['wrong_number', 'do_not_call', 'lost', 'unreachable', 'bad_phone', 'duplicate', 'not_a_fit', 'other'];
const JUNK_LABEL = { wrong_number: 'Wrong number', do_not_call: 'Do not call', lost: 'Lost, no reason to return', unreachable: 'Never reachable (6+ dials, never answered, quiet 10+ days)', bad_phone: 'Invalid phone', duplicate: 'Duplicate', not_a_fit: 'Not a fit', other: 'Other' };

export async function healthSummary() {
  const rows = await sql`select health, count(*)::int as n from botw.lead_health group by 1`;
  return Object.fromEntries(rows.map((r) => [r.health, r.n]));
}

async function actor(speaker) {
  const p = await founderProfile(speaker);
  if (!p) throw new Error(`No founder profile found for ${speaker}.`);
  return p;
}

/** Read-only tools: available to every run, including the automatic updates. */
export function leadReadTools() {
  return [
    tool('lead_health',
      'Which open leads are slipping, and why. Each open lead (junk excluded) is classified: overdue (a follow-up passed 2+ hours ago), no_next_step (spoke to us, nothing scheduled: the biggest silent leak), review_no_outcome (review booked, its time passed, no fit / not fit / no-show logged), deck_going_cold (deck sent, no touch for 4+ days and nothing within 2 days), warm_going_cold (interested / callback, silent 7+ days), on_track. warmth: 4 review, 3 deck / interested, 2 spoke, 1 cold. Use it for follow-up questions, "what are we losing", and in every daily update.',
      {
        only: z.array(z.enum(['overdue', 'no_next_step', 'review_no_outcome', 'deck_going_cold', 'warm_going_cold', 'on_track'])).optional(),
        category: z.string().optional(),
        limit: z.number().int().min(1).max(300).optional(),
      },
      async ({ only, category, limit = 60 }) => {
        try {
          const want = only?.length ? only : ['overdue', 'no_next_step', 'review_no_outcome', 'deck_going_cold', 'warm_going_cold'];
          const rows = await sql`
            select h.lead_id, h.business_name, c.label as list, h.stage, h.health, h.warmth, h.days_since_touch,
                   h.last_outcome, left(h.last_note, 140) as last_note, h.next_follow_up, h.oldest_overdue, h.next_review,
                   h.team_size, h.price_heard, p.name as caller
            from botw.lead_health h left join lead_categories c on c.key = h.category left join profiles p on p.id = h.assigned_to
            where h.health = any(${want}) and (${category ?? null}::text is null or h.category = ${category ?? null}::text)
            order by array_position(array['overdue','no_next_step','review_no_outcome','deck_going_cold','warm_going_cold','on_track'], h.health),
                     h.warmth desc, h.days_since_touch desc
            limit ${limit}`;
          return ok({ summary: await healthSummary(), leads: rows });
        } catch (e) { return err(e.message); }
      }),

    tool('lead_journey',
      'Every lead\'s journey with a plain cause and the one next thing to do (the same lines the CRM shows on each lead and on the Pipeline page). step: 1 not called, 2 called no pickup, 3 spoke, 4 interested / deck, 5 review booked, 6 review held, 7 fit, 8 won. state: active, stuck (needs action), closed, later (revisit), won, junk. Filter by lead ids, state, step or list. Use it when asked about specific leads, "what should we do with X", or to group leads by where they stopped; quote the cause and hint, and add your own judgement on top.',
      {
        lead_ids: z.array(z.string().uuid()).max(200).optional(),
        state: z.enum(['active', 'stuck', 'closed', 'later', 'won', 'junk']).optional(),
        step: z.number().int().min(1).max(8).optional(),
        category: z.string().optional(),
        limit: z.number().int().min(1).max(400).optional(),
      },
      async ({ lead_ids, state, step, category, limit = 100 }) => {
        try {
          const rows = await sql`
            select i.id as lead_id, i.business_name, c.label as list, i.step, i.state, i.cause, i.hint, i.tip, i.days_silent
            from public.lead_insights i left join lead_categories c on c.key = i.category
            where (${lead_ids ?? null}::uuid[] is null or i.id = any(${lead_ids ?? null}::uuid[]))
              and (${state ?? null}::text is null or i.state = ${state ?? null}::text)
              and (${step ?? null}::int is null or i.step = ${step ?? null}::int)
              and (${category ?? null}::text is null or i.category = ${category ?? null}::text)
            order by i.state = 'stuck' desc, i.step desc, i.days_silent desc
            limit ${limit}`;
          const totals = await sql`select state, count(*)::int as n from public.lead_insights group by 1`;
          return ok({ totals: Object.fromEntries(totals.map((t) => [t.state, t.n])), leads: rows });
        } catch (e) { return err(e.message); }
      }),

    tool('future_pitch',
      'Leads worth pitching again later: revisits that are due (revisit_at set by a founder or by you), plus lost leads that said "not now" or "budget", no-shows, and interested leads that went silent, with how long ago. Use it when asked who to pitch again, in the Sunday update, and when advising on where future revenue can come from.',
      { due_within_days: z.number().int().min(0).max(365).optional() },
      async ({ due_within_days = 14 }) => {
        try {
          const [due, lostSoft, noShows, scheduled] = await Promise.all([
            sql`select id, business_name, revisit_at, revisit_note, stage, team_size from leads
                where revisit_at is not null and revisit_at <= now() + make_interval(days => ${due_within_days}) order by revisit_at`,
            sql`select id, business_name, loss_reason, closed_at, team_size, left(last_note, 140) as last_note,
                       floor(extract(epoch from now() - closed_at) / 86400)::int as days_ago
                from leads where closed_at is not null and junk_at is null and revisit_at is null
                  and loss_reason in ('not_now', 'budget') order by closed_at desc limit 40`,
            sql`select id, business_name, review_outcome_at, team_size from leads
                where review_outcome = 'no_show' and revisit_at is null and junk_at is null order by review_outcome_at desc limit 20`,
            sql`select count(*)::int as n from leads where revisit_at > now() + make_interval(days => ${due_within_days})`,
          ]);
          return ok({ revisits_due: due, lost_not_now_or_budget_without_revisit: lostSoft, no_shows_without_revisit: noShows, later_revisits_scheduled: scheduled[0].n });
        } catch (e) { return err(e.message); }
      }),
  ];
}

/** Founder-only write tools. */
export function leadWriteTools(speaker) {
  return [
    tool('crm_clean_up',
      'Clean the CRM: move junk leads out of the normal CRM pages into the Junk section (they still count in KPIs and funnels, and can be restored). With preview true it lists the candidates by reason: wrong_number, do_not_call, lost (said no for a reason that will not change, 14+ days ago), unreachable (6+ dials, never answered, quiet 10+ days), bad_phone. Leads with a revisit date or a "not now" / "budget" loss are never junk. Always preview first, report the counts per reason with a few names, ask "Shall I move them to junk?", then run with preview false (optionally only some reasons, or excluding lead ids a founder wants to keep).',
      {
        preview: z.boolean(),
        reasons: z.array(z.enum(['wrong_number', 'do_not_call', 'lost', 'unreachable', 'bad_phone'])).optional(),
        keep_lead_ids: z.array(z.string().uuid()).max(200).optional().describe('Candidates to leave alone'),
      },
      async (a) => {
        try {
          const reasons = a.reasons?.length ? a.reasons : ['wrong_number', 'do_not_call', 'lost', 'unreachable', 'bad_phone'];
          const keep = a.keep_lead_ids || [];
          const rows = await sql`select lead_id, business_name, reason, stage, last_outcome, loss_reason, attempt_count
                                 from botw.junk_candidates where reason = any(${reasons}) and not (lead_id = any(${keep}::uuid[]))
                                 order by reason, business_name`;
          if (a.preview) {
            const by = {};
            for (const r of rows) (by[r.reason] ||= []).push(r.business_name);
            return ok({
              preview: true, writes_nothing: true, total: rows.length,
              by_reason: Object.fromEntries(Object.entries(by).map(([k, v]) => [JUNK_LABEL[k], { count: v.length, examples: v.slice(0, 6) }])),
              lead_ids: rows.map((r) => r.lead_id),
            });
          }
          const p = await actor(speaker);
          let moved = 0;
          for (const reason of reasons) {
            const ids = rows.filter((r) => r.reason === reason).map((r) => r.lead_id);
            for (let i = 0; i < ids.length; i += 400) {
              const [{ r }] = await sql.begin('read write', (tx) => tx`select botw.set_junk(${ids.slice(i, i + 400)}::uuid[], true, ${reason}, ${p.id}, ${speaker}) as r`);
              moved += r.changed;
            }
          }
          return ok({ done: true, moved_to_junk: moved, crm_link: 'https://aperturecrm.vercel.app/leads?view=junk' });
        } catch (e) { return err(e.message); }
      }),

    tool('crm_junk',
      'Move specific leads to junk (with a reason) or restore them from junk (junk false). Use when a founder says a lead is junk / not a fit / a duplicate, or wants one back. Restoring reopens a lead only if it was open before it went to junk.',
      { lead_ids: z.array(z.string().uuid()).min(1).max(200), junk: z.boolean(), reason: z.enum(JUNK).optional() },
      async (a) => {
        try {
          const p = await actor(speaker);
          const [{ r }] = await sql.begin('read write', (tx) => tx`select botw.set_junk(${a.lead_ids}::uuid[], ${a.junk}, ${a.reason || 'other'}, ${p.id}, ${speaker}) as r`);
          return ok({ done: true, ...r });
        } catch (e) { return err(e.message); }
      }),

    tool('crm_set_revisit',
      'Mark a lead to pitch again later: a date (IST) and why. It appears in revisits when due, is never treated as junk, and is taken out of junk if it was there. Pass clear true to remove it. Suggest it whenever a lead says "not now", "next quarter", "after Diwali", "budget later", or a review was a no-show.',
      {
        lead_id: z.string().uuid(),
        date: z.string().optional().describe('YYYY-MM-DD (IST), e.g. 2027-01-15'),
        note: z.string().max(300).optional().describe('Why and what to pitch then'),
        clear: z.boolean().optional(),
      },
      async (a) => {
        try {
          const p = await actor(speaker);
          let at = null;
          if (!a.clear) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) return err('Give the date as YYYY-MM-DD');
            at = new Date(`${a.date}T11:00:00+05:30`);
            if (at < new Date()) return err('The revisit date must be in the future');
          }
          const [{ r }] = await sql.begin('read write', (tx) => tx`select botw.set_revisit(${a.lead_id}, ${at}, ${a.note || null}, ${p.id}, ${speaker}) as r`);
          return ok({ done: true, ...r });
        } catch (e) { return err(e.message); }
      }),
  ];
}
