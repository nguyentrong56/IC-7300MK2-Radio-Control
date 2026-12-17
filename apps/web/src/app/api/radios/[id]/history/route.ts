import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";

/** Telemetry, state changes and alarms for the last ?hours= (default 1, at most 24 * 30). */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/history">) {
  return handle(req, async () => {
    const { store, recorder } = await runtime();
    const id = (await ctx.params).id;
    const hours = Math.min(Math.max(Number(req.nextUrl.searchParams.get("hours")) || 1, 0.05), 24 * 30);
    const since = new Date(Date.now() - hours * 3600_000);
    await recorder.flush();
    const [telemetry, changes, alarms] = await Promise.all([store.listTelemetry(id, since), store.listStateChanges(id, since), store.listAlarms(id, since)]);
    return { device_id: id, since: since.toISOString(), until: new Date().toISOString(), telemetry: thin(telemetry, 1500), changes, alarms };
  });
}

/** At most n samples, evenly spaced (long ranges would otherwise send tens of thousands). */
function thin<T>(rows: T[], n: number): T[] {
  if (rows.length <= n) return rows;
  const step = rows.length / n;
  return Array.from({ length: n }, (_, i) => rows[Math.floor(i * step)]);
}
