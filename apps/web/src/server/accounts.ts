// User administration (admins) and your own account.

import { randomUUID } from "node:crypto";
import type { Role } from "@/lib/types";
import { checkCallsign, checkName, checkPassword, checkRole, checkUsername, hashPassword, tokenHash } from "./auth";
import { ControlApiError, type Principal } from "./control-api";
import { displayName, type Store, type User } from "./db/store";

/** Account changes are audited under this pseudo-device. */
export const ACCOUNTS_LOG = "accounts";

export class Accounts {
  constructor(private readonly store: Store) {}

  private mustBeAdmin(p: Principal) {
    if (p.user.role !== "admin") throw new ControlApiError(403, "Only an admin can manage accounts.");
  }

  async list(p: Principal): Promise<User[]> {
    this.mustBeAdmin(p);
    return this.store.listUsers();
  }

  async create(p: Principal, input: Record<string, unknown>): Promise<User> {
    this.mustBeAdmin(p);
    const username = checkUsername(input.username);
    const fields = {
      username,
      name: checkName(input.name),
      callsign: checkCallsign(input.callsign),
      role: checkRole(input.role),
      licensed: input.licensed === true,
      password_hash: await hashPassword(checkPassword(input.password)),
    };
    if (await this.store.findLogin(username)) throw new ControlApiError(409, `The username ${username} is taken.`);
    const user = await this.store.createUser(fields);
    await this.log(p, `Added ${displayName(user)} as ${user.role}${user.licensed ? ", licensed" : ""}`);
    return user;
  }

  async update(p: Principal, id: string, input: Record<string, unknown>): Promise<User> {
    this.mustBeAdmin(p);
    const before = await this.store.getUser(id);
    if (!before) throw new ControlApiError(404, "No such user.");
    const patch: Partial<Pick<User, "name" | "callsign" | "role" | "licensed" | "disabled">> & { password_hash?: string } = {};
    if ("name" in input) patch.name = checkName(input.name);
    if ("callsign" in input) patch.callsign = checkCallsign(input.callsign);
    if ("role" in input) patch.role = checkRole(input.role);
    if ("licensed" in input) patch.licensed = input.licensed === true;
    if ("disabled" in input) patch.disabled = input.disabled === true;
    if ("password" in input) patch.password_hash = await hashPassword(checkPassword(input.password));

    // Never leave the station without an admin.
    const losesAdmin = before.role === "admin" && !before.disabled && ((patch.role && patch.role !== "admin") || patch.disabled);
    if (losesAdmin && (await this.store.countActiveAdmins()) <= 1) throw new ControlApiError(409, "This is the only admin. Make someone else an admin first.");

    const after = (await this.store.updateUser(id, patch))!;
    // Disabled, demoted or given a new password: their sessions end.
    if (patch.disabled || patch.password_hash || (patch.role && rank(patch.role) < rank(before.role))) await this.store.deleteUserSessions(id, id === p.user.id ? hash(p) : undefined);
    const what = [
      patch.role && patch.role !== before.role ? `role ${before.role} → ${patch.role}` : "",
      patch.licensed !== undefined && patch.licensed !== before.licensed ? (patch.licensed ? "licensed" : "not licensed") : "",
      patch.disabled !== undefined && patch.disabled !== before.disabled ? (patch.disabled ? "disabled" : "enabled") : "",
      patch.password_hash ? "password reset" : "",
      patch.name && patch.name !== before.name ? "name" : "",
      patch.callsign !== undefined && patch.callsign !== before.callsign ? "callsign" : "",
    ].filter(Boolean);
    if (what.length) await this.log(p, `Changed ${displayName(after)}: ${what.join(", ")}`);
    return after;
  }

  private async log(p: Principal, summary: string) {
    await this.store.addAudit(ACCOUNTS_LOG, { id: randomUUID(), time: new Date().toISOString(), actor: { type: "user", id: p.user.id }, kind: "account", status: "done", summary, violations: [] });
  }

  async recent(p: Principal) {
    this.mustBeAdmin(p);
    return this.store.listAudit(ACCOUNTS_LOG, { limit: 50 });
  }
}

function rank(r: Role) {
  return { viewer: 0, operator: 1, admin: 2 }[r];
}

/** Keeps an admin's own session when they change their own account. */
function hash(p: Principal) {
  return tokenHash(p.session);
}
