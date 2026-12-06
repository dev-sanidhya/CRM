import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getCurrentUserAndProfile } from "@/lib/profile";
import { StagePill } from "@/components/StagePill";
import { LeadSearch } from "@/components/LeadSearch";
import { CategoryTabs } from "@/components/CategoryTabs";
import { getCategories, resolveCategory } from "@/lib/categories";
import { outcomeLabel, outcomeTone, reviewOutcomeLabel } from "@/lib/outcomes";
import { formatAgo } from "@/lib/time";
import { JourneyLine, type Insight } from "@/components/lead/Journey";
import type { Stage } from "@/lib/stages";

const PAGE_SIZE = 50;

const VIEWS = [
  { key: "open", label: "Open" },
  { key: "action", label: "Needs action" },
  { key: "deck", label: "Deck sent" },
  { key: "called", label: "Called" },
  { key: "fresh", label: "Not called" },
  { key: "demos", label: "Reviews" },
  { key: "closed", label: "Closed" },
  { key: "revisit", label: "Pitch later" },
  { key: "all", label: "All" },
  { key: "junk", label: "Junk" },
] as const;

const JUNK_LABEL: Record<string, string> = {
  wrong_number: "Wrong number", do_not_call: "Do not call", lost: "Lost", unreachable: "Never reachable",
  bad_phone: "Invalid phone", duplicate: "Duplicate", not_a_fit: "Not a fit", other: "Junk",
};
type View = (typeof VIEWS)[number]["key"];

/** Team size filter (minimum people) and sort, the main qualifier. */
const TEAM_MINS = [5, 10, 25, 50];

export default async function LeadsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; page?: string; view?: string; cat?: string; team?: string; sort?: string }>;
}) {
  const [{ q = "", page: pageParam, view: viewParam, cat, team: teamParam, sort: sortParam }, { profile }, categories] = await Promise.all([
    searchParams,
    getCurrentUserAndProfile(),
    getCategories(),
  ]);
  const category = await resolveCategory(cat, categories);
  const catLabel = Object.fromEntries(categories.map((c) => [c.key, c.label]));
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);
  const view: View = (VIEWS.find((v) => v.key === viewParam)?.key ?? "open") as View;
  const from = (page - 1) * PAGE_SIZE;
  const teamMin = TEAM_MINS.includes(Number(teamParam)) ? Number(teamParam) : 0;
  const sortTeam = sortParam === "team";
  const isFounder = profile?.role === "founder";
  const supabase = await createClient();

  let query = supabase
    .from("leads")
    .select("id, business_name, phone, city, stage, attempt_count, last_called_at, last_outcome, last_note, details_sent_at, category, team_size, review_outcome, junk_reason, revisit_at, profiles:assigned_to(name)", {
      count: "estimated",
    })
    .range(from, from + PAGE_SIZE - 1);

  if (category !== "all") query = query.eq("category", category);
  // Junk stays out of every normal view (it still counts in KPIs); it only shows under Junk.
  query = view === "junk" ? query.not("junk_at", "is", null) : query.is("junk_at", null);
  if (view === "revisit") query = query.not("revisit_at", "is", null);
  if (view === "action") {
    // Leads that need something done now (missed follow-ups, nothing planned, going cold...).
    const { data: stuck } = await supabase.from("lead_insights").select("id").eq("state", "stuck").limit(1000);
    query = query.in("id", (stuck ?? []).map((r) => r.id).concat("00000000-0000-0000-0000-000000000000"));
  }
  if (view === "open") query = query.is("closed_at", null).not("stage", "in", "(won,lost)");
  if (view === "called") query = query.gt("attempt_count", 0);
  if (view === "fresh") query = query.eq("attempt_count", 0).is("closed_at", null);
  if (view === "demos") query = query.in("stage", ["meeting_booked", "proposal_sent", "won"]);
  if (view === "deck") query = query.not("details_sent_at", "is", null);
  if (view === "closed") query = query.or("closed_at.not.is.null,stage.in.(won,lost)");

  if (teamMin) query = query.gte("team_size", teamMin);

  query = sortTeam
    ? query.order("team_size", { ascending: false, nullsFirst: false })
    : view === "revisit"
      ? query.order("revisit_at", { ascending: true })
    : view === "junk"
      ? query.order("junk_at", { ascending: false })
    : view === "deck"
      ? query.order("details_sent_at", { ascending: false })
      : view === "called" || view === "closed"
      ? query.order("last_called_at", { ascending: false, nullsFirst: false })
      : query.order("updated_at", { ascending: false });

  const term = q.trim().replace(/[%_,()*]/g, "");
  if (term) {
    const digits = term.replace(/\D/g, "");
    query = query.or(
      digits.length >= 3
        ? `phone.ilike.*${digits}*,business_name.ilike.*${term}*`
        : `business_name.ilike.*${term}*,city.ilike.*${term}*`,
    );
  }

  const { data: leads, count } = await query;
  const ids = (leads ?? []).map((l) => l.id);
  const { data: insightRows } = ids.length
    ? await supabase.from("lead_insights").select("id, step, state, cause, hint, tone, tip, days_silent").in("id", ids)
    : { data: [] };
  const insights = new Map(((insightRows ?? []) as Insight[]).map((i) => [i.id, i]));
  const total = count ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const qs = (p: number, v: View = view, t: number = teamMin, st: boolean = sortTeam) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (v !== "open") params.set("view", v);
    if (category !== "all") params.set("cat", category);
    if (t) params.set("team", String(t));
    if (st) params.set("sort", "team");
    if (p > 1) params.set("page", String(p));
    const s = params.toString();
    return s ? `?${s}` : "";
  };
  const back = encodeURIComponent(`/leads${qs(page)}`);

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">{isFounder ? "All leads" : "My leads"}</h1>
          <p className="text-sm text-muted">
            About {total.toLocaleString("en-IN")} lead{total === 1 ? "" : "s"}
            {q && <> matching &ldquo;{q}&rdquo;</>}
          </p>
        </div>
        <LeadSearch />
      </div>

      <div className="mb-2">
        <CategoryTabs categories={categories} current={category} keepParams={["view", "q"]} />
      </div>
      <nav className="-mx-1 mb-3 flex gap-1 overflow-x-auto px-1" aria-label="Filter leads">
        {VIEWS.map((v) => (
          <Link
            key={v.key}
            href={`/leads${qs(1, v.key)}`}
            className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium ${
              v.key === view ? "bg-ink text-white" : "text-muted hover:bg-surface hover:text-ink"
            }`}
          >
            {v.label}
          </Link>
        ))}
      </nav>

      <div className="-mx-1 mb-3 flex flex-wrap items-center gap-1 px-1 text-sm">
        <span className="mr-1 text-xs text-faint">Team size</span>
        {[0, ...TEAM_MINS].map((t) => (
          <Link
            key={t}
            href={`/leads${qs(1, view, t)}`}
            className={`rounded-lg px-2.5 py-1 text-xs font-medium ${t === teamMin ? "bg-ink text-white" : "border border-line bg-surface text-muted hover:border-ink hover:text-ink"}`}
          >
            {t ? `${t}+` : "Any"}
          </Link>
        ))}
        <Link
          href={`/leads${qs(1, view, teamMin, !sortTeam)}`}
          className={`ml-2 rounded-lg px-2.5 py-1 text-xs font-medium ${sortTeam ? "bg-ink text-white" : "border border-line bg-surface text-muted hover:border-ink hover:text-ink"}`}
        >
          {sortTeam ? "Largest team first" : "Sort by team size"}
        </Link>
      </div>

      {view === "action" && (
        <p className="mb-3 rounded-xl border border-line bg-sunken px-4 py-3 text-sm text-muted">
          Open leads that need something done now: missed follow-ups, spoke with nothing planned, decks or interest going cold, reviews with no outcome. Each shows what to do.
        </p>
      )}
      {view === "junk" && (
        <p className="mb-3 rounded-xl border border-line bg-sunken px-4 py-3 text-sm text-muted">
          Junk leads are kept out of every other view and the caller&apos;s list, but still count in reports and conversion rates. Open one to restore it.
        </p>
      )}
      {view === "revisit" && (
        <p className="mb-3 rounded-xl border border-line bg-sunken px-4 py-3 text-sm text-muted">
          Leads to pitch again later, soonest first. Jas reminds you when each one is due.
        </p>
      )}
      {!leads || leads.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface p-10 text-center text-sm text-muted">
          {q ? "No leads match that search." : view === "junk" ? "Nothing in junk. Ask Jas to clean up, or move a lead here from its page." : view === "revisit" ? "No leads to pitch later yet. Set a revisit date on a lead, or ask Jas." : "Nothing here yet. Import a sheet to get started."}
        </div>
      ) : (
        <ul className="overflow-hidden rounded-2xl border border-line bg-surface">
          <li className="hidden grid-cols-[minmax(0,2fr)_minmax(0,1fr)_7rem_minmax(0,1.6fr)_8.5rem] gap-4 border-b border-line bg-sunken px-4 py-2 text-xs font-medium text-muted md:grid">
            <span>Business</span>
            <span>City</span>
            <span>Stage</span>
            <span>Last call</span>
            <span className="text-right">Phone</span>
          </li>
          {leads.map((lead) => {
            const tone = outcomeTone(lead.last_outcome);
            const owner = (lead.profiles as unknown as { name: string } | null)?.name;
            return (
              <li key={lead.id} className="border-b border-line last:border-0">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_7rem_minmax(0,1.6fr)_8.5rem]">
                  <Link href={`/leads/${lead.id}?from=${back}`} className="min-w-0 truncate font-medium text-ink hover:underline">
                    {lead.business_name}
                    {isFounder && <span className="ml-2 text-xs font-normal text-faint">{owner ?? "Unassigned"}</span>}
                    {category === "all" && categories.length > 1 && (
                      <span className="ml-2 rounded-md border border-line px-1.5 py-px text-[11px] font-medium text-muted">{catLabel[lead.category] ?? lead.category}</span>
                    )}
                  </Link>
                  <span className="hidden truncate text-sm text-muted md:block">{lead.city ?? ""}</span>
                  <span className="justify-self-end md:justify-self-start">
                    <span className="flex flex-wrap items-center gap-1">
                      <StagePill stage={lead.stage as Stage} />
                      {lead.review_outcome && (
                        <span className={`rounded-md px-1.5 py-0.5 text-xs font-medium ${lead.review_outcome === "fit" ? "bg-call-soft text-call" : lead.review_outcome === "no_show" ? "bg-amber-soft text-amber" : "bg-lost-soft text-lost"}`}>
                          {reviewOutcomeLabel(lead.review_outcome)}
                        </span>
                      )}
                      {lead.junk_reason && (
                        <span className="rounded-md bg-lost-soft px-1.5 py-0.5 text-xs font-medium text-lost">{JUNK_LABEL[lead.junk_reason] ?? "Junk"}</span>
                      )}
                      {lead.revisit_at && (
                        <span className="rounded-md bg-amber-soft px-1.5 py-0.5 text-xs font-medium text-amber" title="Pitch again on this date">
                          Revisit {new Date(lead.revisit_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}
                        </span>
                      )}
                      {lead.team_size != null && (
                        <span className="rounded-md bg-sunken px-1.5 py-0.5 text-xs font-medium tabular-nums text-ink" title="Team size">
                          {lead.team_size} ppl
                        </span>
                      )}
                      {lead.details_sent_at && (
                        <span className="rounded-md bg-deck-soft px-1.5 py-0.5 text-xs font-medium text-deck" title={`Deck sent ${formatAgo(lead.details_sent_at)}`}>
                          Deck
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="col-span-2 flex min-w-0 items-center gap-2 text-sm md:col-span-1">
                    {lead.last_outcome ? (
                      <>
                        <span className={`shrink-0 rounded-md px-1.5 py-px text-xs font-medium ${tone.soft}`}>{outcomeLabel(lead.last_outcome)}</span>
                        <span className="truncate text-faint">
                          {lead.last_called_at ? formatAgo(lead.last_called_at) : ""}
                          {lead.attempt_count > 1 ? `, ${lead.attempt_count} calls` : ""}
                        </span>
                      </>
                    ) : (
                      <span className="text-faint">{lead.city && <span className="md:hidden">{lead.city}  </span>}Not called</span>
                    )}
                  </span>
                  <a href={`tel:${lead.phone}`} className="hidden text-right text-sm tabular-nums text-muted hover:text-call md:block">
                    {lead.phone}
                  </a>
                  {insights.get(lead.id) && (
                    <span className="col-span-2 min-w-0 md:col-span-5">
                      <JourneyLine insight={insights.get(lead.id)!} />
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-center gap-3">
          <Link
            href={`/leads${qs(Math.max(1, page - 1))}`}
            aria-disabled={page === 1}
            className={`rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:border-ink ${page === 1 ? "pointer-events-none opacity-40" : ""}`}
          >
            Previous
          </Link>
          <span className="text-sm tabular-nums text-muted">
            Page {page} of {totalPages}
          </span>
          <Link
            href={`/leads${qs(Math.min(totalPages, page + 1))}`}
            aria-disabled={page >= totalPages}
            className={`rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:border-ink ${page >= totalPages ? "pointer-events-none opacity-40" : ""}`}
          >
            Next
          </Link>
        </div>
      )}
    </div>
  );
}
