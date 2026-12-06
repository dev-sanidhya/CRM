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
const STATE_LABEL: Record<Insight["state"], string> = {
  active: "Moving", stuck: "Needs action", closed: "Closed", later: "Pitch later", won: "Won", junk: "Junk",
};

function stopped(i: Insight) {
  return i.state === "closed" || i.state === "junk";
}

/** Full version for the lead page: the flow, then cause and hint. */
export function JourneyCard({ insight }: { insight: Insight }) {
  const reached = insight.step - 1; // number of journey steps reached (0..7)
  const end = stopped(insight);
  return (
    <section className={`rounded-2xl border p-4 ${TONE_BOX[insight.tone]}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-faint">Where this lead is</span>
        <span className={`rounded-md bg-surface px-2 py-0.5 text-xs font-semibold ${TONE_TEXT[insight.tone]}`}>{STATE_LABEL[insight.state]}</span>
      </div>
      <ol className="flex items-start">
        {JOURNEY.map((label, i) => {
          const done = i < reached;
          const current = i === reached - 1;
          const dropHere = end && i === reached; // the step it never got to
          const dot = done
            ? current
              ? insight.tone === "bad"
                ? "bg-lost"
                : insight.tone === "warn"
                  ? "bg-amber"
                  : "bg-ink"
              : "bg-ink"
            : dropHere
              ? "border-2 border-lost bg-surface"
              : "border-2 border-line-strong bg-surface";
          return (
            <li key={label} className="flex min-w-0 flex-1 flex-col items-center">
              <div className="flex w-full items-center">
                <div className={`h-0.5 flex-1 ${i === 0 ? "opacity-0" : done || current ? "bg-ink" : "bg-line-strong"}`} />
                <div className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${dot}`}>
                  {dropHere && <span className="text-[11px] font-bold leading-none text-lost">✕</span>}
                </div>
                <div className={`h-0.5 flex-1 ${i === JOURNEY.length - 1 ? "opacity-0" : i < reached - 1 ? "bg-ink" : "bg-line-strong"}`} />
              </div>
              <span className={`mt-1.5 px-0.5 text-center text-[10px] leading-tight sm:text-[11px] ${current ? "font-semibold text-ink" : done ? "text-ink" : "text-faint"}`}>
                {label}
              </span>
            </li>
          );
        })}
      </ol>
      <p className={`mt-4 text-[15px] font-semibold ${TONE_TEXT[insight.tone]}`}>{insight.cause}</p>
      <p className="mt-0.5 text-sm text-ink">
        <span className="text-faint">Next: </span>
        {insight.hint}
      </p>
      {insight.tip && <p className="mt-1 text-xs text-muted">Tip: {insight.tip}</p>}
    </section>
  );
}

/** Compact version for list rows: 7 dots and the hint. */
export function JourneyLine({ insight }: { insight: Insight }) {
  const reached = insight.step - 1;
  const end = stopped(insight);
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs">
      <span className="flex shrink-0 items-center gap-0.5" aria-label={`Reached: ${reached ? JOURNEY[reached - 1] : "not called"}`}>
        {JOURNEY.map((label, i) => (
          <span
            key={label}
            title={label}
            className={`h-1.5 w-1.5 rounded-full ${i < reached ? (i === reached - 1 && insight.tone === "bad" ? "bg-lost" : i === reached - 1 && insight.tone === "warn" ? "bg-amber" : "bg-ink") : end && i === reached ? "bg-lost/40" : "bg-line-strong"}`}
          />
        ))}
      </span>
      <span className={`min-w-0 truncate ${TONE_TEXT[insight.tone]}`}>
        <span className="font-medium">{insight.cause}</span>
        <span className="text-muted"> · {insight.hint}</span>
      </span>
    </span>
  );
}
