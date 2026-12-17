import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";

/** Body: { expected_version, confirm? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/presets/[presetId]/recall">) {
  return handle(req, async (p) => {
    const { id, presetId } = await ctx.params;
    const body = await readJson(req);
    return (await runtime()).api.recallPreset(p, {
      device_id: id,
      preset_id: presetId,
      expected_version: body.expected_version as number,
      confirm: body.confirm === true,
    });
  });
}
