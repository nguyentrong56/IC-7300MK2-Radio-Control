import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

/** Requests waiting for a licensed operator. ?all=1 for recent ones in any status. */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/approvals">) {
  return handle(req, async (p) => {
    const { api } = await runtime();
    const id = (await ctx.params).id;
    return req.nextUrl.searchParams.get("all") ? api.approvalHistory(id, p.user) : api.pendingFor(id, p.user);
  });
}
