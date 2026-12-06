import { NextResponse, type NextRequest } from "next/server";
import { botFetch } from "@/lib/jasServer";

/** A picture or file Jas sent in this person's chat. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return NextResponse.json({ error: "Bad id" }, { status: 400 });
  const res = await botFetch(`/crm/file/${id}`);
  if (!res) return NextResponse.json({ error: "Please sign in again." }, { status: 401 });
  return new NextResponse(res.body, {
    status: res.status,
    headers: {
      "content-type": res.headers.get("content-type") ?? "application/octet-stream",
      "content-disposition": res.headers.get("content-disposition") ?? "inline",
      "cache-control": "private, max-age=86400",
    },
  });
}
