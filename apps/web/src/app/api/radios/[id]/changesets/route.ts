import type { NextRequest } from "next/server";
import type { Values } from "@/lib/types";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";

/** Body: { changes, expected_version, reason?, confirm?, dry_run? } */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/changesets">) {
  return handle(req, async (p) => {
    const body = await readJson(req);
    return (await runtime()).api.change(p, {
      device_id: (await ctx.params).id,
      changes: body.changes as Values,
      expected_version: body.expected_version as number,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      confirm: body.confirm === true,
      dry_run: body.dry_run === true,
    });
  });
}
