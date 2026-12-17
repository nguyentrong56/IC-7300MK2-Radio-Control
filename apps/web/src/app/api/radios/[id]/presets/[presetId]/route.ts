import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

export async function DELETE(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/presets/[presetId]">) {
  return handle(req, async (p) => {
    const { id, presetId } = await ctx.params;
    await (await runtime()).api.deletePreset(p, id, presetId);
    return { ok: true };
  });
}
