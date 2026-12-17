import type { NextRequest } from "next/server";
import type { Values } from "@/lib/types";
import { runtime } from "@/server/runtime";
import { handle, readJson, sessionOf } from "@/server/http";

/** Body: { changes, expected_version, reason?, confirm?, dry_run? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/changesets">) {
  return handle(async () => {
    const body = await readJson(req);
    return runtime().api.change({
      device_id: (await ctx.params).id,
      session: sessionOf(req),
      changes: body.changes as Values,
      expected_version: body.expected_version as number,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      confirm: body.confirm === true,
      dry_run: body.dry_run === true,
    });
  });
}
