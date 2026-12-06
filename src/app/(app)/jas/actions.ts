"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";

/** Founders rewrite or forget something Jas remembers. */
export async function editFact(id: number, formData: FormData) {
  const forget = formData.get("forget") === "1";
  const fact = String(formData.get("fact") ?? "");
  const supabase = await createClient();
  await supabase.rpc("edit_memory_fact", { p_id: id, p_fact: forget ? null : fact, p_forget: forget });
  revalidatePath("/jas");
}
