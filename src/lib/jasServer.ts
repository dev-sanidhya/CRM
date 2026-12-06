import { createClient } from "@/lib/supabase/server";

// The Jas bot. Its address is public; access is checked with the person's own CRM session.
const BOT_URL = process.env.BOT_URL ?? "https://aperture-crm-bot.onrender.com";

/** Calls the Jas bot from the CRM server with the signed-in person's session. */
export async function botFetch(path: string, init: RequestInit = {}) {
  const supabase = await createClient();
  // Use a fresh access token: the stored one may have expired since the page loaded.
  let { data } = await supabase.auth.getSession();
  if (!data.session || (data.session.expires_at ?? 0) * 1000 < Date.now() + 60_000) {
    ({ data } = await supabase.auth.refreshSession());
  }
  const token = data.session?.access_token;
  if (!token) return null;
  try {
    return await fetch(`${BOT_URL}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}`, "content-type": "application/json" },
      cache: "no-store",
    });
  } catch {
    return new Response(JSON.stringify({ error: "Jas is waking up. Try again in a minute." }), { status: 503 });
  }
}
