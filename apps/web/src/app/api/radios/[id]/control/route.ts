import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson, sessionOf } from "@/server/http";

/** Take control of the radio. Body: { force? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/control">) {
  return handle(async () => {
    const body = await readJson(req);
    return runtime().api.takeControl((await ctx.params).id, sessionOf(req), body.force === true);
  });
}

/** Give control back. */
export async function DELETE(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/control">) {
  return handle(async () => {
    await runtime().api.releaseControl((await ctx.params).id, sessionOf(req));
    return { ok: true };
  });
}
