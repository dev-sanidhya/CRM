"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type File = { id: string; name: string; mime: string };
type Message = { id: string; role: "user" | "assistant"; text: string; at: string; files: File[] };
type History = { messages: Message[]; pending: boolean; error: string | null };

const URL_RE = /(https?:\/\/[^\s)]+)/g;

function Text({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <a key={i} href={p} target="_blank" rel="noreferrer" className="break-all underline underline-offset-2">
            {p.replace(/^https?:\/\/(www\.)?/, "").slice(0, 48)}
          </a>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

async function fetchHistory() {
  const res = await fetch("/api/jas", { cache: "no-store" }).catch(() => null);
  if (!res) return { ok: false, data: null, offline: true };
  const data = (await res.json().catch(() => null)) as (History & { error?: string }) | null;
  return { ok: res.ok, data };
}

export function JasChat({
  name,
  suggestions,
  lead,
}: {
  name: string;
  suggestions: string[];
  lead: { id: string; name: string } | null;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [leadCtx, setLeadCtx] = useState(lead);
  const bottom = useRef<HTMLDivElement>(null);
  const autoAsked = useRef(false);

  const apply = useCallback((r: { ok: boolean; data: (History & { error?: string }) | null; offline?: boolean }) => {
    setLoaded(true);
    if (r.offline) return setError("Can't reach Jas right now. Check your internet.");
    if (!r.ok || !r.data?.messages) return setError(r.data?.error ?? "Jas is waking up. Try again in a minute.");
    setMessages(r.data.messages);
    setPending(r.data.pending);
    if (r.data.error) setError(r.data.error);
  }, []);
  const load = useCallback(() => fetchHistory().then(apply), [apply]);

  const send = useCallback(
    async (text: string, leadId?: string) => {
      const t = text.trim();
      if (!t || pending) return;
      setError(null);
      setDraft("");
      setPending(true);
      setMessages((m) => [...m, { id: `tmp-${Date.now()}`, role: "user", text: t, at: new Date().toISOString(), files: [] }]);
      const res = await fetch("/api/jas", { method: "POST", body: JSON.stringify({ text: t, leadId }) }).catch(() => null);
      if (!res || !res.ok) {
        const data = res ? await res.json().catch(() => null) : null;
        setPending(false);
        setError(res?.status === 409 ? "Jas is still answering your last question." : data?.error ?? "Couldn't send. Try again.");
        return;
      }
      load();
    },
    [pending, load],
  );

  // First load, and the one-tap "Ask Jas about this lead" from a lead page.
  useEffect(() => {
    let alive = true;
    fetchHistory().then((r) => alive && apply(r));
    return () => {
      alive = false;
    };
  }, [apply]);
  useEffect(() => {
    if (!loaded || !lead || autoAsked.current || pending) return;
    autoAsked.current = true;
    send(`Brief me on ${lead.name}: what has happened, and what should I do or say next?`, lead.id);
  }, [loaded, lead, pending, send]);

  // While Jas is thinking, check every 2 seconds.
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [pending, load]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages, pending]);

  return (
    <div className="mx-auto flex max-w-2xl flex-col">
      <div className="space-y-3 pb-64 md:pb-48">
        {loaded && messages.length === 0 && !pending && (
          <div className="rounded-2xl border border-line bg-surface p-5 text-sm text-muted">
            <p className="text-[15px] font-semibold text-ink">Hi {name}, ask me anything about your leads.</p>
            <p className="mt-1">What happened with a lead, what to say on the call, how to answer an objection, who to call first, or quick research on a company.</p>
          </div>
        )}
        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="flex justify-end">
              <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-[15px] text-white">{m.text}</p>
            </div>
          ) : (
            <div key={m.id} className="flex">
              <div className="max-w-[92%] space-y-2">
                <div className="whitespace-pre-wrap rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3 text-[15px] leading-relaxed text-ink">
                  <Text text={m.text} />
                </div>
                {m.files.map((f) =>
                  f.mime.startsWith("image/") ? (
                    <a key={f.id} href={`/api/jas/file/${f.id}`} target="_blank" rel="noreferrer" className="block">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={`/api/jas/file/${f.id}`} alt={f.name} className="w-full max-w-md rounded-2xl border border-line" />
                    </a>
                  ) : (
                    <a key={f.id} href={`/api/jas/file/${f.id}`} className="inline-block rounded-xl border border-line bg-surface px-3 py-2 text-sm font-medium text-ink hover:border-ink">
                      Download {f.name}
                    </a>
                  ),
                )}
              </div>
            </div>
          ),
        )}
        {pending && (
          <div className="flex">
            <p className="flex items-center gap-1.5 rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3 text-sm text-muted">
              Jas is thinking
              <span className="flex gap-0.5">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted" style={{ animationDelay: `${i * 150}ms` }} />
                ))}
              </span>
            </p>
          </div>
        )}
        {error && <p className="rounded-xl border border-lost/30 bg-lost-soft px-4 py-2.5 text-sm text-lost">{error}</p>}
        <div ref={bottom} />
      </div>

      <div className="fixed inset-x-0 bottom-16 z-20 border-t border-line bg-canvas/95 px-4 pb-3 pt-2 backdrop-blur md:bottom-0 md:left-56">
        <div className="mx-auto max-w-2xl">
          {!pending && (
            <div className="-mx-1 mb-2 flex gap-1.5 overflow-x-auto px-1">
              {suggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => send(s)}
                  className="shrink-0 rounded-full border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:border-ink"
                >
                  {s}
                </button>
              ))}
            </div>
          )}
          {leadCtx && (
            <p className="mb-1.5 flex items-center gap-2 text-xs text-muted">
              About {leadCtx.name}
              <button type="button" onClick={() => setLeadCtx(null)} className="text-faint hover:text-ink" aria-label="Stop asking about this lead">
                ✕
              </button>
            </p>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send(draft, leadCtx?.id);
            }}
            className="flex items-end gap-2"
          >
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send(draft, leadCtx?.id);
                }
              }}
              rows={1}
              placeholder={pending ? "Jas is answering..." : "Ask Jas about any lead"}
              disabled={pending}
              className="max-h-32 min-h-[44px] flex-1 resize-none rounded-2xl border border-line bg-surface px-4 py-2.5 text-[15px] text-ink placeholder:text-faint focus:border-ink focus:outline-none disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={pending || !draft.trim()}
              className="h-11 shrink-0 rounded-2xl bg-ink px-4 text-sm font-semibold text-white disabled:opacity-40"
            >
              Send
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
