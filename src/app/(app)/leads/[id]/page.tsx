import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getCurrentUserAndProfile } from "@/lib/profile";
import { StagePill } from "@/components/StagePill";
import { STAGES, STAGE_LABELS, type Stage } from "@/lib/stages";
import { outcomeLabel } from "@/lib/outcomes";
import { formatAgo, formatWhen } from "@/lib/time";
import { scriptLines } from "@/lib/queue";
import { LeadCallActions } from "@/components/lead/LeadCallActions";
import { HistoryList, type HistoryEntry } from "@/components/lead/HistoryList";
import { AutoSubmitSelect } from "@/components/lead/AutoSubmitSelect";
import { addNote, changeCategory, changeStage, completeReminder, reassignLead, setDeckSent, setJunk, setLossReason, setPriceHeard, setReviewOutcome, setRevisit, setTeamSize } from "./actions";
import { AutoSubmitNumber } from "@/components/lead/AutoSubmitNumber";
import { LOSS_REASONS, REVIEW_OUTCOMES } from "@/lib/outcomes";
import { getCategories } from "@/lib/categories";
import { VersionHistory, type Version } from "@/components/lead/VersionHistory";

const JUNK_LABEL: Record<string, string> = {
  wrong_number: "Wrong number", do_not_call: "Do not call", lost: "Lost, no reason to return", unreachable: "Never reachable",
  bad_phone: "Invalid phone", duplicate: "Duplicate", not_a_fit: "Not a fit", other: "Other",
};

type NextStep = { title: string; detail?: string; tone: "ok" | "warn" | "bad" };
const KIND_LABEL: Record<string, string> = { follow_up: "Follow-up", callback: "Callback", demo: "Review" };

/** What happens next with this lead, or the warning that nothing does. Same rules as Jas's lead health. */
function nextStep(
  lead: { closed_at: string | null; junk_at?: string | null; stage: string; attempt_count: number; details_sent_at: string | null; last_called_at: string | null; last_outcome: string | null; retry_at: string | null; review_outcome?: string | null },
  reminders: { due_at: string; kind: string | null }[],
): NextStep | null {
  if (lead.closed_at || lead.junk_at || lead.stage === "won" || lead.stage === "lost") return null;
  const now = Date.now();
  const silent = lead.last_called_at ? Math.floor((now - new Date(lead.last_called_at).getTime()) / 86_400_000) : null;
  const review = reminders.find((r) => r.kind === "demo" && new Date(r.due_at).getTime() > now - 2 * 3_600_000);
  const next = reminders.find((r) => r.kind !== "demo");
  if (lead.stage === "meeting_booked" && !review && !lead.review_outcome) {
    return { title: "Review time has passed, no outcome logged", detail: "A founder should mark it fit, not fit or no-show", tone: "warn" };
  }
  if (review) return { title: `Review ${formatWhen(review.due_at)}`, detail: "Call the day before to confirm they will join", tone: "ok" };
  if (next && new Date(next.due_at).getTime() < now - 2 * 3_600_000) {
    return { title: `${KIND_LABEL[next.kind ?? "follow_up"] ?? "Follow-up"} missed, was ${formatWhen(next.due_at)}`, detail: "Call today or set a new date", tone: "bad" };
  }
  const far = !next || new Date(next.due_at).getTime() > now + 2 * 86_400_000;
  if (lead.details_sent_at && silent != null && silent >= 4 && far) {
    return { title: `Deck sent ${formatAgo(lead.details_sent_at)}, ${silent} days silent`, detail: next ? `Next follow-up only ${formatWhen(next.due_at)}. Call sooner` : "Set a follow-up so this lead isn't lost", tone: "warn" };
  }
  if ((lead.last_outcome === "interested" || lead.last_outcome === "callback") && silent != null && silent >= 7 && far) {
    return { title: `Was interested, ${silent} days silent`, detail: "Call this week before it goes cold", tone: "warn" };
  }
  if (next) return { title: `Next: ${KIND_LABEL[next.kind ?? "follow_up"] ?? "Follow-up"} ${formatWhen(next.due_at)}`, tone: "ok" };
  if (lead.retry_at) return { title: `Back in the call list ${formatWhen(lead.retry_at)}`, tone: "ok" };
  if (lead.attempt_count > 0) return { title: "Nothing planned next", detail: "Set a follow-up so this lead isn't lost", tone: "bad" };
  return null;
}

export default async function LeadDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  const [{ id }, { from }, { profile }] = await Promise.all([params, searchParams, getCurrentUserAndProfile()]);
  const backHref = from && (from.startsWith("/leads") || from.startsWith("/today") || from.startsWith("/pipeline")) ? from : "/leads";
  const isFounder = profile?.role === "founder";
  const supabase = await createClient();

  // Everything in parallel: one round trip's worth of waiting.
  const [{ data: lead }, { data: activities }, { data: reminders }, { data: people }, { data: versions }, { data: allPeople }, categories] = await Promise.all([
    supabase.from("leads").select("*").eq("id", id).maybeSingle(),
    supabase
      .from("activities")
      .select("id, type, outcome, summary, created_at, next_at, source, to_stage, requested_by, profiles:actor(name)")
      .eq("lead_id", id)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase.from("reminders").select("id, due_at, note, kind").eq("lead_id", id).neq("status", "done").order("due_at"),
    isFounder ? supabase.from("profiles").select("id, name").order("name") : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    supabase
      .from("lead_history")
      .select("id, version, changed_at, action, source, changes, requested_by, profiles:actor(name)")
      .eq("lead_id", id)
      .order("version", { ascending: false })
      .limit(200),
    supabase.from("profiles").select("id, name"),
    getCategories(),
  ]);

  if (!lead) notFound();

  const history: HistoryEntry[] = (activities ?? []).map((a) => ({
    id: a.id,
    type: a.type,
    outcome: a.outcome,
    summary:
      a.type === "status_change" && a.to_stage
        ? `Stage set to ${STAGE_LABELS[a.to_stage as Stage] ?? a.to_stage}`
        : a.summary,
    created_at: a.created_at,
    next_at: a.next_at,
    source: a.source,
    requested_by: a.requested_by,
    actor_name: (a.profiles as unknown as { name: string } | null)?.name ?? null,
  }));

  const extra = (lead.extra_fields ?? {}) as Record<string, string>;
  const script = scriptLines(extra);
  const scriptKeys = new Set(script.map((s) => s.key));
  const otherFields = Object.entries(extra).filter(([k, v]) => v && !scriptKeys.has(k));

  return (
    <div className="mx-auto max-w-3xl">
      <Link href={backHref} className="mb-3 inline-block text-sm font-medium text-muted hover:text-ink">
        Back
      </Link>

      <header className="mb-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">{lead.business_name}</h1>
          <StagePill stage={lead.stage as Stage} />
          {lead.details_sent_at && (
            <span className="rounded-md bg-deck-soft px-2 py-0.5 text-xs font-medium text-deck">Deck sent {formatWhen(lead.details_sent_at)}</span>
          )}
        </div>
        <p className="mt-1 text-sm text-muted">
          {[lead.city, lead.phone].filter(Boolean).join(", ")}
          {lead.website && (
            <>
              {"  "}
              <a href={lead.website} target="_blank" rel="noreferrer" className="text-demo hover:underline">
                {lead.website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              </a>
            </>
          )}
        </p>
        <p className="mt-1 text-sm text-faint">
          {lead.attempt_count > 0
            ? `${lead.attempt_count} call${lead.attempt_count === 1 ? "" : "s"}, last ${formatAgo(lead.last_called_at)}: ${outcomeLabel(lead.last_outcome)}`
            : "Not called yet"}
          {lead.retry_at && !lead.closed_at && `. Back in the list ${formatWhen(lead.retry_at)}`}
        </p>
        {lead.junk_at && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-lost/30 bg-lost-soft px-4 py-2.5 text-sm text-lost">
            <span>
              In junk since {formatWhen(lead.junk_at)}: {JUNK_LABEL[lead.junk_reason ?? "other"] ?? "Junk"}. Hidden from the lists, still counted in reports.
            </span>
            {isFounder && (
              <form action={setJunk.bind(null, id, false)}>
                <button type="submit" className="rounded-lg bg-surface px-3 py-1 text-xs font-medium text-ink hover:bg-sunken">Restore</button>
              </form>
            )}
          </div>
        )}
        {lead.revisit_at && (
          <div className="mt-3 rounded-xl border border-amber/30 bg-amber-soft px-4 py-2.5 text-sm text-amber">
            Pitch again on {formatWhen(lead.revisit_at)}{lead.revisit_note ? `: ${lead.revisit_note}` : ""}
          </div>
        )}
      </header>

      {(() => {
        const ns = nextStep(lead, reminders ?? []);
        if (!ns) return null;
        const tone = ns.tone === "bad" ? "border-lost/30 bg-lost-soft text-lost" : ns.tone === "warn" ? "border-amber/30 bg-amber-soft text-amber" : "border-call/30 bg-call-soft text-call";
        return (
          <div className={`mb-4 rounded-xl border px-4 py-2.5 text-sm ${tone}`}>
            <span className="font-semibold">{ns.title}</span>
            {ns.detail && <span className="opacity-90">. {ns.detail}</span>}
          </div>
        );
      })()}

      <div className="mb-6">
        <LeadCallActions
          lead={{
            id: lead.id,
            business_name: lead.business_name,
            city: lead.city,
            phone: lead.phone,
            attempt_count: lead.attempt_count,
            last_note: lead.last_note,
            extra_fields: extra,
          }}
        />
      </div>

      <div className="grid gap-4 md:grid-cols-[1fr_15rem]">
        <div className="min-w-0 space-y-4">
          {script.length > 0 && (
            <section className="rounded-2xl border border-line bg-surface p-5">
              <h2 className="mb-3 text-[15px] font-semibold text-ink">Script</h2>
              <dl className="space-y-3">
                {script.map((s) => (
                  <div key={s.key}>
                    <dt className="text-xs text-faint">{s.key}</dt>
                    <dd className="text-sm leading-relaxed text-ink">{s.text}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}

          <section className="rounded-2xl border border-line bg-surface p-5">
            <h2 className="mb-2 text-[15px] font-semibold text-ink">History</h2>
            <form action={addNote.bind(null, id)} className="mb-2 flex gap-2">
              <input
                name="summary"
                required
                placeholder="Add a note"
                className="min-w-0 flex-1 rounded-xl border border-line px-3 py-2 text-sm outline-none placeholder:text-faint focus:border-ink"
              />
              <button type="submit" className="rounded-xl bg-ink px-4 py-2 text-sm font-semibold text-white">
                Add
              </button>
            </form>
            <HistoryList leadId={id} items={history} />
          </section>

          <VersionHistory
            versions={(versions ?? []).map((v) => ({
              id: v.id,
              version: v.version,
              changed_at: v.changed_at,
              action: v.action,
              source: v.source,
              requested_by: v.requested_by,
              changes: v.changes,
              actor: (v.profiles as unknown as { name: string } | null)?.name ?? null,
            })) as Version[]}
            names={{
              ...Object.fromEntries((allPeople ?? []).map((p) => [p.id, p.name])),
              ...Object.fromEntries(categories.map((c) => [c.key, c.label])),
            }}
          />
        </div>

        <aside className="min-w-0 space-y-4">
          <section className="space-y-3 rounded-2xl border border-line bg-surface p-4">
            <AutoSubmitSelect
              key={`stage-${lead.stage}`}
              action={changeStage.bind(null, id)}
              name="stage"
              label="Stage"
              defaultValue={lead.stage}
              options={STAGES.map((s) => ({ value: s, label: STAGE_LABELS[s] }))}
            />
            {lead.stage === "lost" && (
              <AutoSubmitSelect
                key={`loss-${lead.loss_reason ?? ""}`}
                action={setLossReason.bind(null, id)}
                name="loss_reason"
                label="Lost because"
                defaultValue={lead.loss_reason ?? ""}
                options={[{ value: "", label: "No reason yet" }, ...LOSS_REASONS.map((r) => ({ value: r.key, label: r.label }))]}
              />
            )}
            <AutoSubmitNumber
              key={`team-${lead.team_size ?? ""}`}
              action={setTeamSize.bind(null, id)}
              name="team_size"
              label="Team size"
              defaultValue={lead.team_size ?? null}
              placeholder="People on their team"
            />
            <AutoSubmitSelect
              key={`price-${String(lead.price_heard)}`}
              action={setPriceHeard.bind(null, id)}
              name="price_heard"
              label="Heard the ₹30K price"
              defaultValue={lead.price_heard == null ? "" : lead.price_heard ? "yes" : "no"}
              options={[{ value: "", label: "Not asked yet" }, { value: "yes", label: "Yes, still booked" }, { value: "no", label: "No" }]}
            />
            {isFounder && (
              <AutoSubmitSelect
                key={`review-${lead.review_outcome ?? ""}`}
                action={setReviewOutcome.bind(null, id)}
                name="review_outcome"
                label="Review outcome"
                defaultValue={lead.review_outcome ?? ""}
                options={[{ value: "", label: "Not set" }, ...REVIEW_OUTCOMES.map((r) => ({ value: r.key, label: r.label }))]}
              />
            )}
            {categories.length > 1 && (
              <AutoSubmitSelect
                key={`cat-${lead.category}`}
                action={changeCategory.bind(null, id)}
                name="category"
                label="List"
                defaultValue={lead.category}
                options={categories.map((c) => ({ value: c.key, label: c.label }))}
              />
            )}
            <form action={setDeckSent.bind(null, id, !lead.details_sent_at)}>
              <span className="mb-1 block text-xs text-faint">Deck / details</span>
              <button
                type="submit"
                className={`w-full rounded-xl px-3 py-2 text-left text-sm font-medium ${
                  lead.details_sent_at ? "bg-deck-soft text-deck" : "border border-line text-ink hover:border-ink"
                }`}
              >
                {lead.details_sent_at ? "Sent. Tap to unmark" : "Mark as sent"}
              </button>
            </form>
            {isFounder && (
              <AutoSubmitSelect
                key={`owner-${lead.assigned_to ?? ""}`}
                action={reassignLead.bind(null, id)}
                name="assigned_to"
                label="Assigned to"
                defaultValue={lead.assigned_to ?? ""}
                options={[{ value: "", label: "Unassigned" }, ...(people ?? []).map((p) => ({ value: p.id, label: p.name }))]}
              />
            )}
          </section>

          {isFounder && (
            <section className="space-y-3 rounded-2xl border border-line bg-surface p-4">
              <form action={setRevisit.bind(null, id)} className="space-y-2">
                <span className="block text-xs text-faint">Pitch again later</span>
                <input
                  type="date"
                  name="revisit_date"
                  defaultValue={lead.revisit_at ? new Date(lead.revisit_at).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : ""}
                  className="w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm text-ink"
                />
                <input
                  type="text"
                  name="revisit_note"
                  defaultValue={lead.revisit_note ?? ""}
                  placeholder="Why, what to pitch then"
                  className="w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-faint"
                />
                <div className="flex gap-2">
                  <button type="submit" className="flex-1 rounded-xl bg-ink px-3 py-2 text-sm font-medium text-white">Save</button>
                  {lead.revisit_at && (
                    <button type="submit" name="clear" value="1" className="rounded-xl border border-line px-3 py-2 text-sm font-medium text-muted hover:border-ink">
                      Clear
                    </button>
                  )}
                </div>
              </form>
              {!lead.junk_at && (
                <form action={setJunk.bind(null, id, true)} className="space-y-2 border-t border-line pt-3">
                  <span className="block text-xs text-faint">Junk (hidden from lists, kept in reports)</span>
                  <select name="junk_reason" defaultValue="other" className="w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm text-ink">
                    {Object.entries(JUNK_LABEL).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                  <button type="submit" className="w-full rounded-xl border border-line px-3 py-2 text-sm font-medium text-lost hover:border-lost">
                    Move to junk
                  </button>
                </form>
              )}
            </section>
          )}

          <section className="rounded-2xl border border-line bg-surface p-4">
            <h2 className="mb-2 text-sm font-semibold text-ink">Coming up</h2>
            {reminders && reminders.length > 0 ? (
              <ul className="space-y-2">
                {reminders.map((r) => (
                  <li key={r.id} className="text-sm">
                    <p className={r.kind === "demo" ? "font-medium text-demo" : "font-medium text-amber"}>
                      {r.kind === "demo" ? "Review" : r.kind === "callback" ? "Callback" : "Follow-up"} {formatWhen(r.due_at)}
                    </p>
                    {r.note && <p className="text-muted">{r.note}</p>}
                    <form action={completeReminder.bind(null, id, r.id)}>
                      <button type="submit" className="text-xs text-faint hover:text-ink">
                        Clear
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-faint">Nothing scheduled.</p>
            )}
          </section>

          {otherFields.length > 0 && (
            <section className="rounded-2xl border border-line bg-surface p-4">
              <h2 className="mb-2 text-sm font-semibold text-ink">From the sheet</h2>
              <dl className="space-y-2">
                {otherFields.map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-xs text-faint">{k}</dt>
                    <dd className="break-words text-sm text-ink">{v}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
