import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";

/** Take control of the radio. Body: { force? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/control">) {
  return handle(req, async (p) => {
    const body = await readJson(req);
    return (await runtime()).api.takeControl(p, (await ctx.params).id, body.force === true);
  });
}

/** Give control back. */
export async function DELETE(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/control">) {
  return handle(req, async (p) => {
    await (await runtime()).api.releaseControl(p, (await ctx.params).id);
    return { ok: true };
  });
}
