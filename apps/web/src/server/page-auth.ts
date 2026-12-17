// Sign-in checks for server-rendered pages.

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE } from "./auth";
import type { Principal } from "./control-api";
import { runtime } from "./runtime";

/** The signed-in user, or a redirect to the sign-in page. */
export async function requireSignIn(): Promise<Principal> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const p = await (await runtime()).auth.resolve(token);
  if (!p) redirect("/login");
  return p;
}
