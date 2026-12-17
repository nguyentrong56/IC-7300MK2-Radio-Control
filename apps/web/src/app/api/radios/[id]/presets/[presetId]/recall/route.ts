import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson, sessionOf } from "@/server/http";

/** Body: { expected_version, confirm? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/presets/[presetId]/recall">) {
  return handle(async () => {
    const { id, presetId } = await ctx.params;
    const body = await readJson(req);
    return runtime().api.recallPreset({
      device_id: id,
      preset_id: presetId,
      session: sessionOf(req),
      expected_version: body.expected_version as number,
      confirm: body.confirm === true,
    });
  });
}
