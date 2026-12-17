import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { open, readJson, isSecure } from "@/server/http";
import { sessionCookie } from "@/server/auth";

/** First run only: creates the admin account and signs it in. Body: { username, name, callsign, password, licensed? } */
export async function POST(req: NextRequest) {
  return open(req, async () => {
    const body = await readJson(req);
    const { user, token } = await (await runtime()).auth.setup(body as never, req.headers.get("user-agent") ?? "");
    const res = Response.json({ user });
    res.headers.append("Set-Cookie", sessionCookie(token, isSecure(req)));
    return res;
  });
}
