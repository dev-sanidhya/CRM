import { NextResponse } from "next/server";
import { botFetch } from "@/lib/jasServer";

const pass = (res: Response) => new NextResponse(res.body, { status: res.status, headers: { "content-type": "application/json" } });

/** The signed-in person's chat with Jas. */
export async function GET() {
  const res = await botFetch("/crm/history");
  return res ? pass(res) : NextResponse.json({ error: "Please sign in again." }, { status: 401 });
}

/** Ask Jas something. The answer arrives in the history a little later. */
export async function POST(request: Request) {
  const input = (await request.json().catch(() => ({}))) as { text?: string; leadId?: string };
  const text = String(input.text ?? "").trim();
  if (!text) return NextResponse.json({ error: "Type a question" }, { status: 400 });
  const res = await botFetch("/crm/ask", { method: "POST", body: JSON.stringify({ text, leadId: input.leadId ?? null }) });
  return res ? pass(res) : NextResponse.json({ error: "Please sign in again." }, { status: 401 });
}
