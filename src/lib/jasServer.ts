import { createClient } from "@/lib/supabase/server";

// The Jas bot. Its address is public; access is checked with the person's own CRM session.
const BOT_URL = process.env.BOT_URL ?? "https://aperture-crm-bot.onrender.com";

/** Calls the Jas bot from the CRM server with the signed-in person's session. */
export async function botFetch(path: string, init: RequestInit = {}) {
  const supabase = await createClient();
  const { data } = await supabase.auth.getSession();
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
