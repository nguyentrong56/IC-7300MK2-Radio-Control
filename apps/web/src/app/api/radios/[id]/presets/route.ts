import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";
import type { PresetGroup } from "@/server/control-api";

export async function GET() {
  return handle(async () => runtime().api.listPresets());
}

/** Save the radio's current settings as a preset. Body: { name, groups: ["tuning","mode","receive","transmit"] } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/presets">) {
  return handle(async () => {
    const body = await readJson(req);
    return runtime().api.savePreset((await ctx.params).id, body.name as string, body.groups as PresetGroup[]);
  });
}
