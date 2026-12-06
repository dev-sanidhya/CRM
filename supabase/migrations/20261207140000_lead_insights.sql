-- Per-lead journey, cause and hint (2026-12-07). Every lead, not just the slipping ones:
--   step   1 Added, 2 Called, 3 Spoke, 4 Interested / deck, 5 Review booked, 6 Review held, 7 Fit, 8 Won
--   state  active | stuck | closed | later | won | junk
--   cause  what is going on with this lead, in plain words
--   hint   the one next thing to do
--   tone   ok | warn | bad | muted (for colour)
-- security_invoker: callers see only what RLS lets them see. Used by the CRM and by Jas.

create or replace view public.lead_insights with (security_invoker = true) as
with pend as (
  select r.lead_id,
         min(r.due_at) filter (where r.kind <> 'demo' and r.due_at >= now() - interval '2 hours') as next_follow_up,
         (array_agg(r.kind order by r.due_at) filter (where r.kind <> 'demo' and r.due_at >= now() - interval '2 hours'))[1] as next_kind,
         min(r.due_at) filter (where r.kind <> 'demo' and r.due_at < now() - interval '2 hours') as missed,
         min(r.due_at) filter (where r.kind = 'demo' and r.due_at > now() - interval '2 hours') as next_review
  from public.reminders r
  where r.status <> 'done'
  group by r.lead_id
), talk as (
  select a.lead_id,
         count(*) filter (where a.answered) as conversations,
         bool_or(a.outcome = 'demo_booked') as booked
  from public.activities a
  where a.type = 'call'
  group by a.lead_id
), base as (
  select l.id, l.business_name, l.category, l.assigned_to, l.stage, l.attempt_count, l.last_outcome, l.loss_reason,
         l.details_sent_at, l.review_outcome, l.junk_at, l.junk_reason, l.revisit_at, l.revisit_note, l.closed_at,
         l.retry_at, l.team_size, l.price_heard, l.last_called_at,
         coalesce(t.conversations, 0) as conversations, coalesce(t.booked, false) as booked,
         p.next_follow_up, p.next_kind, p.missed, p.next_review,
         floor(extract(epoch from now() - coalesce(l.last_called_at, l.created_at)) / 86400)::int as days_silent
  from public.leads l
  left join pend p on p.lead_id = l.id
  left join talk t on t.lead_id = l.id
), s as (
  select b.*,
    case
      when b.stage = 'won' then 8
      when b.review_outcome = 'fit' then 7
      when b.review_outcome = 'not_fit' then 6
      when b.booked or b.stage in ('meeting_booked', 'proposal_sent') or b.review_outcome = 'no_show' then 5
      when b.details_sent_at is not null or b.stage = 'qualified' or b.last_outcome = 'interested' then 4
      when b.conversations > 0 then 3
      when b.attempt_count > 0 then 2
      else 1
    end as step,
    to_char(coalesce(b.missed, b.next_follow_up, b.next_review, b.revisit_at, b.retry_at) at time zone 'Asia/Kolkata', 'DD Mon') as d
  from base b
)
select s.id, s.business_name, s.category, s.assigned_to, s.step, s.days_silent, s.conversations,
  x.state, x.cause, x.hint, x.tone,
  case when s.conversations > 0 and s.team_size is null and x.state in ('active', 'stuck') then 'Ask their team size on the next call' end as tip
from s
cross join lateral (
  select * from (values (1)) v(_)
  cross join lateral (
    select
      case
        when s.junk_at is not null then 'junk'
        when s.stage = 'won' then 'won'
        when s.revisit_at is not null then 'later'
        when s.closed_at is not null or s.stage = 'lost' then 'closed'
        when s.missed is not null
          or (s.stage = 'meeting_booked' and s.next_review is null and s.review_outcome is null)
          or (s.conversations > 0 and s.next_follow_up is null and s.next_review is null and (s.retry_at is null or s.retry_at < now() - interval '1 day'))
          or (s.details_sent_at is not null and s.days_silent >= 4 and (s.next_follow_up is null or s.next_follow_up > now() + interval '2 days'))
          or (s.last_outcome in ('interested', 'callback') and s.days_silent >= 7 and s.next_review is null and (s.next_follow_up is null or s.next_follow_up > now() + interval '2 days'))
          or (s.attempt_count >= 6 and s.conversations = 0)
          then 'stuck'
        else 'active'
      end as state,
      case
        when s.junk_at is not null then 'In junk: ' || junk_reason_label(s.junk_reason)
        when s.stage = 'won' then 'Client'
        when s.revisit_at is not null then 'Said later' || coalesce(': ' || nullif(s.revisit_note, ''), '')
        when s.last_outcome = 'wrong_number' then 'Wrong number'
        when s.last_outcome = 'dnc' then 'Asked not to be called'
        when (s.closed_at is not null or s.stage = 'lost') and s.review_outcome = 'not_fit' then 'Review: not a fit'
        when s.closed_at is not null or s.stage = 'lost' then
          case s.loss_reason
            when 'not_now' then 'Said not now'
            when 'budget' then 'No budget right now'
            when 'has_system' then 'Already has a system'
            when 'too_small' then 'Too small for us'
            when 'agency' then 'Uses an agency'
            when 'wrong_person' then 'Spoke to the wrong person'
            else 'Said no, reason not logged'
          end
        when s.review_outcome = 'no_show' then 'Did not join the review'
        when s.review_outcome = 'fit' then 'Good fit, not closed yet'
        when s.next_review is not null then 'Review booked for ' || s.d
        when s.stage = 'meeting_booked' and s.review_outcome is null then 'Review time passed, outcome not logged'
        when s.missed is not null then 'Follow-up missed (was ' || s.d || ')'
        when s.details_sent_at is not null and s.days_silent >= 4 and (s.next_follow_up is null or s.next_follow_up > now() + interval '2 days')
          then 'Deck sent, ' || s.days_silent || ' days with no follow-up'
        when s.last_outcome in ('interested', 'callback') and s.days_silent >= 7 and (s.next_follow_up is null or s.next_follow_up > now() + interval '2 days')
          then 'Was interested, silent ' || s.days_silent || ' days'
        when s.conversations > 0 and s.next_follow_up is null and (s.retry_at is null or s.retry_at < now() - interval '1 day')
          then 'Spoke, but nothing planned'
        when s.attempt_count >= 6 and s.conversations = 0 then s.attempt_count || ' dials, never picked up'
        when s.attempt_count > 0 and s.conversations = 0 then 'Not picked up yet (' || s.attempt_count || ' ' || case when s.attempt_count = 1 then 'try' else 'tries' end || ')'
        when s.attempt_count = 0 then 'Not called yet'
        when s.next_follow_up is not null then
          case s.last_outcome
            when 'details_sent' then 'Deck sent, follow-up planned'
            when 'interested' then 'Interested, follow-up planned'
            when 'callback' then 'Asked us to call back'
            else 'Follow-up planned'
          end
        else 'In progress'
      end as cause,
      case
        when s.junk_at is not null then 'Kept only for reports. Restore it if things change'
        when s.stage = 'won' then 'Ask for a referral or a short testimonial'
        when s.revisit_at is not null then 'Pitch again on ' || s.d
        when s.last_outcome = 'wrong_number' then 'Find the right number on their website or LinkedIn, or move to junk'
        when s.last_outcome = 'dnc' then 'Do not call again. Move to junk'
        when (s.closed_at is not null or s.stage = 'lost') and s.review_outcome = 'not_fit' then 'Note why it was not a fit, then leave it'
        when s.closed_at is not null or s.stage = 'lost' then
          case s.loss_reason
            when 'not_now' then 'Set a revisit date 2 to 3 months out'
            when 'budget' then 'Revisit next quarter with a smaller starting offer'
            when 'has_system' then 'Low chance. Revisit only if their setup changes'
            when 'too_small' then 'Not a fit unless their team grows'
            when 'agency' then 'Revisit when their agency contract is up'
            when 'wrong_person' then 'Find the decision maker and call again'
            else 'Log why they said no, so we learn from it'
          end
        when s.review_outcome = 'no_show' then 'Call once to rebook. If no answer twice, set a revisit date'
        when s.review_outcome = 'fit' then 'Send the proposal and follow up within 2 days'
        when s.next_review is not null then
          case when s.price_heard is not true then 'Call the day before to confirm, and mention the Rs 30K price'
               else 'Call the day before to confirm they will join' end
        when s.stage = 'meeting_booked' and s.review_outcome is null then 'A founder should mark it fit, not fit or no-show'
        when s.missed is not null then 'Call today, or move the follow-up to a real date'
        when s.details_sent_at is not null and s.days_silent >= 4 and (s.next_follow_up is null or s.next_follow_up > now() + interval '2 days')
          then 'Call to check they saw the deck, and try to book a review'
        when s.last_outcome in ('interested', 'callback') and s.days_silent >= 7 and (s.next_follow_up is null or s.next_follow_up > now() + interval '2 days')
          then 'Call this week before it goes cold'
        when s.conversations > 0 and s.next_follow_up is null and (s.retry_at is null or s.retry_at < now() - interval '1 day')
          then 'Set a follow-up so this lead is not lost'
        when s.attempt_count >= 6 and s.conversations = 0 then 'Try a different time or WhatsApp once, then move to junk'
        when s.attempt_count > 0 and s.conversations = 0 then
          case when s.retry_at is not null then 'Back in the call list ' || s.d else 'Try again at a different time of day' end
        when s.attempt_count = 0 then 'Waiting in the call list'
        when s.next_follow_up is not null then
          'Next: ' || case s.next_kind when 'callback' then 'callback' else 'follow-up' end || ' ' || s.d
        else 'Keep going'
      end as hint
  ) c
) x0
cross join lateral (
  select x0.state, x0.cause, x0.hint,
    case
      when x0.state = 'junk' then 'muted'
      when x0.state in ('won', 'later') then 'ok'
      when x0.state = 'closed' then 'muted'
      when x0.state = 'stuck' and (s.missed is not null or (s.conversations > 0 and s.next_follow_up is null and s.next_review is null)) then 'bad'
      when x0.state = 'stuck' then 'warn'
      else 'ok'
    end as tone
) x;

grant select on public.lead_insights to authenticated, crm_bot;

notify pgrst, 'reload schema';
