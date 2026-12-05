// Mirror every review (demo) in the CRM onto the Aperture Google Calendar, inviting only the
// founders. Called by the database the moment a review reminder changes (POST /hooks/reviews/<secret>),
// and every 10 minutes as a safety net. Idempotent: it compares what the CRM wants with what is on
// the calendar (botw.review_events) and only creates, moves or cancels the difference.
import { sql } from './db.js';
import { API, gcal, attendees, calendarEnabled } from './calendarTools.js';
import { broadcast } from './telegram.js';

const TZ = 'Asia/Kolkata';
const LENGTH_MIN = 30;
const LOSS = { has_system: 'Already has a system', too_small: 'Too small', budget: 'Budget', not_now: 'Not now', agency: 'Agency', wrong_person: 'Wrong person', other: 'Other' };

const ist = (d) => new Date(d).toLocaleString('en-IN', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

/** The review each open lead should have on the calendar: its latest pending demo reminder still ahead. */
async function wanted() {
  return sql`
    select distinct on (r.lead_id)
      r.lead_id, r.id as reminder_id, r.due_at, r.note,
      l.business_name, l.phone, l.city, l.website, l.team_size, l.price_heard, l.last_note, l.extra_fields,
      c.label as list, p.name as caller
    from reminders r
    join leads l on l.id = r.lead_id
    left join lead_categories c on c.key = l.category
    left join profiles p on p.id = l.assigned_to
    where r.kind = 'demo' and r.status <> 'done' and r.due_at > now() - interval '30 minutes'
      and l.closed_at is null and l.stage <> 'lost'
    order by r.lead_id, r.created_at desc`;
}

function eventBody(w) {
  const x = w.extra_fields || {};
  const contact = x['Ask for'] || x['Decision-maker'] || x['Contact'] || x['Name'] || '';
  const role = x['Role'] || '';
  const lines = [
    `Review with ${w.business_name}${w.city ? `, ${w.city}` : ''}`,
    contact ? `Contact: ${contact}${role ? ` (${role})` : ''}` : null,
    `Phone: ${w.phone}`,
    w.website ? `Website: ${w.website}` : null,
    `Team size: ${w.team_size ?? 'not asked yet'}`,
    `Heard the price: ${w.price_heard == null ? 'unknown' : w.price_heard ? 'yes, still booked' : 'no'}`,
    w.list ? `List: ${w.list}` : null,
    w.last_note ? `Last call note: ${w.last_note}` : null,
    w.note && w.note !== 'Demo booked' && w.note !== 'Review booked' && w.note !== w.last_note ? `Booking note: ${w.note}` : null,
    w.caller ? `Booked by: ${w.caller}` : null,
    `CRM: https://aperturecrm.vercel.app/leads/${w.lead_id}`,
    '',
    'Booked by Jas',
  ].filter((l) => l !== null);
  const start = new Date(w.due_at);
  return {
    summary: `Review: ${w.business_name} x Aperture`,
    description: lines.join('\n'),
    start: { dateTime: start.toISOString(), timeZone: TZ },
    end: { dateTime: new Date(start.getTime() + LENGTH_MIN * 60000).toISOString(), timeZone: TZ },
    attendees: attendees(), // founders only (CALENDAR_GUESTS)
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 }, { method: 'email', minutes: 60 }] },
  };
}

const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** An event already on the calendar for this review (booked by hand or by Jas earlier), so we adopt it instead of duplicating. */
async function existingEvent(w) {
  const start = new Date(w.due_at).getTime();
  const q = new URLSearchParams({ timeMin: new Date(start - 60000).toISOString(), timeMax: new Date(start + 60000).toISOString(), singleEvents: 'true', maxResults: '20' });
  const data = await gcal('GET', `${API}?${q}`);
  const name = norm(w.business_name).split(' ').filter((x) => x.length > 2);
  return (data.items || []).find((e) => {
    if (e.status === 'cancelled' || new Date(e.start?.dateTime || 0).getTime() !== start) return false;
    const t = norm(e.summary);
    return name.length ? name.some((x) => t.includes(x)) : false;
  }) || null;
}

let running = null;
let again = false;

/** Run one sync; calls arriving while one runs are folded into a single follow-up run. */
export function syncReviews(reason = 'manual') {
  if (!calendarEnabled()) return Promise.resolve({ skipped: 'calendar not connected' });
  if (running) { again = true; return running; }
  running = (async () => {
    const out = [];
    try {
      do {
        again = false;
        out.push(await syncOnce(reason));
      } while (again);
    } finally {
      running = null;
    }
    return out;
  })();
  return running;
}

async function syncOnce(reason) {
  const want = await wanted();
  const have = await sql`select lead_id, reminder_id, event_id, due_at from botw.review_events`;
  const haveBy = new Map(have.map((h) => [h.lead_id, h]));
  const wantBy = new Map(want.map((w) => [w.lead_id, w]));
  const news = [];
  const counts = { created: 0, moved: 0, cancelled: 0, finished: 0 };

  for (const w of want) {
    const h = haveBy.get(w.lead_id);
    try {
      if (!h) {
        const found = await existingEvent(w);
        const e = found
          ? await gcal('PATCH', `${API}/${encodeURIComponent(found.id)}?sendUpdates=none`, { summary: eventBody(w).summary, description: eventBody(w).description })
          : await gcal('POST', `${API}?sendUpdates=all&conferenceDataVersion=1`, {
            ...eventBody(w),
            conferenceData: { createRequest: { requestId: `review-${w.reminder_id}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
          });
        await sql.begin('read write', (tx) => tx`insert into botw.review_events (lead_id, reminder_id, event_id, due_at)
          values (${w.lead_id}, ${w.reminder_id}, ${e.id}, ${w.due_at})
          on conflict (lead_id) do update set reminder_id = excluded.reminder_id, event_id = excluded.event_id, due_at = excluded.due_at, synced_at = now()`);
        if (found) {
          counts.adopted = (counts.adopted || 0) + 1;
        } else {
          counts.created++;
          news.push(`- Booked: ${w.business_name}, ${ist(w.due_at)}${w.team_size ? `, team of ${w.team_size}` : ''}`);
        }
      } else if (new Date(h.due_at).getTime() !== new Date(w.due_at).getTime() || h.reminder_id !== w.reminder_id) {
        const b = eventBody(w);
        await gcal('PATCH', `${API}/${encodeURIComponent(h.event_id)}?sendUpdates=all`, { summary: b.summary, description: b.description, start: b.start, end: b.end });
        await sql.begin('read write', (tx) => tx`update botw.review_events set reminder_id = ${w.reminder_id}, due_at = ${w.due_at}, synced_at = now() where lead_id = ${w.lead_id}`);
        if (new Date(h.due_at).getTime() !== new Date(w.due_at).getTime()) {
          counts.moved++;
          news.push(`- Moved: ${w.business_name}, now ${ist(w.due_at)}`);
        }
      }
    } catch (e) {
      console.error('review sync failed for', w.business_name, e.message);
      if (/404|410|Not Found|deleted/i.test(e.message) && h) {
        // The event was deleted by hand: forget it, and the next run books a fresh one.
        await sql.begin('read write', (tx) => tx`delete from botw.review_events where lead_id = ${w.lead_id}`);
        again = true;
      }
    }
  }

  for (const h of have) {
    if (wantBy.has(h.lead_id)) continue;
    const ahead = new Date(h.due_at).getTime() > Date.now();
    try {
      if (ahead) {
        await gcal('DELETE', `${API}/${encodeURIComponent(h.event_id)}?sendUpdates=all`).catch((e) => {
          if (!/404|410|Not Found|deleted/i.test(e.message)) throw e;
        });
        const [l] = await sql`select business_name, loss_reason from leads where id = ${h.lead_id}`;
        counts.cancelled++;
        news.push(`- Cancelled: ${l?.business_name ?? 'a lead'}, was ${ist(h.due_at)}${l?.loss_reason ? ` (lost: ${LOSS[l.loss_reason] || l.loss_reason})` : ''}`);
      } else {
        counts.finished++; // the review time has passed: keep the event as the record
      }
      await sql.begin('read write', (tx) => tx`delete from botw.review_events where lead_id = ${h.lead_id}`);
    } catch (e) {
      console.error('review cancel failed', h.lead_id, e.message);
    }
  }

  if (news.length) {
    await broadcast(`Reviews put on the calendar (both founders invited):\n${news.join('\n')}`).catch((e) => console.error('review broadcast failed', e.message));
  }
  if (counts.created || counts.moved || counts.cancelled) console.log(`review sync (${reason})`, counts);
  return counts;
}
