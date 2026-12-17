import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson, sessionOf } from "@/server/http";

/** Body: { action, args?, confirm?, reason? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/actions">) {
  return handle(async () => {
    const body = await readJson(req);
    return runtime().api.action({
      device_id: (await ctx.params).id,
      session: sessionOf(req),
      action: body.action as string,
      args: body.args && typeof body.args === "object" ? (body.args as Record<string, unknown>) : undefined,
      confirm: body.confirm === true,
      reason: typeof body.reason === "string" ? body.reason : undefined,
    });
  });
}
