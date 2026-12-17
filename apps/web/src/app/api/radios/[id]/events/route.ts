import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle } from "@/server/http";
import type { Snapshot, User } from "@/server/control-api";

/**
 * Server-sent events: a snapshot first, then state changes, meters, alarms,
 * control changes, audit entries and preset updates as they happen.
 */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/radios/[id]/events">) {
  const { id } = await ctx.params;
  let user: User | undefined;
  let snapshot: Snapshot | undefined;
  const failed = await handle(req, async (p) => {
    user = p.user;
    snapshot = await (await runtime()).api.snapshot(id, user);
  });
  if (!user || !snapshot) return failed;
  const { api } = await runtime();

  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (type: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };
      send("snapshot", snapshot);
      const off = api.subscribe(id, user!, (e) => send(e.type, e));
      const keepAlive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch {
          cleanup();
        }
      }, 15000);
      cleanup = () => {
        off();
        clearInterval(keepAlive);
      };
      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
