import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";
import type { PresetGroup } from "@/server/control-api";

export async function GET(req: NextRequest) {
  return handle(req, async () => (await runtime()).api.listPresets());
}

/** Save the radio's current settings as a preset. Body: { name, groups: ["tuning","mode","receive","transmit"] } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/presets">) {
  return handle(req, async (p) => {
    const body = await readJson(req);
    return (await runtime()).api.savePreset(p, (await ctx.params).id, body.name as string, body.groups as PresetGroup[]);
  });
}
