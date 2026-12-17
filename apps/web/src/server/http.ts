// Helpers shared by the route handlers.

import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { ControlApiError } from "./control-api";
import { DeviceManagerError } from "./device-manager";

export const SESSION_COOKIE = "rc_session";

/** The browser session id from its cookie. POST /api/session creates it. */
export function sessionOf(req: NextRequest): string {
  const s = req.cookies.get(SESSION_COOKIE)?.value;
  if (!s || !/^[0-9a-f-]{36}$/.test(s)) throw new ControlApiError(401, "No session. Reload the page.");
  return s;
}

export function newSession() {
  return randomUUID();
}

export async function readJson(req: NextRequest): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new ControlApiError(400, "Send a JSON object.");
  }
}

/** Runs a handler and turns known errors into JSON responses. */
export async function handle(fn: () => Promise<unknown>): Promise<Response> {
  try {
    const out = await fn();
    if (out instanceof Response) return out;
    return Response.json(out ?? { ok: true });
  } catch (e) {
    if (e instanceof ControlApiError) return Response.json({ error: e.message }, { status: e.status });
    if (e instanceof DeviceManagerError)
      return Response.json({ error: e.message }, { status: { NOT_FOUND: 404, INVALID_ARGUMENT: 400, UNAVAILABLE: 503 }[e.code] });
    console.error(e);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
