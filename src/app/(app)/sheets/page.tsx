import { redirect } from "next/navigation";
import { getCurrentUserAndProfile } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import { SheetImportRow } from "@/components/SheetImportRow";
import { PullForm } from "./PullForm";
import { ListManager } from "@/components/ListManager";
import { getCategories, resolveCategory } from "@/lib/categories";

export default async function SheetsPage() {
  const [{ user, profile }, categories] = await Promise.all([getCurrentUserAndProfile(), getCategories()]);
  if (!user) redirect("/login");
  const category = await resolveCategory(undefined, categories);
  const catLabel: Record<string, string> = Object.fromEntries(categories.map((c) => [c.key, c.label]));

  const supabase = await createClient();
  const [{ data: imports }, { data: countRows }] = await Promise.all([
    supabase
      .from("sheet_imports")
      .select("id, sheet_url, imported_at, row_count, new_lead_count, updated_lead_count, imported_by, category, sheet_layouts:layout_id(label)")
      .order("imported_at", { ascending: false })
      .limit(50),
    supabase.rpc("get_import_lead_counts"),
  ]);

  let listCounts: Record<string, number> = {};
  if (profile?.role === "founder") {
    const results = await Promise.all(
      categories.map((c) => supabase.from("leads").select("id", { count: "exact", head: true }).eq("category", c.key)),
    );
    listCounts = Object.fromEntries(categories.map((c, i) => [c.key, results[i].count ?? 0]));
  }

  const counts = new Map<string, number>(((countRows as { import_id: string; n: number }[]) ?? []).map((r) => [r.import_id, Number(r.n)]));
  const isFounder = profile?.role === "founder";

  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="text-2xl font-semibold tracking-tight text-ink">Import leads</h1>
      <p className="mb-5 mt-1 max-w-prose text-sm text-muted">
        Paste a Google Sheet link or drop a spreadsheet. Any column layout works. Leads are matched by phone number, so
        importing the same lead twice updates it instead of making a copy. New leads show up on Today under Not called yet.
      </p>

      <PullForm categories={categories} defaultCategory={category === "all" ? "" : category} canAddList={isFounder} />

      {isFounder && <ListManager lists={categories.map((c) => ({ ...c, leads: listCounts[c.key] ?? 0 }))} />}

      {imports && imports.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-2 text-[15px] font-semibold text-ink">{isFounder ? "All imports" : "Imports"}</h2>
          <ul className="overflow-hidden rounded-2xl border border-line bg-surface">
            {imports.map((imp) => (
              <SheetImportRow
                key={imp.id}
                id={imp.id}
                sheetUrl={imp.sheet_url}
                importedAt={imp.imported_at}
                layoutLabel={`${catLabel[imp.category ?? ""] ?? "No list"}, ${(imp.sheet_layouts as unknown as { label: string } | null)?.label ?? "unknown layout"}`}
                newCount={imp.new_lead_count}
                updatedCount={imp.updated_lead_count}
                currentCount={counts.get(imp.id) ?? 0}
                canDelete={isFounder || imp.imported_by === user.id}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
