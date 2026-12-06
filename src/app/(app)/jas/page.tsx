import { redirect } from "next/navigation";
import { getCurrentUserAndProfile } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { formatWhen } from "@/lib/time";
import { editFact } from "./actions";

type Fact = { id: number; topic: string; fact: string; created_by: string | null; updated_at: string };

const TOPIC_LABEL: Record<string, string> = {
  preference: "Preferences", pricing: "Pricing", decision: "Decisions and rules", process: "How we work",
  people: "People", lead: "Leads", market: "Market", general: "Other",
};

export default async function JasMemoryPage() {
  const { profile } = await getCurrentUserAndProfile();
  if (profile?.role !== "founder") redirect("/today");

  const supabase = await createClient();
  const { data } = await supabase.rpc("list_memory_facts");
  const facts = (data ?? []) as Fact[];
  const byTopic = new Map<string, Fact[]>();
  for (const f of facts) byTopic.set(f.topic, [...(byTopic.get(f.topic) ?? []), f]);
  const used = facts.reduce((n, f) => n + f.fact.length, 0);

  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="text-2xl font-semibold tracking-tight text-ink">Jas memory</h1>
      <p className="mt-1 text-sm text-muted">
        Lasting facts you told Jas on Telegram. Jas reads these before every answer. To add one, tell Jas &ldquo;remember that ...&rdquo;.
        Edit or forget anything here.
      </p>
      <p className="mt-1 text-xs text-faint">
        {facts.length} fact{facts.length === 1 ? "" : "s"}, {Math.round((used / 6000) * 100)}% of the memory space used.
      </p>

      {facts.length === 0 ? (
        <div className="mt-6 rounded-2xl border border-line bg-surface p-10 text-center text-sm text-muted">
          Nothing yet. Tell Jas something like &ldquo;remember that we don&apos;t pitch agencies under 5 people&rdquo;.
        </div>
      ) : (
        <div className="mt-6 space-y-5">
          {[...byTopic].map(([topic, list]) => (
            <section key={topic}>
              <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-faint">{TOPIC_LABEL[topic] ?? topic}</h2>
              <ul className="space-y-2">
                {list.map((f) => (
                  <li key={f.id} className="rounded-2xl border border-line bg-surface p-3">
                    <form action={editFact.bind(null, f.id)} className="flex flex-col gap-2 sm:flex-row sm:items-start">
                      <textarea
                        name="fact"
                        defaultValue={f.fact}
                        rows={2}
                        className="min-h-[2.5rem] w-full flex-1 resize-y rounded-xl border border-transparent bg-transparent px-2 py-1 text-sm text-ink hover:border-line focus:border-ink focus:outline-none"
                      />
                      <div className="flex shrink-0 gap-2">
                        <button type="submit" className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink hover:border-ink">
                          Save
                        </button>
                        <button type="submit" name="forget" value="1" className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-lost hover:border-lost">
                          Forget
                        </button>
                      </div>
                    </form>
                    <p className="mt-1 px-2 text-xs text-faint">
                      {f.created_by ? `From ${f.created_by}, ` : ""}updated {formatWhen(f.updated_at)}
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
