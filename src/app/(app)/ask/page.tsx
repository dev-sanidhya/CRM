import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUserAndProfile } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { JasChat } from "@/components/jas/JasChat";

const CALLER_SUGGESTIONS = [
  "Who should I call first?",
  "Which of my leads are slipping?",
  "They said they already have a CRM. What do I say?",
  "How do I open a call with a clinic?",
];
const FOUNDER_SUGGESTIONS = [
  "What are we losing right now?",
  "Show the pipeline flowchart",
  "How did today go?",
  "Who should we pitch again?",
];

export default async function AskJasPage({ searchParams }: { searchParams: Promise<{ lead?: string }> }) {
  const [{ profile }, { lead: leadId }] = await Promise.all([getCurrentUserAndProfile(), searchParams]);
  if (!profile) redirect("/login");
  const isFounder = profile.role === "founder";

  let lead: { id: string; name: string } | null = null;
  if (leadId && /^[0-9a-f-]{36}$/i.test(leadId)) {
    const supabase = await createClient();
    const { data } = await supabase.from("leads").select("id, business_name").eq("id", leadId).maybeSingle();
    if (data) lead = { id: data.id, name: data.business_name };
  }

  return (
    <div>
      <div className="mx-auto mb-4 flex max-w-2xl items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Ask Jas</h1>
          <p className="text-sm text-muted">Quick help on any lead. Jas reads the CRM; you still log calls as usual.</p>
        </div>
        {isFounder && (
          <Link href="/jas" className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-muted hover:border-ink hover:text-ink">
            Memory
          </Link>
        )}
      </div>
      <JasChat name={profile.name} suggestions={isFounder ? FOUNDER_SUGGESTIONS : CALLER_SUGGESTIONS} lead={lead} />
    </div>
  );
}
