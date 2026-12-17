import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

/** The audit log, newest first. ?limit=50&before=<ISO time>&actor=<user id> */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/audit">) {
  return handle(req, async () => {
    const q = req.nextUrl.searchParams;
    return (await runtime()).api.listAudit((await ctx.params).id, {
      limit: Number(q.get("limit")) || 50,
      before: q.get("before") || undefined,
      actorId: q.get("actor") || undefined,
    });
  });
}
