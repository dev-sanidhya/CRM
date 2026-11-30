"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { deleteList } from "@/app/(app)/sheets/actions";

type List = { key: string; label: string; leads: number };

/** Founders only: every list with its lead count, and a delete that never loses leads. */
export function ListManager({ lists }: { lists: List[] }) {
  const router = useRouter();
  const [open, setOpen] = useState<string | null>(null);
  const [moveTo, setMoveTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function remove(l: List) {
    setBusy(true);
    setError("");
    const res = await deleteList(l.key, l.leads > 0 ? moveTo : null);
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setOpen(null);
    router.refresh();
  }

  return (
    <section className="mt-8">
      <h2 className="mb-2 text-[15px] font-semibold text-ink">Lists</h2>
      <ul className="overflow-hidden rounded-2xl border border-line bg-surface">
        {lists.map((l) => {
          const others = lists.filter((o) => o.key !== l.key);
          const isOpen = open === l.key;
          return (
            <li key={l.key} className="border-b border-line px-4 py-3 last:border-b-0">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">{l.label}</p>
                  <p className="text-xs text-muted">
                    {l.leads} lead{l.leads === 1 ? "" : "s"}
                  </p>
                </div>
                {lists.length > 1 && !isOpen && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(l.key);
                      setMoveTo(others[0]?.key ?? "");
                      setError("");
                    }}
                    className="text-xs text-faint hover:text-lost"
                  >
                    Delete
                  </button>
                )}
              </div>
              {isOpen && (
                <div className="mt-3 rounded-xl bg-lost-soft px-3 py-3 text-sm text-lost">
                  {l.leads > 0 ? (
                    <label className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <span>
                        Move its {l.leads} lead{l.leads === 1 ? "" : "s"} to
                      </span>
                      <select
                        value={moveTo}
                        onChange={(e) => setMoveTo(e.target.value)}
                        className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm text-ink"
                      >
                        {others.map((o) => (
                          <option key={o.key} value={o.key}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      <span>and delete the list?</span>
                    </label>
                  ) : (
                    <p>Delete &quot;{l.label}&quot;? It has no leads.</p>
                  )}
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => remove(l)}
                      className="rounded-lg bg-lost px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                    >
                      {busy ? "Deleting..." : "Delete list"}
                    </button>
                    <button type="button" onClick={() => setOpen(null)} className="rounded-lg px-3 py-1.5 text-xs text-ink">
                      Keep
                    </button>
                  </div>
                  {error && <p className="mt-2 text-xs">{error}</p>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
