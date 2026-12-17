import type { NextRequest } from "next/server";
import { runtime } from "@/server/runtime";
import { handle, readJson } from "@/server/http";

/** Admins: all accounts, and recent account changes. */
export async function GET(req: NextRequest) {
  return handle(req, async (p) => {
    const { accounts } = await runtime();
    return { users: await accounts.list(p), log: await accounts.recent(p) };
  });
}

/** Admins: add an account. Body: { username, name, callsign, role, licensed, password } */
export async function POST(req: NextRequest) {
  return handle(req, async (p) => (await runtime()).accounts.create(p, await readJson(req)));
}
