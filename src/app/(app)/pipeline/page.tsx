import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUserAndProfile } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { getCategories, resolveCategory } from "@/lib/categories";
import { CategoryTabs } from "@/components/CategoryTabs";
import { outcomeLabel } from "@/lib/outcomes";
import { formatWhen } from "@/lib/time";
import type { Insight } from "@/components/lead/Journey";
import { OpenOnHash } from "@/components/pipeline/OpenOnHash";

type Row = Insight & { business_name: string; category: string };
const GROUPS: Record<number, string> = {
  1: "Not called yet",
  2: "Called, never picked up",
  3: "Spoke, not interested yet",
  4: "Interested / deck sent",
  5: "Review booked",
  6: "Review held",
  7: "Good fit",
  8: "Won",
};
const STATE_ORDER = ["stuck", "active", "later", "won", "closed", "junk"];
const STATE_CHIP: Record<string, string> = {
  stuck: "bg-lost-soft text-lost", active: "bg-call-soft text-call", later: "bg-amber-soft text-amber",
  won: "bg-call-soft text-call", closed: "bg-sunken text-muted", junk: "bg-sunken text-faint",
};
const STATE_NAME: Record<string, string> = { stuck: "Needs action", active: "Moving", later: "Pitch later", won: "Won", closed: "Closed", junk: "Junk" };

type Funnel = {
  total: number; called: number; spoke: number; interested: number; booked: number; held: number; fit: number; won: number;
  no_show: number; wrong_number: number; junk: number; reasons: Record<string, number>;
};
type Slip = {
  lead_id: string; business_name: string; category: string; health: string; warmth: number; days_since_touch: number;
  last_outcome: string | null; last_note: string | null; oldest_overdue: string | null; team_size: number | null; caller: string | null;
};

const RANGES = [
  { days: 0, label: "All time" },
  { days: 30, label: "Last 30 days" },
  { days: 7, label: "Last 7 days" },
];
const REASON: Record<string, string> = {
  has_system: "has a system", too_small: "too small", budget: "budget", not_now: "not now", agency: "agency",
  wrong_person: "wrong person", other: "other", unknown: "no reason",
};
const BUCKETS: { key: string; title: string; action: string; tone: "bad" | "warn" }[] = [
  { key: "overdue", title: "Overdue follow-up", action: "Call them today, or move the follow-up to a real date.", tone: "bad" },
  { key: "no_next_step", title: "Spoke, but nothing planned", action: "They talked to us and nothing is scheduled. Set a follow-up.", tone: "bad" },
  { key: "review_no_outcome", title: "Review passed, no outcome", action: "Open each and set fit, not fit or no-show.", tone: "warn" },
  { key: "deck_going_cold", title: "Deck going cold", action: "Deck sent, no touch for 4+ days. Call before it dies.", tone: "warn" },
  { key: "warm_going_cold", title: "Interested, going quiet", action: "Was interested, silent 7+ days. Call this week.", tone: "warn" },
];

export default async function PipelinePage({ searchParams }: { searchParams: Promise<{ days?: string; cat?: string }> }) {
  const [{ profile }, { days: daysParam, cat }, categories] = await Promise.all([getCurrentUserAndProfile(), searchParams, getCategories()]);
  if (profile?.role !== "founder") redirect("/today");
  const category = await resolveCategory(cat, categories);
  const days = RANGES.find((r) => String(r.days) === daysParam)?.days ?? 0;
  const supabase = await createClient();
  let iq = supabase.from("lead_insights").select("id, business_name, category, step, state, cause, hint, tone, tip, days_silent").limit(5000);
  if (category !== "all") iq = iq.eq("category", category);
  const [{ data: f }, { data: s }, { data: all }] = await Promise.all([
    supabase.rpc("get_funnel", { p_days: days || null, p_category: category === "all" ? null : category }),
    supabase.rpc("get_slipping", { p_category: category === "all" ? null : category }),
    iq,
  ]);
  const everyLead = (all ?? []) as Row[];
  const byStep = new Map<number, Row[]>();
  for (const r of everyLead) byStep.set(r.step, [...(byStep.get(r.step) ?? []), r]);
  for (const list of byStep.values()) list.sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.days_silent - a.days_silent);
  const funnel = f as Funnel | null;
  const slipping = (s ?? []) as Slip[];

  const topReason = funnel ? Object.entries(funnel.reasons).filter(([k]) => k !== "unknown").sort((a, b) => b[1] - a[1])[0] : null;
  const steps = funnel
    ? [
        { n: funnel.total, label: "Leads in the CRM", why: "" },
        { n: funnel.called, label: "Called at least once", why: "not called yet" },
        { n: funnel.spoke, label: "Picked up and spoke", why: `never picked up${funnel.wrong_number ? ` (${funnel.wrong_number} wrong numbers)` : ""}` },
        { n: funnel.interested, label: "Interested / deck sent", why: `not interested${topReason ? ` (top reason: ${REASON[topReason[0]] ?? topReason[0]})` : ""}` },
        { n: funnel.booked, label: "Review booked", why: "interested, review not booked" },
        { n: funnel.held, label: "Review happened", why: `no-show or outcome not logged${funnel.no_show ? ` (${funnel.no_show} no-shows)` : ""}` },
        { n: funnel.fit, label: "Good fit", why: "not a fit" },
        { n: funnel.won, label: "Won (client)", why: "not closed yet" },
      ].map((st, i, arr) => ({ ...st, drop: i ? arr[i - 1].n - st.n : 0, pct: i && arr[i - 1].n ? Math.round((st.n / arr[i - 1].n) * 100) : null }))
    : [];
  const worst = steps.slice(1).reduce<(typeof steps)[number] | null>((a, b) => (!a || b.drop > a.drop ? b : a), null);
  const qs = (d: number) => {
    const p = new URLSearchParams();
    if (d) p.set("days", String(d));
    if (category !== "all") p.set("cat", category);
    const q = p.toString();
    return q ? `?${q}` : "";
  };

  return (
    <div className="mx-auto max-w-5xl">
      <h1 className="text-2xl font-semibold tracking-tight text-ink">Pipeline</h1>
      <p className="mt-1 text-sm text-muted">Where leads drop off, and which open leads are slipping right now. Junk leads are counted here.</p>

      <div className="mt-4 mb-2">
        <CategoryTabs categories={categories} current={category} keepParams={["days"]} />
      </div>
      <nav className="mb-5 flex gap-1" aria-label="Period">
        {RANGES.map((r) => (
          <Link
            key={r.days}
            href={`/pipeline${qs(r.days)}`}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium ${r.days === days ? "bg-ink text-white" : "text-muted hover:bg-surface hover:text-ink"}`}
          >
            {r.label}
          </Link>
        ))}
      </nav>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* Flowchart */}
        <section>
          <h2 className="mb-3 text-[15px] font-semibold text-ink">How leads flow</h2>
          {worst && worst.drop > 0 && (
            <p className="mb-4 rounded-xl border-2 border-lost/40 bg-surface px-4 py-3 text-sm font-semibold text-lost">
              Biggest drop: {worst.drop} {worst.why.replace(/ \(.*\)$/, "")}
            </p>
          )}
          <ol>
            {steps.map((st, i) => (
              <li key={st.label}>
                {i > 0 && (
                  <div className="flex items-stretch gap-3">
                    <div className="flex w-1/2 flex-col items-center py-1">
                      <div className="w-0.5 flex-1 bg-ink" />
                      <span className="my-1 text-xs tabular-nums text-muted">{st.pct == null ? "" : `${st.pct}% go on`}</span>
                      <div className="w-0.5 flex-1 bg-ink" />
                      <span className="-mt-1 text-ink">▾</span>
                    </div>
                    {st.drop > 0 ? (
                      <a href={`#step-${i}`} className="my-1 flex w-1/2 items-center rounded-xl border border-lost/40 bg-surface px-3 py-2 text-sm hover:border-lost">
                        <span className="mr-2 font-semibold tabular-nums text-lost">−{st.drop}</span>
                        <span className="text-muted">{st.why}</span>
                        <span className="ml-auto pl-2 text-xs text-faint">See</span>
                      </a>
                    ) : (
                      <div className="w-1/2" />
                    )}
                  </div>
                )}
                <div className={`w-1/2 rounded-xl px-4 py-3 ${i === steps.length - 1 ? "bg-call text-white" : "bg-ink text-white"}`}>
                  <span className="text-2xl font-semibold tabular-nums">{st.n}</span>
                  <span className="ml-2 text-sm opacity-90">{st.label}</span>
                  <div className="mt-2 h-1.5 rounded-full bg-white/20">
                    <div className="h-1.5 rounded-full bg-white" style={{ width: `${funnel?.total ? Math.max(2, (st.n / funnel.total) * 100) : 0}%` }} />
                  </div>
                </div>
              </li>
            ))}
          </ol>
          {!funnel && <p className="text-sm text-muted">Could not load the funnel.</p>}
        </section>

        {/* Slipping */}
        <section>
          <h2 className="mb-3 text-[15px] font-semibold text-ink">
            Slipping now <span className="font-normal tabular-nums text-muted">{slipping.length}</span>
          </h2>
          {slipping.length === 0 && (
            <p className="rounded-xl border border-call/30 bg-call-soft px-4 py-3 text-sm text-call">Nothing is slipping right now.</p>
          )}
          <div className="space-y-4">
            {BUCKETS.map((b) => {
              const list = slipping.filter((x) => x.health === b.key);
              if (!list.length) return null;
              return (
                <div key={b.key}>
                  <div className={`flex items-center justify-between rounded-t-xl px-4 py-2 text-sm font-semibold text-white ${b.tone === "bad" ? "bg-lost" : "bg-amber"}`}>
                    <span>{b.title}</span>
                    <span className="tabular-nums">{list.length}</span>
                  </div>
                  <p className="border-x border-line bg-sunken px-4 py-1.5 text-xs text-muted">{b.action}</p>
                  <ul className="overflow-hidden rounded-b-xl border border-t-0 border-line bg-surface">
                    {list.map((x) => (
                      <li key={x.lead_id} className="border-b border-line last:border-0">
                        <Link href={`/leads/${x.lead_id}?from=%2Fpipeline`} className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-sunken">
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-ink">{x.business_name}</span>
                            <span className="block truncate text-xs text-faint">
                              {[x.caller, x.last_outcome ? outcomeLabel(x.last_outcome) : "not called", x.team_size ? `team ${x.team_size}` : null].filter(Boolean).join(" · ")}
                            </span>
                          </span>
                          <span className={`shrink-0 text-xs font-medium ${b.tone === "bad" ? "text-lost" : "text-amber"}`}>
                            {b.key === "overdue" && x.oldest_overdue ? `was due ${formatWhen(x.oldest_overdue)}` : `${x.days_since_touch}d silent`}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <OpenOnHash />
      <section className="mt-10">
        <h2 className="text-[15px] font-semibold text-ink">Every lead, by where it stopped</h2>
        <p className="mt-1 mb-4 text-sm text-muted">
          Each lead with what is going on and the one next thing to do. Leads that need action come first in every group.
        </p>
        <div className="space-y-3">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((step) => {
            const list = byStep.get(step) ?? [];
            if (!list.length) return null;
            const stuck = list.filter((r) => r.state === "stuck").length;
            return (
              <details key={step} id={`step-${step}`} className="group scroll-mt-20 overflow-hidden rounded-2xl border border-line bg-surface" open={stuck > 0}>
                <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3">
                  <span className="text-sm font-semibold text-ink">
                    {GROUPS[step]} <span className="font-normal tabular-nums text-muted">{list.length}</span>
                  </span>
                  <span className="flex items-center gap-2 text-xs">
                    {stuck > 0 && <span className="rounded-md bg-lost-soft px-2 py-0.5 font-medium text-lost">{stuck} need action</span>}
                    <span className="text-faint group-open:hidden">Show</span>
                    <span className="hidden text-faint group-open:inline">Hide</span>
                  </span>
                </summary>
                <ul className="border-t border-line">
                  {list.map((r) => (
                    <li key={r.id} className="border-b border-line last:border-0">
                      <Link href={`/leads/${r.id}?from=%2Fpipeline`} className="block px-4 py-2.5 hover:bg-sunken">
                        <span className="flex items-center gap-2">
                          <span className="min-w-0 truncate text-sm font-medium text-ink">{r.business_name}</span>
                          <span className={`shrink-0 rounded-md px-1.5 py-px text-[11px] font-medium ${STATE_CHIP[r.state]}`}>{STATE_NAME[r.state]}</span>
                        </span>
                        <span className="mt-0.5 block text-xs">
                          <span className={r.tone === "bad" ? "font-medium text-lost" : r.tone === "warn" ? "font-medium text-amber" : "text-muted"}>{r.cause}</span>
                          <span className="text-faint"> · Next: {r.hint}</span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </details>
            );
          })}
        </div>
      </section>
    </div>
  );
}
