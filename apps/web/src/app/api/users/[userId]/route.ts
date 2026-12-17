import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";

/** Admins: change an account. Body: any of { name, callsign, role, licensed, disabled, password } */
export async function PATCH(req: NextRequest, ctx: RouteContext<"/api/users/[userId]">) {
  return handle(req, async (p) => (await runtime()).accounts.update(p, (await ctx.params).userId, await readJson(req)));
}
