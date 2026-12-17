import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

/** Everything a client needs to draw the radio: device, capabilities, state, lease, presets, recent activity. */
export async function GET(_req: NextRequest, ctx: RouteContext<"/api/radios/[id]">) {
  return handle(async () => runtime().api.snapshot((await ctx.params).id));
}
