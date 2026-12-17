// Every query the Control API and the recorder make, in one place.

import { randomUUID } from "node:crypto";
import type { Actor, Alarm, ChangesetResult, Role, Values, Violation } from "@/lib/types";
import { iso, json, type Db, type Queryable } from "./db";

// ------------------------------------------------------------------ types

export interface User {
  id: string;
  username: string;
  name: string;
  callsign: string;
  role: Role;
  licensed: boolean;
  disabled: boolean;
  created_at: string;
}

export interface Preset {
  id: string;
  name: string;
  values: Values;
  created_at: string;
  updated_at: string;
  builtin?: boolean;
  created_by?: string;
}

export interface AuditEntry {
  id: string;
  time: string;
  actor: Actor;
  /** The person's name and callsign, when the actor is a user. */
  actor_name?: string;
  kind: "changeset" | "action" | "control" | "approval" | "account";
  status: string;
  summary: string;
  changes?: Values;
  action?: string;
  diff?: ChangesetResult["diff"];
  violations: Violation[];
  reason?: string;
  preset_id?: string;
  approval_id?: string;
  approved_by?: string;
  approved_by_name?: string;
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "cancelled" | "expired" | "applied" | "failed";

export interface Approval {
  id: string;
  device_id: string;
  created_at: string;
  expires_at: string;
  requested_by: string;
  requested_by_name: string;
  actor: Actor;
  changes: Values;
  diff: ChangesetResult["diff"];
  reason?: string;
  status: ApprovalStatus;
  decided_by?: string;
  decided_by_name?: string;
  decided_at?: string;
  note?: string;
  result?: ChangesetResult;
}

export interface AlarmRecord extends Alarm {
  id: string;
  device_id: string;
  raised_at: string;
  cleared_at?: string;
}

export interface StateChangeRecord {
  id: string;
  time: string;
  version: number;
  source: string;
  actor?: Actor;
  actor_name?: string;
  changeset_id?: string;
  changes: Values;
}

export interface TelemetrySample {
  time: string;
  meters: Record<string, number>;
}

type Row = Record<string, unknown>;

const opt = <T>(v: unknown): T | undefined => (v === null || v === undefined ? undefined : (v as T));

/** "Alex Doe (W1AW)" */
export function displayName(u: { name: string; callsign?: string | null }): string {
  return u.callsign ? `${u.name} (${u.callsign})` : u.name;
}

function userRow(r: Row): User {
  return {
    id: String(r.id),
    username: String(r.username),
    name: String(r.name),
    callsign: String(r.callsign ?? ""),
    role: r.role as Role,
    licensed: Boolean(r.licensed),
    disabled: Boolean(r.disabled),
    created_at: iso(r.created_at),
  };
}

// ------------------------------------------------------------------ store

export class Store {
  constructor(readonly db: Db) {}

  // ---------------------------------------------------------------- users

  async countUsers(q: Queryable = this.db): Promise<number> {
    const [r] = await q.query<{ n: number | string }>("select count(*) as n from users");
    return Number(r.n);
  }

  async listUsers(): Promise<User[]> {
    return (await this.db.query("select * from users order by lower(username)")).map(userRow);
  }

  async getUser(id: string): Promise<User | null> {
    const [r] = await this.db.query("select * from users where id = $1", [id]);
    return r ? userRow(r) : null;
  }

  /** The user and their password hash, for signing in. */
  async findLogin(username: string): Promise<(User & { password_hash: string }) | null> {
    const [r] = await this.db.query("select * from users where lower(username) = lower($1)", [username]);
    return r ? { ...userRow(r), password_hash: String(r.password_hash) } : null;
  }

  async createUser(
    u: Pick<User, "username" | "name" | "callsign" | "role" | "licensed"> & { password_hash: string },
    q: Queryable = this.db,
  ): Promise<User> {
    const id = `u_${randomUUID().slice(0, 12)}`;
    const [r] = await q.query(
      `insert into users (id, username, name, callsign, role, licensed, password_hash)
       values ($1, $2, $3, $4, $5, $6, $7) returning *`,
      [id, u.username, u.name, u.callsign, u.role, u.licensed, u.password_hash],
    );
    return userRow(r);
  }

  async updateUser(id: string, patch: Partial<Pick<User, "name" | "callsign" | "role" | "licensed" | "disabled">> & { password_hash?: string }): Promise<User | null> {
    const cols = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!cols.length) return this.getUser(id);
    const sets = cols.map(([k], i) => `${k} = $${i + 2}`).join(", ");
    const [r] = await this.db.query(`update users set ${sets}, updated_at = now() where id = $1 returning *`, [id, ...cols.map(([, v]) => v)]);
    return r ? userRow(r) : null;
  }

  async countActiveAdmins(): Promise<number> {
    const [r] = await this.db.query<{ n: number | string }>("select count(*) as n from users where role = 'admin' and not disabled");
    return Number(r.n);
  }

  // ------------------------------------------------------------- sessions

  async createSession(idHash: string, userId: string, expiresAt: Date, userAgent: string) {
    await this.db.query("insert into sessions (id_hash, user_id, expires_at, user_agent) values ($1, $2, $3, $4)", [idHash, userId, expiresAt, userAgent.slice(0, 200)]);
  }

  /** The signed-in user for a session, or null if it is unknown, expired or the user is disabled. */
  async sessionUser(idHash: string): Promise<{ user: User; last_seen: string } | null> {
    const [r] = await this.db.query(
      `select u.*, s.last_seen as s_last_seen from sessions s join users u on u.id = s.user_id
       where s.id_hash = $1 and s.expires_at > now() and not u.disabled`,
      [idHash],
    );
    return r ? { user: userRow(r), last_seen: iso(r.s_last_seen) } : null;
  }

  async touchSession(idHash: string, expiresAt: Date) {
    await this.db.query("update sessions set last_seen = now(), expires_at = $2 where id_hash = $1", [idHash, expiresAt]);
  }

  async deleteSession(idHash: string) {
    await this.db.query("delete from sessions where id_hash = $1", [idHash]);
  }

  async deleteUserSessions(userId: string, exceptHash?: string) {
    await this.db.query("delete from sessions where user_id = $1 and id_hash <> $2", [userId, exceptHash ?? ""]);
  }

  async deleteExpiredSessions() {
    await this.db.query("delete from sessions where expires_at <= now()");
  }

  // -------------------------------------------------------------- presets

  async listPresets(): Promise<Preset[]> {
    const rows = await this.db.query(`select * from presets order by lower(name)`);
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      values: json<Values>(r.values),
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
      ...(r.builtin ? { builtin: true } : {}),
      ...(r.created_by ? { created_by: String(r.created_by) } : {}),
    }));
  }

  async getPreset(id: string): Promise<Preset | null> {
    return (await this.listPresets()).find((p) => p.id === id) ?? null;
  }

  /** Adds the built-in presets that are missing (never overwrites). */
  async seedPresets(presets: { id: string; name: string; values: Values }[]) {
    for (const p of presets)
      await this.db.query(`insert into presets (id, name, "values", builtin) values ($1, $2, $3::jsonb, true) on conflict (id) do nothing`, [p.id, p.name, JSON.stringify(p.values)]);
  }

  /** Saves a preset by name: an existing one of the same name (not built in) is replaced. */
  async savePreset(name: string, values: Values, userId: string): Promise<Preset> {
    const [existing] = await this.db.query(`select id from presets where lower(name) = lower($1) and not builtin`, [name]);
    const id = existing ? String(existing.id) : `preset_${randomUUID().slice(0, 8)}`;
    await this.db.query(
      `insert into presets (id, name, "values", created_by) values ($1, $2, $3::jsonb, $4)
       on conflict (id) do update set "values" = excluded."values", updated_at = now()`,
      [id, name, JSON.stringify(values), userId],
    );
    return (await this.getPreset(id))!;
  }

  async deletePreset(id: string): Promise<boolean> {
    return (await this.db.query(`delete from presets where id = $1 returning id`, [id])).length > 0;
  }

  // ---------------------------------------------------------------- audit

  async addAudit(deviceId: string, e: AuditEntry) {
    await this.db.query(
      `insert into audit (id, time, device_id, actor, actor_id, kind, status, summary, changes, action, diff, violations, reason, preset_id, approval_id, approved_by)
       values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16)`,
      [
        e.id,
        e.time,
        deviceId,
        JSON.stringify(e.actor),
        e.actor.id,
        e.kind,
        e.status,
        e.summary,
        e.changes ? JSON.stringify(e.changes) : null,
        e.action ?? null,
        e.diff ? JSON.stringify(e.diff) : null,
        JSON.stringify(e.violations),
        e.reason ?? null,
        e.preset_id ?? null,
        e.approval_id ?? null,
        e.approved_by ?? null,
      ],
    );
  }

  async listAudit(deviceId: string, opts: { limit?: number; before?: string; actorId?: string } = {}): Promise<AuditEntry[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const rows = await this.db.query(
      `select a.*, u.name as u_name, u.callsign as u_callsign, ap.name as ap_name, ap.callsign as ap_callsign
       from audit a left join users u on u.id = a.actor_id left join users ap on ap.id = a.approved_by
       where a.device_id = $1 and ($2::timestamptz is null or a.time < $2) and ($3::text is null or a.actor_id = $3)
       order by a.time desc, a.seq desc limit ${limit}`,
      [deviceId, opts.before ?? null, opts.actorId ?? null],
    );
    return rows.map((r) => {
      const e: AuditEntry = {
        id: String(r.id),
        time: iso(r.time),
        actor: json<Actor>(r.actor),
        kind: r.kind as AuditEntry["kind"],
        status: String(r.status),
        summary: String(r.summary),
        violations: json<Violation[]>(r.violations) ?? [],
      };
      if (r.u_name) e.actor_name = displayName({ name: String(r.u_name), callsign: opt<string>(r.u_callsign) });
      if (r.changes) e.changes = json<Values>(r.changes);
      if (r.action) e.action = String(r.action);
      if (r.diff) e.diff = json(r.diff);
      if (r.reason) e.reason = String(r.reason);
      if (r.preset_id) e.preset_id = String(r.preset_id);
      if (r.approval_id) e.approval_id = String(r.approval_id);
      if (r.approved_by) {
        e.approved_by = String(r.approved_by);
        if (r.ap_name) e.approved_by_name = displayName({ name: String(r.ap_name), callsign: opt<string>(r.ap_callsign) });
      }
      return e;
    });
  }

  // ------------------------------------------------------------ approvals

  async createApproval(a: Omit<Approval, "id" | "created_at" | "status" | "requested_by_name">): Promise<Approval> {
    const id = `apr_${randomUUID().slice(0, 12)}`;
    await this.db.query(
      `insert into approvals (id, device_id, expires_at, requested_by, actor, changes, diff, reason, status)
       values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, 'pending')`,
      [id, a.device_id, a.expires_at, a.requested_by, JSON.stringify(a.actor), JSON.stringify(a.changes), JSON.stringify(a.diff), a.reason ?? null],
    );
    return (await this.getApproval(id))!;
  }

  /** Pending requests past their time become expired. Returns the ones that changed. */
  async expireApprovals(deviceId?: string): Promise<Approval[]> {
    const rows = await this.db.query<{ id: string }>(
      `update approvals set status = 'expired', decided_at = now()
       where status = 'pending' and expires_at <= now() and ($1::text is null or device_id = $1) returning id`,
      [deviceId ?? null],
    );
    return Promise.all(rows.map((r) => this.getApproval(r.id))).then((l) => l.filter((x): x is Approval => !!x));
  }

  async getApproval(id: string): Promise<Approval | null> {
    const [r] = await this.approvalQuery("a.id = $1", [id]);
    return r ?? null;
  }

  async listApprovals(deviceId: string, opts: { status?: ApprovalStatus[]; limit?: number } = {}): Promise<Approval[]> {
    const statuses = opts.status ?? ["pending"];
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    return this.approvalQuery(`a.device_id = $1 and a.status = any($2::text[])`, [deviceId, statuses], limit);
  }

  /**
   * Moves a request from one status to another, only if it is still in
   * `from`; returns null if someone else got there first.
   */
  async transitionApproval(id: string, from: ApprovalStatus, to: ApprovalStatus, fields: { decided_by?: string; note?: string; result?: ChangesetResult } = {}): Promise<Approval | null> {
    const rows = await this.db.query(
      `update approvals set status = $3,
         decided_by = coalesce($4, decided_by),
         decided_at = case when $2 = 'pending' then now() else decided_at end,
         note = coalesce($5, note),
         result = coalesce($6::jsonb, result)
       where id = $1 and status = $2 returning id`,
      [id, from, to, fields.decided_by ?? null, fields.note ?? null, fields.result ? JSON.stringify(fields.result) : null],
    );
    return rows.length ? this.getApproval(id) : null;
  }

  private async approvalQuery(where: string, params: unknown[], limit = 50): Promise<Approval[]> {
    const rows = await this.db.query(
      `select a.*, r.name as r_name, r.callsign as r_callsign, d.name as d_name, d.callsign as d_callsign
       from approvals a join users r on r.id = a.requested_by left join users d on d.id = a.decided_by
       where ${where} order by a.created_at desc, a.seq desc limit ${limit}`,
      params,
    );
    return rows.map((r) => {
      const a: Approval = {
        id: String(r.id),
        device_id: String(r.device_id),
        created_at: iso(r.created_at),
        expires_at: iso(r.expires_at),
        requested_by: String(r.requested_by),
        requested_by_name: displayName({ name: String(r.r_name), callsign: opt<string>(r.r_callsign) }),
        actor: json<Actor>(r.actor),
        changes: json<Values>(r.changes),
        diff: json(r.diff),
        status: r.status as ApprovalStatus,
      };
      if (r.reason) a.reason = String(r.reason);
      if (r.decided_by) {
        a.decided_by = String(r.decided_by);
        if (r.d_name) a.decided_by_name = displayName({ name: String(r.d_name), callsign: opt<string>(r.d_callsign) });
      }
      if (r.decided_at) a.decided_at = iso(r.decided_at);
      if (r.note) a.note = String(r.note);
      if (r.result) a.result = json<ChangesetResult>(r.result);
      return a;
    });
  }

  // --------------------------------------------------------------- alarms

  /** Records an alarm going on; does nothing if it is already open. */
  async raiseAlarm(deviceId: string, a: Alarm, at = new Date()) {
    await this.db.query(
      `insert into alarms (id, device_id, code, severity, message, raised_at) values ($1, $2, $3, $4, $5, $6)
       on conflict (device_id, code) where cleared_at is null do nothing`,
      [`al_${randomUUID().slice(0, 12)}`, deviceId, a.code, a.severity, a.message, at],
    );
  }

  async clearAlarm(deviceId: string, code: string, at = new Date()) {
    await this.db.query(`update alarms set cleared_at = $3 where device_id = $1 and code = $2 and cleared_at is null`, [deviceId, code, at]);
  }

  /** Closes open alarms that are no longer active (after a restart). */
  async clearAlarmsExcept(deviceId: string, activeCodes: string[]) {
    await this.db.query(`update alarms set cleared_at = now() where device_id = $1 and cleared_at is null and not (code = any($2::text[]))`, [deviceId, activeCodes]);
  }

  async listAlarms(deviceId: string, since: Date): Promise<AlarmRecord[]> {
    const rows = await this.db.query(
      `select * from alarms where device_id = $1 and (raised_at >= $2 or cleared_at is null or cleared_at >= $2) order by raised_at desc limit 500`,
      [deviceId, since],
    );
    return rows.map((r) => ({
      id: String(r.id),
      device_id: String(r.device_id),
      code: String(r.code),
      severity: r.severity as Alarm["severity"],
      message: String(r.message),
      raised_at: iso(r.raised_at),
      ...(r.cleared_at ? { cleared_at: iso(r.cleared_at) } : {}),
    }));
  }

  // -------------------------------------------------------------- history

  async addStateChange(deviceId: string, c: Omit<StateChangeRecord, "id" | "actor_name">) {
    await this.db.query(
      `insert into state_changes (id, time, device_id, version, source, actor, changeset_id, changes) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb)`,
      [`sc_${randomUUID().slice(0, 12)}`, c.time, deviceId, c.version, c.source, c.actor ? JSON.stringify(c.actor) : null, c.changeset_id ?? null, JSON.stringify(c.changes)],
    );
  }

  async listStateChanges(deviceId: string, since: Date, limit = 500): Promise<StateChangeRecord[]> {
    const rows = await this.db.query(
      `select s.*, u.name as u_name, u.callsign as u_callsign from state_changes s
       left join users u on u.id = s.actor->>'id'
       where s.device_id = $1 and s.time >= $2 order by s.time desc, s.seq desc limit ${Math.min(limit, 2000)}`,
      [deviceId, since],
    );
    return rows.map((r) => ({
      id: String(r.id),
      time: iso(r.time),
      version: Number(r.version),
      source: String(r.source),
      ...(r.actor ? { actor: json<Actor>(r.actor) } : {}),
      ...(r.u_name ? { actor_name: displayName({ name: String(r.u_name), callsign: opt<string>(r.u_callsign) }) } : {}),
      ...(r.changeset_id ? { changeset_id: String(r.changeset_id) } : {}),
      changes: json<Values>(r.changes),
    }));
  }

  async addTelemetry(deviceId: string, time: Date, meters: Record<string, number>) {
    await this.db.query(`insert into telemetry (device_id, time, meters) values ($1, $2, $3::jsonb) on conflict do nothing`, [deviceId, time, JSON.stringify(meters)]);
  }

  async listTelemetry(deviceId: string, since: Date, until = new Date()): Promise<TelemetrySample[]> {
    const rows = await this.db.query(`select time, meters from telemetry where device_id = $1 and time >= $2 and time <= $3 order by time limit 20000`, [deviceId, since, until]);
    return rows.map((r) => ({ time: iso(r.time), meters: json<Record<string, number>>(r.meters) }));
  }

  /** Deletes history older than the retention period. */
  async prune(olderThan: Date) {
    await this.db.query(`delete from telemetry where time < $1`, [olderThan]);
    await this.db.query(`delete from state_changes where time < $1`, [olderThan]);
  }
}
