// Tools that change the CRM. Only given to the agent when a founder is talking to it (never for the
// automatic daily update). They call the botw.* database functions, which tag every change as
// coming from Telegram with the founder who asked, so the CRM shows it in its own colour.
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { sql } from './db.js';
import { prepare, importSheet } from './sheetImport.js';

const ok = (o) => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) }] });
const err = (m) => ({ content: [{ type: 'text', text: `ERROR: ${m}` }], isError: true });

/** The founder's CRM profile: their own if it exists, else the shared founder account. */
export async function founderProfile(name) {
  const rows = await sql`select id, name from profiles where role = 'founder' order by name`;
  const n = String(name || '').toLowerCase();
  const exact = rows.find((r) => r.name.toLowerCase() === n);
  const shared = rows.find((r) => r.name.toLowerCase().includes(n));
  return exact || shared || null;
}

/** Run one botw.* function in a read-write transaction (the bot's default is read only). */
async function call(fn, args) {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(', ');
  const rows = await sql.begin('read write', (tx) => tx.unsafe(`select botw.${fn}(${placeholders}) as r`, args));
  return rows[0].r;
}

const LOSS = z.enum(['has_system', 'too_small', 'budget', 'not_now', 'agency', 'wrong_person', 'other']);
const leadId = z.string().uuid().describe('The lead id from find_lead (never guess it).');

export function writeTools(speaker) {
  const run = (fn, build) => async (a) => {
    try {
      const p = await founderProfile(speaker);
      if (!p) return err(`No founder profile found for ${speaker}.`);
      const result = await call(fn, build(a, p.id, speaker));
      return ok({ done: true, ...result, crm_link: a.lead_id ? `https://aperturecrm.vercel.app/leads/${a.lead_id}` : undefined });
    } catch (e) {
      return err(e.message);
    }
  };

  return [
    tool('crm_add_note', 'Add a note to a lead (shows in its history, tagged as from Telegram).',
      { lead_id: leadId, text: z.string().min(1) },
      run('add_note', (a, actor, by) => [a.lead_id, a.text, actor, by])),

    tool('crm_set_stage', 'Change a lead\'s stage. Stages: new, attempted, contacted, qualified, meeting_booked, proposal_sent, won, lost. won/lost close the lead; others reopen it.',
      { lead_id: leadId, stage: z.enum(['new', 'attempted', 'contacted', 'qualified', 'meeting_booked', 'proposal_sent', 'won', 'lost']), note: z.string().optional() },
      run('set_stage', (a, actor, by) => [a.lead_id, a.stage, a.note || null, actor, by])),

    tool('crm_schedule', 'Schedule a follow-up, callback or demo for a lead at a date and time. Give the time as ISO 8601 with the +05:30 offset (IST). A demo also sets the stage to Demo booked. Scheduling reopens a closed lead.',
      { lead_id: leadId, kind: z.enum(['follow_up', 'callback', 'demo']), at: z.string().describe('e.g. 2026-11-25T16:00:00+05:30'), note: z.string().optional() },
      run('schedule', (a, actor, by) => {
        const at = new Date(a.at);
        if (isNaN(at.getTime())) throw new Error('Could not read that date and time');
        if (at.getTime() < Date.now() - 5 * 60000) throw new Error('That time is in the past');
        return [a.lead_id, a.kind, at.toISOString(), a.note || null, actor, by];
      })),

    tool('crm_complete_follow_ups', 'Mark a lead\'s open follow-ups and callbacks as done (and demos too if include_demos).',
      { lead_id: leadId, include_demos: z.boolean().optional(), note: z.string().optional() },
      run('complete_follow_ups', (a, actor, by) => [a.lead_id, !!a.include_demos, a.note || null, actor, by])),

    tool('crm_set_deck_sent', 'Mark (or unmark) that the deck / details were sent to a lead.',
      { lead_id: leadId, sent: z.boolean() },
      run('set_deck_sent', (a, actor, by) => [a.lead_id, a.sent, actor, by])),

    tool('crm_move_list', 'Move one or more leads to another list. list is a list key from the Lists section (create the list first with crm_create_list if it does not exist). Up to 300 leads at once.',
      { lead_ids: z.array(z.string().uuid()).min(1).max(300).describe('Lead ids from find_lead or run_sql (never guess them).'), list: z.string().min(1) },
      async (a) => {
        try {
          const p = await founderProfile(speaker);
          if (!p) return err(`No founder profile found for ${speaker}.`);
          const moved = [];
          for (const id of a.lead_ids) moved.push((await call('set_list', [id, a.list, p.id, speaker])).lead);
          return ok({ done: true, list: a.list, moved: moved.length, leads: moved.slice(0, 20) });
        } catch (e) {
          return err(e.message);
        }
      }),

    tool('crm_create_list', 'Create a new lead list (like Influencer management or Partnership calls). Returns its key. Only when a founder asks for a new list.',
      { name: z.string().min(2).max(60).describe('The list name as the founder said it, e.g. "Meta Ads clinics"') },
      async (a) => {
        try {
          const p = await founderProfile(speaker);
          if (!p) return err(`No founder profile found for ${speaker}.`);
          return ok({ done: true, ...(await call('create_list', [a.name, p.id, speaker])) });
        } catch (e) {
          return err(e.message);
        }
      }),

    tool('crm_delete_list', 'Delete a lead list. Only after the founder confirmed. If the list still has leads, move_to is required: those leads (and its imports) move there first. Leads are never deleted.',
      { list: z.string().min(1).describe('Key of the list to delete'), move_to: z.string().optional().describe('Key of the list its leads move to') },
      async (a) => {
        try {
          const p = await founderProfile(speaker);
          if (!p) return err(`No founder profile found for ${speaker}.`);
          return ok({ done: true, ...(await call('delete_list', [a.list, a.move_to || null, p.id, speaker])) });
        } catch (e) {
          return err(e.message);
        }
      }),

    tool('crm_import_sheet', 'Import a lead sheet into the CRM: a Google Sheets link, or a file sent in Telegram (source "telegram:<file_id>|<name>" as given in the message). Always run with preview true first, report the summary, and ask "Shall I go ahead?"; only then run with preview false. New leads go to the caller unless assign_to names someone. Leads are matched by phone, so re-importing updates instead of duplicating. Existing leads never lose their stage, calls, notes, follow-ups or caller: only their details, extra columns and list are refreshed. The sheet\'s status column only sets the stage of NEW leads.',
      {
        source: z.string().min(5),
        list: z.string().min(1).describe('List key from the Lists section the leads belong to'),
        preview: z.boolean().describe('true = read and summarise only, writes nothing'),
        assign_to: z.string().optional().describe('Person to give the new leads to; default the caller'),
      },
      async (a) => {
        try {
          if (a.preview) {
            const prep = await prepare(a.source);
            return ok({ preview: true, writes_nothing: true, list: a.list, ...prep.summary });
          }
          const p = await founderProfile(speaker);
          if (!p) return err(`No founder profile found for ${speaker}.`);
          const r = await importSheet({ source: a.source, list: a.list, assignTo: a.assign_to, actor: p.id, by: speaker });
          return ok({ done: true, ...r, crm_link: 'https://aperturecrm.vercel.app/sheets' });
        } catch (e) {
          return err(e.message);
        }
      }),

    tool('crm_update_details', 'Correct a lead\'s business name, phone (E.164, e.g. +919876543210), city or website. Only pass the fields to change.',
      { lead_id: leadId, name: z.string().optional(), phone: z.string().optional(), city: z.string().optional(), website: z.string().optional() },
      run('update_details', (a, actor, by) => [a.lead_id, a.name || null, a.phone || null, a.city || null, a.website || null, actor, by])),

    tool('crm_close_lead', 'Close a lead as lost. loss_reason is required (ask the founder if not clear): has_system (already has a system, nothing manual), too_small, budget, not_now, agency, wrong_person, other. Also clears its open follow-ups.',
      { lead_id: leadId, loss_reason: LOSS, reason: z.string().optional().describe('Short note in the founder\'s words') },
      async (a) => {
        try {
          const p = await founderProfile(speaker);
          if (!p) return err(`No founder profile found for ${speaker}.`);
          const closed = await call('close_lead', [a.lead_id, a.reason || a.loss_reason.replace(/_/g, ' '), p.id, speaker]);
          await call('set_lead_info', [a.lead_id, null, null, null, a.loss_reason, p.id, speaker]);
          return ok({ done: true, ...closed, loss_reason: a.loss_reason, crm_link: `https://aperturecrm.vercel.app/leads/${a.lead_id}` });
        } catch (e) {
          return err(e.message);
        }
      }),

    tool('crm_set_lead_info', 'Set qualifying info on a lead, only what a founder asked: review_outcome after a review (fit, not_fit, no_show), price_heard (did they hear the Rs 30K price and still book), team_size (people on their team), loss_reason for a lost lead (has_system, too_small, budget, not_now, agency, wrong_person, other).',
      {
        lead_id: leadId,
        review_outcome: z.enum(['fit', 'not_fit', 'no_show']).optional(),
        price_heard: z.boolean().optional(),
        team_size: z.number().int().min(1).max(100000).optional(),
        loss_reason: LOSS.optional(),
      },
      run('set_lead_info', (a, actor, by) => [a.lead_id, a.review_outcome ?? null, a.price_heard ?? null, a.team_size ?? null, a.loss_reason ?? null, actor, by])),

    tool('crm_reopen_lead', 'Reopen a closed lead; it goes back into the caller\'s "Try again" list.',
      { lead_id: leadId, note: z.string().optional() },
      run('reopen_lead', (a, actor, by) => [a.lead_id, a.note || null, actor, by])),
  ];
}
