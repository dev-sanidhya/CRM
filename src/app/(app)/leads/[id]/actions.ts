"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { STAGES } from "@/lib/stages";

async function userId(supabase: Awaited<ReturnType<typeof createClient>>) {
  const { data } = await supabase.auth.getClaims();
  return data?.claims?.sub ?? null;
}

export async function addNote(leadId: string, formData: FormData) {
  const summary = String(formData.get("summary") ?? "").trim();
  if (!summary) return;
  const supabase = await createClient();
  const uid = await userId(supabase);
  if (!uid) return;
  await supabase.from("activities").insert({ lead_id: leadId, actor: uid, type: "note", summary, source: "typed" });
  revalidatePath(`/leads/${leadId}`);
}

export async function changeStage(leadId: string, formData: FormData) {
  const stage = String(formData.get("stage") ?? "");
  if (!STAGES.includes(stage as (typeof STAGES)[number])) return;
  const supabase = await createClient();
  const uid = await userId(supabase);
  if (!uid) return;

  const closed = stage === "lost" || stage === "won";
  await supabase
    .from("leads")
    .update({ stage, closed_at: closed ? new Date().toISOString() : null, closed_reason: closed ? stage : null })
    .eq("id", leadId);
  await supabase.from("activities").insert({
    lead_id: leadId,
    actor: uid,
    type: "status_change",
    summary: `Stage changed to ${stage.replace(/_/g, " ")}`,
    source: "typed",
    to_stage: stage,
  });
  revalidatePath(`/leads/${leadId}`);
}

export async function reassignLead(leadId: string, formData: FormData) {
  const assignedTo = String(formData.get("assigned_to") ?? "") || null;
  const supabase = await createClient();
  await supabase.from("leads").update({ assigned_to: assignedTo }).eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

/** Move a lead to another list (Influencer management, Partnership calls). */
export async function changeCategory(leadId: string, formData: FormData) {
  const category = String(formData.get("category") ?? "");
  if (!category) return;
  const supabase = await createClient();
  await supabase.from("leads").update({ category }).eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

/** Mark or unmark "deck / details sent" by hand (e.g. sent by email later). */
export async function setDeckSent(leadId: string, sent: boolean) {
  const supabase = await createClient();
  await supabase
    .from("leads")
    .update({ details_sent_at: sent ? new Date().toISOString() : null })
    .eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

export async function completeReminder(leadId: string, reminderId: string) {
  const supabase = await createClient();
  await supabase
    .from("reminders")
    .update({ status: "done", completed_at: new Date().toISOString(), resolution_note: "Cleared by hand" })
    .eq("id", reminderId);
  revalidatePath(`/leads/${leadId}`);
}

export async function deleteNote(leadId: string, activityId: string) {
  const supabase = await createClient();
  await supabase.from("activities").delete().eq("id", activityId).neq("type", "call");
  revalidatePath(`/leads/${leadId}`);
}

const LOSS_KEYS = ["has_system", "too_small", "budget", "not_now", "agency", "wrong_person", "other"];
const REVIEW_KEYS = ["fit", "not_fit", "no_show"];

/** Why a lost lead was lost (fill in or correct it later). */
export async function setLossReason(leadId: string, formData: FormData) {
  const v = String(formData.get("loss_reason") ?? "");
  const supabase = await createClient();
  await supabase.from("leads").update({ loss_reason: LOSS_KEYS.includes(v) ? v : null }).eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

/** Founders set how the review went: fit, not fit or no-show. */
export async function setReviewOutcome(leadId: string, formData: FormData) {
  const v = String(formData.get("review_outcome") ?? "");
  const supabase = await createClient();
  const uid = await userId(supabase);
  if (!uid) return;
  const { data: me } = await supabase.from("profiles").select("role").eq("id", uid).maybeSingle();
  if (me?.role !== "founder") return;
  const outcome = REVIEW_KEYS.includes(v) ? v : null;
  await supabase.from("leads").update({ review_outcome: outcome, review_outcome_at: outcome ? new Date().toISOString() : null }).eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

/** Did the prospect hear the price (and still book)? */
export async function setPriceHeard(leadId: string, formData: FormData) {
  const v = String(formData.get("price_heard") ?? "");
  const supabase = await createClient();
  await supabase.from("leads").update({ price_heard: v === "yes" ? true : v === "no" ? false : null }).eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

export async function setTeamSize(leadId: string, formData: FormData) {
  const n = parseInt(String(formData.get("team_size") ?? ""), 10);
  const supabase = await createClient();
  await supabase.from("leads").update({ team_size: Number.isFinite(n) && n > 0 ? n : null }).eq("id", leadId);
  revalidatePath(`/leads/${leadId}`);
}

const JUNK_KEYS = ["wrong_number", "do_not_call", "lost", "unreachable", "bad_phone", "duplicate", "not_a_fit", "other"];

/** Founders move a lead to junk (out of every normal view, still in KPIs) or restore it. */
export async function setJunk(leadId: string, junk: boolean, formData: FormData) {
  const v = String(formData.get("junk_reason") ?? "other");
  const supabase = await createClient();
  await supabase.rpc("set_lead_junk", { p_lead: leadId, p_junk: junk, p_reason: JUNK_KEYS.includes(v) ? v : "other" });
  revalidatePath(`/leads/${leadId}`);
  revalidatePath("/leads");
}

/** Pitch this lead again on a date (IST, 11:00), or clear it. */
export async function setRevisit(leadId: string, formData: FormData) {
  const date = String(formData.get("revisit_date") ?? "");
  const note = String(formData.get("revisit_note") ?? "").trim();
  const clear = formData.get("clear") === "1";
  const supabase = await createClient();
  if (clear || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    await supabase.from("leads").update({ revisit_at: null, revisit_note: null }).eq("id", leadId);
  } else {
    const { data: lead } = await supabase.from("leads").select("junk_at").eq("id", leadId).maybeSingle();
    if (lead?.junk_at) await supabase.rpc("set_lead_junk", { p_lead: leadId, p_junk: false, p_reason: "other" });
    await supabase.from("leads").update({ revisit_at: `${date}T11:00:00+05:30`, revisit_note: note || null }).eq("id", leadId);
  }
  revalidatePath(`/leads/${leadId}`);
}
