// A lead's journey through the pipeline, with what is going on and the one next thing to do.
// Data comes from the lead_insights view (same rules Jas uses).

export type Insight = {
  id: string;
  step: number; // 1 Added .. 8 Won
  state: "active" | "stuck" | "closed" | "later" | "won" | "junk";
  cause: string;
  hint: string;
  tone: "ok" | "warn" | "bad" | "muted";
  tip: string | null;
  days_silent: number;
};

export const JOURNEY = ["Called", "Spoke", "Interested", "Review booked", "Review held", "Fit", "Won"];

const TONE_TEXT: Record<Insight["tone"], string> = { ok: "text-call", warn: "text-amber", bad: "text-lost", muted: "text-muted" };
const TONE_BOX: Record<Insight["tone"], string> = {
  ok: "border-call/30 bg-call-soft",
  warn: "border-amber/30 bg-amber-soft",
  bad: "border-lost/30 bg-lost-soft",
  muted: "border-line bg-sunken",
};
function stopped(i: Insight) {
  return i.state === "closed" || i.state === "junk";
}

/** Lead page: the one next step, why, and a thin progress bar. */
export function JourneyCard({ insight, jasHref }: { insight: Insight; jasHref?: string }) {
  const reached = insight.step - 1; // journey steps reached (0..7)
  const end = stopped(insight);
  const current = reached ? JOURNEY[reached - 1] : "Not called yet";
  const bar = insight.tone === "bad" ? "bg-lost" : insight.tone === "warn" ? "bg-amber" : insight.tone === "muted" ? "bg-muted" : "bg-call";
  return (
    <section className={`rounded-2xl border p-4 ${TONE_BOX[insight.tone]}`}>
      <p className={`text-xs font-semibold uppercase tracking-wide ${TONE_TEXT[insight.tone]}`}>{end || insight.state === "won" ? insight.cause : "Next step"}</p>
      <p className="mt-1 text-[17px] font-semibold leading-snug text-ink">{insight.hint}</p>
      {!(end || insight.state === "won") && <p className="mt-0.5 text-sm text-muted">{insight.cause}</p>}
      <div className="mt-3 flex gap-1" aria-hidden>
        {JOURNEY.map((label, i) => (
          <span key={label} className={`h-1.5 flex-1 rounded-full ${i < reached ? bar : end && i === reached ? "bg-lost/30" : "bg-surface"}`} />
        ))}
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-muted">
        <span>
          {current} <span className="text-faint">· step {reached} of {JOURNEY.length}</span>
        </span>
        {jasHref && (
          <a href={jasHref} target="_blank" rel="noreferrer" className="font-medium text-ink underline-offset-2 hover:underline">
            Ask Jas about this lead
          </a>
        )}
      </div>
    </section>
  );
}

/** Compact version for list rows: 7 dots and the hint. */
export function JourneyLine({ insight }: { insight: Insight }) {
  const reached = insight.step - 1;
  const end = stopped(insight);
  return (
    <span className="flex min-w-0 items-center gap-2 text-sm">
      <span className="flex shrink-0 items-center gap-0.5" aria-label={`Reached: ${reached ? JOURNEY[reached - 1] : "not called"}`}>
        {JOURNEY.map((label, i) => (
          <span
            key={label}
            title={label}
            className={`h-1.5 w-1.5 rounded-full ${i < reached ? (i === reached - 1 && insight.tone === "bad" ? "bg-lost" : i === reached - 1 && insight.tone === "warn" ? "bg-amber" : "bg-ink") : end && i === reached ? "bg-lost/40" : "bg-line-strong"}`}
          />
        ))}
      </span>
      <span className={`min-w-0 truncate ${insight.tone === "ok" || insight.tone === "muted" ? "text-muted" : `font-medium ${TONE_TEXT[insight.tone]}`}`}>
        {insight.state === "active" && insight.tone === "ok" ? insight.hint : insight.cause}
      </span>
    </span>
  );
}
