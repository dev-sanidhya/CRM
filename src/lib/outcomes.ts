// The fixed list of call results. One tap on any of these logs the call,
// marks it answered or not, moves the lead's stage and schedules what
// happens next, so the caller never fills a form for a dial.

export const OUTCOMES = [
  "no_answer",
  "busy",
  "switched_off",
  "wrong_number",
  "callback",
  "interested",
  "details_sent",
  "demo_booked",
  "not_interested",
  "dnc",
] as const;

export type Outcome = (typeof OUTCOMES)[number];

export type OutcomeKind = "miss" | "talk" | "close";

export const OUTCOME_META: Record<
  Outcome,
  {
    label: string;
    short: string;
    kind: OutcomeKind;
    key: string;
    /** Needs a time before it can be saved (callback, follow-up, demo). */
    needsTime: boolean;
    tone: "ink" | "call" | "amber" | "demo" | "lost" | "deck";
  }
> = {
  no_answer: { label: "No answer", short: "No answer", kind: "miss", key: "1", needsTime: false, tone: "ink" },
  busy: { label: "Busy / cut", short: "Busy", kind: "miss", key: "2", needsTime: false, tone: "ink" },
  switched_off: { label: "Switched off", short: "Switched off", kind: "miss", key: "3", needsTime: false, tone: "ink" },
  wrong_number: { label: "Wrong number", short: "Wrong number", kind: "close", key: "4", needsTime: false, tone: "lost" },
  callback: { label: "Call back", short: "Callback", kind: "talk", key: "5", needsTime: true, tone: "amber" },
  interested: { label: "Interested", short: "Interested", kind: "talk", key: "6", needsTime: true, tone: "call" },
  details_sent: { label: "Deck / details sent", short: "Deck sent", kind: "talk", key: "0", needsTime: true, tone: "deck" },
  demo_booked: { label: "Review booked", short: "Review booked", kind: "talk", key: "7", needsTime: true, tone: "demo" },
  not_interested: { label: "Not interested", short: "Not interested", kind: "close", key: "8", needsTime: false, tone: "lost" },
  dnc: { label: "Do not call", short: "Do not call", kind: "close", key: "9", needsTime: false, tone: "lost" },
};

export const MISS_OUTCOMES = OUTCOMES.filter((o) => OUTCOME_META[o].kind === "miss");
export const TALK_OUTCOMES: Outcome[] = ["callback", "interested", "details_sent", "demo_booked", "not_interested", "dnc"];

export function isConnected(o: Outcome | null | undefined): boolean {
  return !!o && o !== "no_answer" && o !== "busy" && o !== "switched_off" && o !== "wrong_number";
}

export function outcomeLabel(o: string | null | undefined): string {
  if (!o) return "";
  if (o === "connected") return "Spoke";
  if (o === "demo_moved") return "Review moved"; // a booked review moved to a new time, not a new booking
  return OUTCOME_META[o as Outcome]?.label ?? o.replace(/_/g, " ");
}

/** Tap-to-add notes for conversations. Typing stays optional. */
export const NOTE_CHIPS = [
  "Owner not available",
  "Asked for pricing",
  "Already has an agency",
  "Busy, call later",
  "Budget concern",
  "Wants to discuss with partner",
  "Prefers Hindi",
];

/** Away time below this suggests the call never connected. */
export const SHORT_CALL_SECONDS = 25;

export const TONE_CLASSES: Record<string, { solid: string; soft: string; text: string }> = {
  ink: { solid: "bg-ink text-white", soft: "bg-sunken text-ink", text: "text-muted" },
  call: { solid: "bg-call text-white", soft: "bg-call-soft text-call", text: "text-call" },
  amber: { solid: "bg-amber text-white", soft: "bg-amber-soft text-amber", text: "text-amber" },
  demo: { solid: "bg-demo text-white", soft: "bg-demo-soft text-demo", text: "text-demo" },
  lost: { solid: "bg-lost text-white", soft: "bg-lost-soft text-lost", text: "text-lost" },
  deck: { solid: "bg-deck text-white", soft: "bg-deck-soft text-deck", text: "text-deck" },
};

export function outcomeTone(o: string | null | undefined) {
  if (o === "connected") return TONE_CLASSES.call;
  if (o === "demo_moved") return TONE_CLASSES.demo;
  const meta = o ? OUTCOME_META[o as Outcome] : null;
  return TONE_CLASSES[meta?.tone ?? "ink"];
}

/** True when a key press is going into a text field (not a checkbox or button). */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.tagName === "TEXTAREA" || el.isContentEditable) return true;
  if (el.tagName !== "INPUT") return false;
  const type = (el as HTMLInputElement).type;
  return !["checkbox", "radio", "button", "submit", "reset"].includes(type);
}

/** Why a lead was lost. Required for Not interested and Do not call. */
export const LOSS_REASONS = [
  { key: "has_system", label: "Already has a system", hint: "nothing manual" },
  { key: "too_small", label: "Too small", hint: "" },
  { key: "budget", label: "Budget", hint: "" },
  { key: "not_now", label: "Not now", hint: "" },
  { key: "agency", label: "Agency", hint: "" },
  { key: "wrong_person", label: "Wrong person", hint: "" },
  { key: "other", label: "Other", hint: "" },
] as const;

export type LossReason = (typeof LOSS_REASONS)[number]["key"];

export function lossReasonLabel(k: string | null | undefined): string {
  return LOSS_REASONS.find((r) => r.key === k)?.label ?? (k ? k.replace(/_/g, " ") : "");
}

/** Outcomes that need a loss reason before they can be saved. */
export const NEEDS_REASON: Outcome[] = ["not_interested", "dnc"];

export const REVIEW_OUTCOMES = [
  { key: "fit", label: "Fit" },
  { key: "not_fit", label: "Not fit" },
  { key: "no_show", label: "No-show" },
] as const;

export function reviewOutcomeLabel(k: string | null | undefined): string {
  return REVIEW_OUTCOMES.find((r) => r.key === k)?.label ?? "";
}
