import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, newSession, SESSION_COOKIE } from "@/server/http";

/** Starts (or continues) a browser session. Until Milestone 4 there is no sign-in. */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const { api } = runtime();
    const existing = req.cookies.get(SESSION_COOKIE)?.value;
    const session = existing && /^[0-9a-f-]{36}$/.test(existing) ? existing : newSession();
    const res = Response.json({ holder_id: api.holderId(session), user: api.user });
    if (session !== existing) {
      res.headers.append("Set-Cookie", `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
    }
    return res;
  });
}
