// Helpers shared by the route handlers.

import type { NextRequest } from "next/server";
import { SESSION_COOKIE } from "./auth";
import { ControlApiError, type Principal } from "./control-api";
import { DeviceManagerError } from "./device-manager";
import { runtime } from "./runtime";

export { SESSION_COOKIE };

/** The signed-in user, or a 401. */
export async function principal(req: NextRequest): Promise<Principal> {
  const { auth } = await runtime();
  const p = await auth.resolve(req.cookies.get(SESSION_COOKIE)?.value);
  if (!p) throw new ControlApiError(401, "Sign in first.");
  return p;
}

/** Was the request made over HTTPS (directly or behind a proxy)? */
export function isSecure(req: NextRequest): boolean {
  return req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
}

export function clientAddress(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";
}

/**
 * Refuses requests that change something when a browser says they come
 * from another site (CSRF). Scripts send no Origin and are not affected;
 * they still need a session.
 */
export function checkOrigin(req: NextRequest) {
  if (req.method === "GET" || req.method === "HEAD") return;
  const origin = req.headers.get("origin");
  if (!origin) return;
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  let ok = false;
  try {
    ok = new URL(origin).host === host;
  } catch {
    ok = false;
  }
  if (!ok) throw new ControlApiError(403, "Cross-site request refused.");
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

/**
 * Runs a handler for a signed-in user and turns known errors into JSON
 * responses. Use `open` for the few routes that work signed out.
 */
export async function handle(req: NextRequest, fn: (p: Principal) => Promise<unknown>): Promise<Response> {
  return respond(async () => {
    checkOrigin(req);
    return fn(await principal(req));
  });
}

export async function open(req: NextRequest, fn: () => Promise<unknown>): Promise<Response> {
  return respond(async () => {
    checkOrigin(req);
    return fn();
  });
}

async function respond(fn: () => Promise<unknown>): Promise<Response> {
  try {
    const out = await fn();
    if (out instanceof Response) return out;
    return Response.json(out ?? { ok: true });
  } catch (e) {
    if (ControlApiError.is(e)) return Response.json({ error: e.message }, { status: e.status });
    if (DeviceManagerError.is(e))
      return Response.json({ error: e.message }, { status: { NOT_FOUND: 404, INVALID_ARGUMENT: 400, UNAVAILABLE: 503 }[e.code] });
    console.error(e);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
