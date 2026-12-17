import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";

/** Change your own password. Body: { current, password }. Signs out your other sessions. */
export async function POST(req: NextRequest) {
  return handle(req, async (p) => {
    const body = await readJson(req);
    await (await runtime()).auth.changePassword(p, body.current, body.password);
    return { ok: true };
  });
}
