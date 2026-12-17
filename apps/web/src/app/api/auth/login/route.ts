import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { clientAddress, isSecure, open, readJson } from "@/server/http";
import { sessionCookie } from "@/server/auth";

/** Body: { username, password }. Sets the session cookie. */
export async function POST(req: NextRequest) {
  return open(req, async () => {
    const body = await readJson(req);
    const { user, token } = await (await runtime()).auth.login(body.username, body.password, clientAddress(req), req.headers.get("user-agent") ?? "");
    const res = Response.json({ user });
    res.headers.append("Set-Cookie", sessionCookie(token, isSecure(req)));
    return res;
  });
}
