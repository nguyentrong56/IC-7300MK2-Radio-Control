import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

export async function DELETE(_req: NextRequest, ctx: RouteContext<"/api/radios/[id]/presets/[presetId]">) {
  return handle(async () => {
    const { id, presetId } = await ctx.params;
    runtime().api.deletePreset(id, presetId);
    return { ok: true };
  });
}
