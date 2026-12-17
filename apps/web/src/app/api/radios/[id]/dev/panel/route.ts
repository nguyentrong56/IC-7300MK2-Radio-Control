import type { NextRequest } from "next/server";
import type { Values } from "@/lib/types";
import { runtime } from "@/server/runtime";
import { ControlApiError } from "@/server/control-api";
import { handle, readJson } from "@/server/http";

/**
 * Mock only: pretend someone used the radio's front panel. Lets you see the
 * UI follow changes it did not make. Body: { changes }
 */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/dev/panel">) {
  return handle(req, async () => {
    const { mock } = await runtime();
    if (!mock) throw new ControlApiError(404, "Only available with the mock device manager.");
    const radio = mock.get((await ctx.params).id);
    if (!radio) throw new ControlApiError(404, "No such radio.");
    const body = await readJson(req);
    const violations = radio.simulatePanel((body.changes ?? {}) as Values);
    return { ok: violations.length === 0, violations };
  });
}
