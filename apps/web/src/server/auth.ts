// Local accounts: password hashing, sessions and sign-in throttling.
//
// Passwords are hashed with scrypt (node:crypto). A session is a random
// token in an HttpOnly cookie; the database keeps only its SHA-256, so a
// leaked database does not let anyone sign in. Sessions slide: each use
// pushes the expiry out, up to SESSION_DAYS of inactivity.

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { Role } from "@/lib/types";
import { ControlApiError, type Principal } from "./control-api";
import type { Store, User } from "./db/store";

export const SESSION_COOKIE = "rc_session";
export const SESSION_DAYS = 30;
const TOUCH_EVERY_MS = 5 * 60 * 1000;
export const MIN_PASSWORD = 10;

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))));

const SCRYPT = { N: 16384, r: 8, p: 1 };

/** "scrypt$N$r$p$salt$hash" (base64url). */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw.normalize("NFKC"), salt, 32, { ...SCRYPT, maxmem: 64 * 1024 * 1024 });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scrypt(pw.normalize("NFKC"), Buffer.from(salt, "base64url"), want.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === want.length && timingSafeEqual(got, want);
}

// A hash to compare against when the user does not exist, so a wrong
// username takes as long as a wrong password.
let decoy: Promise<string> | null = null;

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// ------------------------------------------------------------------ checks

export function checkPassword(pw: unknown): string {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD) throw new ControlApiError(400, `Use a password of at least ${MIN_PASSWORD} characters.`);
  if (pw.length > 200) throw new ControlApiError(400, "That password is too long.");
  return pw;
}

export function checkUsername(u: unknown): string {
  const s = typeof u === "string" ? u.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/.test(s)) throw new ControlApiError(400, "Usernames are 2–32 letters, digits, dots, dashes or underscores.");
  return s;
}

export function checkName(n: unknown): string {
  const s = typeof n === "string" ? n.trim() : "";
  if (!s || s.length > 60) throw new ControlApiError(400, "Give a name of up to 60 characters.");
  return s;
}

export function checkCallsign(c: unknown): string {
  const s = typeof c === "string" ? c.trim().toUpperCase() : "";
  if (s && !/^[A-Z0-9/]{3,12}$/.test(s)) throw new ControlApiError(400, "That does not look like a callsign.");
  return s;
}

export function checkRole(r: unknown): Role {
  if (r !== "viewer" && r !== "operator" && r !== "admin") throw new ControlApiError(400, "role must be viewer, operator or admin.");
  return r;
}

// ------------------------------------------------------------------ throttle

/** Failed sign-ins per username and per address: 5 in 10 minutes, then a wait. */
class Throttle {
  private fails = new Map<string, number[]>();
  private readonly windowMs = 10 * 60 * 1000;
  private readonly max = 5;

  check(keys: string[]) {
    const now = Date.now();
    for (const k of keys) {
      const recent = (this.fails.get(k) ?? []).filter((t) => now - t < this.windowMs);
      this.fails.set(k, recent);
      if (recent.length >= this.max) {
        const wait = Math.ceil((recent[0] + this.windowMs - now) / 60000);
        throw new ControlApiError(429, `Too many failed sign-ins. Try again in ${wait} minute${wait === 1 ? "" : "s"}.`);
      }
    }
  }

  fail(keys: string[]) {
    for (const k of keys) this.fails.set(k, [...(this.fails.get(k) ?? []), Date.now()]);
  }

  clear(keys: string[]) {
    for (const k of keys) this.fails.delete(k);
  }
}

// ------------------------------------------------------------------ auth

export class Auth {
  private throttle = new Throttle();

  constructor(private readonly store: Store) {}

  /** True until the first account exists: the sign-in page then offers to create the admin. */
  async needsSetup(): Promise<boolean> {
    return (await this.store.countUsers()) === 0;
  }

  /** Creates the first admin. Fails once any account exists. */
  async setup(input: { username: unknown; name: unknown; callsign: unknown; password: unknown; licensed?: unknown }, userAgent: string) {
    const username = checkUsername(input.username);
    const name = checkName(input.name);
    const callsign = checkCallsign(input.callsign);
    const password_hash = await hashPassword(checkPassword(input.password));
    const user = await this.store.db.tx(async (q) => {
      if (this.store.db.kind === "postgres") await q.query("lock table users in exclusive mode");
      if ((await this.store.countUsers(q)) > 0) throw new ControlApiError(409, "This station is already set up. Sign in instead.");
      return this.store.createUser({ username, name, callsign, role: "admin", licensed: input.licensed !== false, password_hash }, q);
    });
    return this.startSession(user, userAgent);
  }

  async login(username: unknown, password: unknown, address: string, userAgent: string): Promise<{ user: User; token: string }> {
    const u = typeof username === "string" ? username.trim().toLowerCase() : "";
    const pw = typeof password === "string" ? password : "";
    const keys = [`u:${u}`, `a:${address}`];
    this.throttle.check(keys);
    const found = u ? await this.store.findLogin(u) : null;
    decoy ??= hashPassword("decoy password for timing");
    const ok = found ? await verifyPassword(pw, found.password_hash) : (await verifyPassword(pw, await decoy), false);
    if (!found || !ok || found.disabled) {
      this.throttle.fail(keys);
      throw new ControlApiError(401, found?.disabled && ok ? "This account is disabled. Ask an admin." : "Wrong username or password.");
    }
    this.throttle.clear(keys);
    const { password_hash: _, ...user } = found;
    return this.startSession(user, userAgent);
  }

  private async startSession(user: User, userAgent: string) {
    const token = randomBytes(32).toString("base64url");
    await this.store.createSession(tokenHash(token), user.id, expiry(), userAgent);
    return { user, token };
  }

  /** The signed-in user for a session token, or null. */
  async resolve(token: string | undefined): Promise<Principal | null> {
    if (!token || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
    const hash = tokenHash(token);
    const found = await this.store.sessionUser(hash);
    if (!found) return null;
    if (Date.now() - Date.parse(found.last_seen) > TOUCH_EVERY_MS) await this.store.touchSession(hash, expiry());
    return { user: found.user, session: token };
  }

  async logout(token: string) {
    await this.store.deleteSession(tokenHash(token));
  }

  /** Changes your own password and signs out your other sessions. */
  async changePassword(p: Principal, current: unknown, next: unknown) {
    const found = await this.store.findLogin(p.user.username);
    if (!found || typeof current !== "string" || !(await verifyPassword(current, found.password_hash)))
      throw new ControlApiError(400, "Your current password is not right.");
    await this.store.updateUser(p.user.id, { password_hash: await hashPassword(checkPassword(next)) });
    await this.store.deleteUserSessions(p.user.id, tokenHash(p.session));
  }
}

function expiry() {
  return new Date(Date.now() + SESSION_DAYS * 24 * 3600 * 1000);
}

/** Set-Cookie value for a session. Secure when the request came over HTTPS. */
export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 24 * 3600}${secure ? "; Secure" : ""}`;
}

export function clearedCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}
