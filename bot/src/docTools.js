// Tools that make files (Excel, PDF report, PDF deck). Each run gets its own outbox; the
// Telegram handler sends whatever lands in it after the agent's text reply.
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { makeExcel, makeReport, makeDeck } from './docs.js';

const ok = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
const err = (m) => ({ content: [{ type: 'text', text: `ERROR: ${m}` }], isError: true });

const stat = z.object({ label: z.string(), value: z.union([z.string(), z.number()]), note: z.string().optional(), highlight: z.boolean().optional() });
const table = z.object({ columns: z.array(z.string()).min(1).max(7), rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))) });

export function docTools(outbox) {
  const keep = (f) => { outbox.push(f); return f; };
  return [
    tool('make_excel',
      'Create an Excel file (.xlsx) from read-only SQL and send it in the chat after your reply. One sheet per query, up to 5000 rows each. Pick useful, readable columns with clear aliases (e.g. business_name as "Company"), IST times, and order sensibly. Never include internal ids unless asked.',
      {
        filename: z.string().describe('Short name, e.g. "Interested leads"'),
        sheets: z.array(z.object({ name: z.string().max(31), sql: z.string() })).min(1).max(6),
      },
      async (a) => {
        try {
          const f = keep(await makeExcel(a));
          return ok({ made: f.name, sheets: f.counts, sent_after_reply: true });
        } catch (e) { return err(e.message); }
      }),

    tool('make_report_pdf',
      'Create a PDF report (A4, Aperture house style) and send it after your reply. Query the data first, then pass the content. Keep it tight: a short text per section, stats as big numbers, bullets for insights, tables for lists (max 7 columns). Wrap 1 or 2 key words of each heading in *asterisks* to highlight them in orange.',
      {
        title: z.string().describe('e.g. "Weekly *calling* report"'),
        subtitle: z.string().optional().describe('e.g. "24 to 29 Nov 2026, Influencer management"'),
        sections: z.array(z.object({
          kicker: z.string().optional(), heading: z.string().optional(), text: z.string().optional(),
          stats: z.array(stat).max(8).optional(), bullets: z.array(z.string()).max(12).optional(), table: table.optional(),
        })).min(1).max(12),
      },
      async (a) => {
        try {
          const f = keep(await makeReport(a));
          return ok({ made: f.name, pages: f.pages, sent_after_reply: true });
        } catch (e) { return err(e.message); }
      }),

    tool('make_deck_pdf',
      'Create a PDF slide deck (16:9, Aperture deck theme: cream/black/orange, brutalist) and send it after your reply. Very light text: one short headline per slide plus at most 3 or 4 tiny lines. Slide types: cover (first), statement (dark, one big line), bullets (up to 4 boxed points with title + one line), stats (up to 4 big numbers), table (up to 8 rows), close (last, with contact). Wrap 1 or 2 key words of each headline in *asterisks* for the orange highlight. Only real CRM figures may be shown as real; label anything illustrative.',
      {
        title: z.string(),
        slides: z.array(z.object({
          type: z.enum(['cover', 'statement', 'bullets', 'stats', 'table', 'close']),
          kicker: z.string().optional().describe('Section name for the header strip'),
          eyebrow: z.string().optional(),
          heading: z.string(),
          body: z.string().optional(),
          points: z.array(z.object({ title: z.string(), text: z.string().optional(), highlight: z.boolean().optional() })).max(4).optional(),
          stats: z.array(stat).max(4).optional(),
          table: table.optional(),
          contact: z.string().optional(),
          dark: z.boolean().optional(),
        })).min(2).max(15),
      },
      async (a) => {
        try {
          const f = keep(await makeDeck(a));
          return ok({ made: f.name, slides: f.pages, sent_after_reply: true });
        } catch (e) { return err(e.message); }
      }),
  ];
}
