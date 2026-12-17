import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { ControlApiError } from "@/server/control-api";
import { handle, readJson } from "@/server/http";

/** Decide a request. Body: { decision: "approve" | "reject", note? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/approvals/[approvalId]">) {
  return handle(req, async (p) => {
    const { id, approvalId } = await ctx.params;
    const { api, store } = await runtime();
    const a = await store.getApproval(approvalId);
    if (!a || a.device_id !== id) throw new ControlApiError(404, "No such request.");
    const body = await readJson(req);
    return api.decide(p, approvalId, body.decision as "approve" | "reject", body.note as string | undefined);
  });
}

/** Withdraw your own request. */
export async function DELETE(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/approvals/[approvalId]">) {
  return handle(req, async (p) => {
    const { id, approvalId } = await ctx.params;
    const { api, store } = await runtime();
    const a = await store.getApproval(approvalId);
    if (!a || a.device_id !== id) throw new ControlApiError(404, "No such request.");
    return api.cancel(p, approvalId);
  });
}
