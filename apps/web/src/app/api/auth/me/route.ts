import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, open } from "@/server/http";
import { SESSION_COOKIE } from "@/server/auth";

/** Who is signed in: { user, holder_id }, or 401. ?setup=1 also answers whether the first account is still to be made. */
export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get("setup")) {
    return open(req, async () => {
      const { auth } = await runtime();
      const p = await auth.resolve(req.cookies.get(SESSION_COOKIE)?.value);
      return { needs_setup: await auth.needsSetup(), signed_in: !!p };
    });
  }
  return handle(req, async (p) => ({ user: p.user, holder_id: (await runtime()).api.holderId(p.session) }));
}
