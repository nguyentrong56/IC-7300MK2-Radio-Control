import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { isSecure, open } from "@/server/http";
import { clearedCookie, SESSION_COOKIE } from "@/server/auth";

/** Ends this session and gives back control of any radio it held. */
export async function POST(req: NextRequest) {
  return open(req, async () => {
    const token = req.cookies.get(SESSION_COOKIE)?.value;
    if (token) {
      const { auth, api } = await runtime();
      const devices = await api.listDevices().catch(() => []);
      await api.releaseAll(token, devices.map((d) => d.id));
      await auth.logout(token);
    }
    const res = Response.json({ ok: true });
    res.headers.append("Set-Cookie", clearedCookie(isSecure(req)));
    return res;
  });
}
