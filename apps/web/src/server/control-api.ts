// Control API core: the single path every client takes to the radio
// (rule 1 in docs/architecture.md). Route handlers in src/app/api are thin
// wrappers around this class.
//
// It applies the access policy (packages/radio-model/policy) for the
// signed-in user, asks for confirmation on transmitting changes, turns an
// unlicensed operator's transmit settings into approval requests, holds
// control leases per browser session, keeps presets and the audit log in
// Postgres, and fans events out to clients.

import { createHash, randomUUID } from "node:crypto";
import type {
  ActionResult,
  Actor,
  Alarm,
  Capabilities,
  ChangesetResult,
  ControlLease,
  Device,
  Model,
  RadioEvent,
  RadioState,
  Risk,
  Value,
  Values,
  Violation,
} from "@/lib/types";
import type { DeviceManager } from "./device-manager";
import { displayName, type Approval, type AuditEntry, type Preset, type Store, type User } from "./db/store";

export type { Approval, AuditEntry, Preset, User };

/** The signed-in user and their browser session (leases are per session). */
export interface Principal {
  user: User;
  session: string;
}

export type ControlEvent =
  | RadioEvent
  | { type: "audit"; device_id: string; entry: AuditEntry }
  | { type: "presets"; device_id: string; presets: Preset[] }
  | { type: "approval"; device_id: string; approval: Approval };

export interface Snapshot {
  device: Device;
  capabilities: Capabilities;
  state: RadioState;
  lease: ControlLease | null;
  alarms: Alarm[];
  presets: Preset[];
  audit: AuditEntry[];
  /** Pending requests: all of them for approvers, your own otherwise. */
  approvals: Approval[];
  user: User;
  /** May this user approve requests? */
  can_approve: boolean;
}

export interface ChangeRequest {
  device_id: string;
  changes: Values;
  expected_version: number;
  reason?: string;
  preset_id?: string;
  /** The operator confirmed a transmitting change (or asks for approval). */
  confirm?: boolean;
  dry_run?: boolean;
}

export interface ChangeResponse {
  result: ChangesetResult;
  /** Transmitting changes need the operator to confirm; resend with confirm: true. */
  confirmation_required?: boolean;
  /** Confirming sends the change to a licensed operator for approval instead of applying it. */
  approval_required?: boolean;
  /** The request that was created (status pending_approval). */
  approval?: Approval;
}

export interface ActionRequest {
  device_id: string;
  action: string;
  args?: Record<string, unknown>;
  confirm?: boolean;
  reason?: string;
}

export interface ActionResponse {
  result: ActionResult;
  confirmation_required?: boolean;
}

/** Keys a preset may hold: settings you would want to recall, never keying or housekeeping. */
const PRESET_EXCLUDED = new Set(["ptt", "vfo.active", "memory.channel"]);
export const PRESET_GROUPS = ["tuning", "mode", "receive", "transmit"] as const;
export type PresetGroup = (typeof PRESET_GROUPS)[number];

export class ControlApiError extends Error {
  readonly name = "ControlApiError";
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }

  /** Matches by name, not instanceof (see DeviceManagerError.is). */
  static is(e: unknown): e is ControlApiError {
    return e instanceof Error && e.name === "ControlApiError";
  }
}

export class ControlApi {
  private tokens = new Map<string, string>(); // holder id -> control token
  private listeners = new Set<{ deviceId: string; fn: (e: ControlEvent) => void; user: User }>();
  private readonly risks: Map<string, Risk>;

  constructor(
    private readonly dm: DeviceManager,
    private readonly model: Model,
    readonly store: Store,
  ) {
    this.risks = new Map([
      ...model.catalog.params.map((p) => [p.key, p.risk] as const),
      ...model.catalog.actions.map((a) => [a.name, a.risk] as const),
    ]);
  }

  static actor(user: User): Actor {
    return { type: "user", id: user.id };
  }

  /** Stable, non-secret id for a browser session; shown in leases instead of the session itself. */
  holderId(session: string): string {
    return `web-${createHash("sha256").update(session).digest("hex").slice(0, 12)}`;
  }

  /** May this user approve requests? Approvers need an approver role and a license. */
  canApprove(user: User): boolean {
    const roles = this.model.policy.tiers.tx.approver_roles ?? [];
    return roles.includes(user.role) && user.licensed;
  }

  async snapshot(deviceId: string, user: User): Promise<Snapshot> {
    const [device, capabilities, state, lease] = await Promise.all([
      this.dm.getDevice(deviceId),
      this.dm.getCapabilities(deviceId),
      this.dm.getState(deviceId),
      this.dm.getLease(deviceId),
    ]);
    const alarms = "getAlarms" in this.dm ? (this.dm as unknown as { getAlarms(id?: string): Alarm[] }).getAlarms(deviceId) : [];
    const [presets, audit, approvals] = await Promise.all([this.store.listPresets(), this.store.listAudit(deviceId, { limit: 50 }), this.pendingFor(deviceId, user)]);
    return { device, capabilities, state, lease, alarms, presets, audit, approvals, user, can_approve: this.canApprove(user) };
  }

  listDevices() {
    return this.dm.listDevices();
  }

  // ------------------------------------------------------------ changes

  async change(p: Principal, req: ChangeRequest): Promise<ChangeResponse> {
    checkChanges(req.changes);
    if (!Number.isInteger(req.expected_version) || req.expected_version < 0)
      throw new ControlApiError(400, "expected_version must be a non-negative integer.");

    const changeset = {
      radio_id: req.device_id,
      expected_version: req.expected_version,
      changes: req.changes,
      actor: ControlApi.actor(p.user),
      ...(req.reason ? { reason: req.reason.slice(0, 500) } : {}),
      ...(req.preset_id ? { preset_id: req.preset_id } : {}),
    };

    const checks = Object.keys(req.changes).map((k) => this.policyCheck(p.user, k));
    const forbidden = checks.flatMap((c) => c.violations);
    if (forbidden.length) return this.rejected(p, req, forbidden);
    if (checks.some((c) => c.needsApproval)) return this.requestApproval(p, req, changeset);

    const token = await this.ensureControl(p, req.device_id);
    if (!token) return this.rejected(p, req, [await this.noControl(p, req.device_id)]);

    const dry = await this.dm.validateChangeset(changeset, token);
    if (dry.status === "rejected") {
      await this.record(p.user, req.device_id, { kind: "changeset", status: "rejected", changes: req.changes, diff: dry.diff, violations: dry.violations, reason: req.reason, preset_id: req.preset_id });
      return { result: dry };
    }
    if (this.needsConfirmation(req.changes) && !req.confirm) return { result: dry, confirmation_required: true };
    if (req.dry_run) return { result: dry };

    const result = await this.dm.applyChangeset(changeset, token);
    await this.record(p.user, req.device_id, { kind: "changeset", status: result.status, changes: req.changes, diff: result.diff, violations: result.violations, reason: req.reason, preset_id: req.preset_id });
    return { result };
  }

  async action(p: Principal, req: ActionRequest): Promise<ActionResponse> {
    if (typeof req.action !== "string" || !req.action) throw new ControlApiError(400, "action is required.");
    const check = this.policyCheck(p.user, req.action);
    // Actions are never approvable: they happen now, at the radio.
    const forbidden = check.needsApproval ? [{ key: req.action, code: "FORBIDDEN" as const, message: "Only a licensed operator can do this." }] : check.violations;
    if (forbidden.length) return this.actionRejected(p, req, forbidden);
    const tier = this.risks.get(req.action);
    if (tier && this.model.policy.tiers[tier]?.user_confirmation && !req.confirm) return { result: { ok: false, violations: [] }, confirmation_required: true };

    const token = await this.ensureControl(p, req.device_id);
    if (!token) return this.actionRejected(p, req, [await this.noControl(p, req.device_id)]);

    const result = await this.dm.executeAction({
      device_id: req.device_id,
      action: req.action,
      args: req.args,
      actor: ControlApi.actor(p.user),
      control_token: token,
      reason: req.reason,
    });
    await this.record(p.user, req.device_id, { kind: "action", action: req.action, status: result.ok ? "done" : "rejected", violations: result.violations, reason: req.reason });
    return { result };
  }

  // ------------------------------------------------------------ approvals

  /** An unlicensed operator's transmit settings: checked now, applied when a licensed operator approves. */
  private async requestApproval(p: Principal, req: ChangeRequest, changeset: Parameters<DeviceManager["validateChangeset"]>[0]): Promise<ChangeResponse> {
    // Check everything the device manager would, except who holds control
    // and the version: the approver applies it later, on the state then.
    const token = this.tokens.get(this.holderId(p.session));
    const dry = await this.dm.validateChangeset(changeset, token);
    const violations = dry.violations.filter((v) => v.code !== "NO_CONTROL" && v.code !== "VERSION_CONFLICT");
    if (violations.length) {
      await this.record(p.user, req.device_id, { kind: "changeset", status: "rejected", changes: req.changes, diff: dry.diff, violations, reason: req.reason, preset_id: req.preset_id });
      return { result: { ...dry, status: "rejected", violations } };
    }
    const preview: ChangesetResult = { ...dry, status: "validated", violations: [], required_approval: true };
    if (!req.confirm || req.dry_run) return { result: preview, confirmation_required: true, approval_required: true };

    const ttl = this.model.policy.approvals.ttl_seconds;
    const approval = await this.store.createApproval({
      device_id: req.device_id,
      expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      requested_by: p.user.id,
      actor: ControlApi.actor(p.user),
      changes: req.changes,
      diff: dry.diff,
      ...(req.reason ? { reason: req.reason.slice(0, 500) } : {}),
    });
    await this.record(p.user, req.device_id, { kind: "approval", status: "requested", changes: req.changes, diff: dry.diff, violations: [], reason: req.reason, approval_id: approval.id });
    this.broadcastApproval(approval);
    return { result: { changeset_id: approval.id, status: "pending_approval", required_approval: true, diff: dry.diff, violations: [] }, approval };
  }

  /** Pending requests this user should see: all for approvers, their own otherwise. */
  async pendingFor(deviceId: string, user: User): Promise<Approval[]> {
    for (const a of await this.store.expireApprovals(deviceId)) this.broadcastApproval(a);
    const pending = await this.store.listApprovals(deviceId);
    return this.canApprove(user) ? pending : pending.filter((a) => a.requested_by === user.id);
  }

  /** Recent requests (any status) for the history view. */
  async approvalHistory(deviceId: string, user: User): Promise<Approval[]> {
    const all = await this.store.listApprovals(deviceId, { status: ["pending", "approved", "rejected", "cancelled", "expired", "applied", "failed"], limit: 100 });
    return this.canApprove(user) || user.role === "admin" ? all : all.filter((a) => a.requested_by === user.id);
  }

  async decide(p: Principal, id: string, decision: "approve" | "reject", note?: string): Promise<Approval> {
    if (decision !== "approve" && decision !== "reject") throw new ControlApiError(400, "decision must be approve or reject.");
    const cleanNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 300) : undefined;
    await this.store.expireApprovals();
    const a = await this.store.getApproval(id);
    if (!a) throw new ControlApiError(404, "No such request.");
    if (!this.canApprove(p.user)) throw new ControlApiError(403, "Only a licensed operator can approve or reject requests.");
    if (a.requested_by === p.user.id) throw new ControlApiError(403, "You cannot decide your own request.");
    if (a.status !== "pending") throw new ControlApiError(409, `This request is already ${a.status}.`);

    if (decision === "reject") {
      const done = await this.store.transitionApproval(id, "pending", "rejected", { decided_by: p.user.id, note: cleanNote });
      if (!done) throw new ControlApiError(409, "Someone else decided this request first.");
      await this.record(p.user, a.device_id, { kind: "approval", status: "rejected", changes: a.changes, violations: [], reason: cleanNote, approval_id: id });
      this.broadcastApproval(done);
      return done;
    }

    // Claim it first, so two approvers cannot both apply it.
    const claimed = await this.store.transitionApproval(id, "pending", "approved", { decided_by: p.user.id, note: cleanNote });
    if (!claimed) throw new ControlApiError(409, "Someone else decided this request first.");
    const token = await this.ensureControl(p, a.device_id);
    if (!token) {
      await this.store.transitionApproval(id, "approved", "pending");
      throw new ControlApiError(409, (await this.noControl(p, a.device_id)).message);
    }
    const state = await this.dm.getState(a.device_id);
    const result = await this.dm.applyChangeset(
      { radio_id: a.device_id, expected_version: state.version, changes: a.changes, actor: a.actor, reason: a.reason ?? `Approved request ${id}` },
      token,
    );
    const final = (await this.store.transitionApproval(id, "approved", result.status === "applied" ? "applied" : "failed", { result }))!;
    await this.record(
      { id: a.requested_by } as User,
      a.device_id,
      { kind: "changeset", status: result.status, changes: a.changes, diff: result.diff, violations: result.violations, reason: a.reason, approval_id: id, approved_by: p.user.id },
      a.actor,
    );
    this.broadcastApproval(final);
    return final;
  }

  async cancel(p: Principal, id: string): Promise<Approval> {
    const a = await this.store.getApproval(id);
    if (!a || a.requested_by !== p.user.id) throw new ControlApiError(404, "No such request.");
    const done = await this.store.transitionApproval(id, "pending", "cancelled");
    if (!done) throw new ControlApiError(409, `This request is already ${a.status}.`);
    await this.record(p.user, a.device_id, { kind: "approval", status: "cancelled", changes: a.changes, violations: [], approval_id: id });
    this.broadcastApproval(done);
    return done;
  }

  // ------------------------------------------------------------ control

  async takeControl(p: Principal, deviceId: string, force = false): Promise<{ granted: boolean; lease: ControlLease | null }> {
    if (!this.model.policy.tiers.rx.user_roles.includes(p.user.role)) throw new ControlApiError(403, "Your role cannot operate the radio.");
    const holder = this.holderId(p.session);
    const current = await this.dm.getLease(deviceId);
    // Taking over from yourself (another tab or device) is fine; from someone else needs admin.
    const mayForce = force && (p.user.role === "admin" || current?.holder.id === p.user.id);
    const res = await this.dm.acquireControl({
      device_id: deviceId,
      actor: ControlApi.actor(p.user),
      holder_id: holder,
      ttl_seconds: this.model.policy.control_lease.default_ttl_seconds,
      force: mayForce,
    });
    if (res.granted && res.control_token) {
      this.tokens.set(holder, res.control_token);
      if (current?.holder_id !== holder) await this.record(p.user, deviceId, { kind: "control", status: "granted", violations: [] });
    }
    return { granted: res.granted, lease: res.lease };
  }

  async releaseControl(p: Principal, deviceId: string) {
    const holder = this.holderId(p.session);
    const token = this.tokens.get(holder);
    if (!token) return;
    await this.dm.releaseControl(deviceId, token);
    this.tokens.delete(holder);
    await this.record(p.user, deviceId, { kind: "control", status: "released", violations: [] });
  }

  /** Signing out gives control back. */
  async releaseAll(session: string, deviceIds: string[]) {
    const token = this.tokens.get(this.holderId(session));
    if (!token) return;
    for (const id of deviceIds) await this.dm.releaseControl(id, token).catch(() => {});
    this.tokens.delete(this.holderId(session));
  }

  // ------------------------------------------------------------ presets

  listPresets(): Promise<Preset[]> {
    return this.store.listPresets();
  }

  async savePreset(p: Principal, deviceId: string, name: string, groups: PresetGroup[]): Promise<Preset> {
    if (p.user.role === "viewer") throw new ControlApiError(403, "Viewers cannot save presets.");
    const clean = typeof name === "string" ? name.trim() : "";
    if (!clean || clean.length > 60) throw new ControlApiError(400, "Give the preset a name of up to 60 characters.");
    if (!Array.isArray(groups) || !groups.length || groups.some((g) => !PRESET_GROUPS.includes(g)))
      throw new ControlApiError(400, `groups must be some of ${PRESET_GROUPS.join(", ")}.`);
    const [state, caps] = await Promise.all([this.dm.getState(deviceId), this.dm.getCapabilities(deviceId)]);
    const values: Values = {};
    for (const param of this.model.catalog.params) {
      if (!groups.includes(param.group as PresetGroup) || PRESET_EXCLUDED.has(param.key)) continue;
      if (caps.params[param.key]?.access !== "rw" || state.values[param.key] === undefined) continue;
      if (param.key === "tx.freq_hz" && !state.values["split.enabled"]) continue;
      values[param.key] = state.values[param.key];
    }
    const builtin = (await this.store.listPresets()).find((x) => x.builtin && x.name.toLowerCase() === clean.toLowerCase());
    if (builtin) throw new ControlApiError(409, `“${builtin.name}” is a built-in preset. Choose another name.`);
    const preset = await this.store.savePreset(clean, values, p.user.id);
    await this.broadcastPresets(deviceId);
    return preset;
  }

  async deletePreset(p: Principal, deviceId: string, id: string) {
    const preset = await this.store.getPreset(id);
    if (!preset) throw new ControlApiError(404, "No such preset.");
    if (preset.builtin) throw new ControlApiError(403, "Built-in presets cannot be deleted.");
    if (p.user.role !== "admin" && preset.created_by !== p.user.id) throw new ControlApiError(403, "Only its author or an admin can delete this preset.");
    await this.store.deletePreset(id);
    await this.broadcastPresets(deviceId);
  }

  async recallPreset(p: Principal, req: Omit<ChangeRequest, "changes" | "reason" | "preset_id"> & { preset_id: string }): Promise<ChangeResponse> {
    const preset = await this.store.getPreset(req.preset_id);
    if (!preset) throw new ControlApiError(404, "No such preset.");
    return this.change(p, { ...req, changes: preset.values, reason: `Recall preset: ${preset.name}`, preset_id: preset.id });
  }

  // ------------------------------------------------------------- audit

  listAudit(deviceId: string, opts: { limit?: number; before?: string; actorId?: string }) {
    return this.store.listAudit(deviceId, opts);
  }

  // ------------------------------------------------------------- events

  subscribe(deviceId: string, user: User, fn: (e: ControlEvent) => void): () => void {
    const l = { deviceId, fn, user };
    this.listeners.add(l);
    const off = this.dm.subscribe([deviceId], true, fn);
    return () => {
      off();
      this.listeners.delete(l);
    };
  }

  // ----------------------------------------------------------- internals

  /** Policy for one key: a violation, or (for an unlicensed operator's transmit setting) a need for approval. */
  private policyCheck(user: User, key: string): { violations: Violation[]; needsApproval?: boolean } {
    const tier = this.risks.get(key);
    if (!tier) return { violations: [] }; // unknown keys: the device manager reports UNKNOWN_KEY
    const rule = this.model.policy.tiers[tier];
    if (!rule.user_roles.includes(user.role))
      return { violations: [{ key, code: "FORBIDDEN", message: tier === "system" ? "Only an admin can do this." : `Your role (${user.role}) cannot change this.` }] };
    if (rule.requires_licensed_operator && !user.licensed) {
      const approvable = rule.unlicensed === "require_approval" && !this.model.policy.approvals.never.includes(key);
      if (approvable) return { violations: [], needsApproval: true };
      return { violations: [{ key, code: "FORBIDDEN", message: key === "ptt" ? "Only a licensed operator can transmit." : "Only a licensed operator can change transmit settings." }] };
    }
    return { violations: [] };
  }

  /** Transmitting changes need a confirm, except switching PTT off (always safe). */
  private needsConfirmation(changes: Values): boolean {
    return Object.entries(changes).some(([k, v]) => {
      const tier = this.risks.get(k);
      if (!tier || !this.model.policy.tiers[tier]?.user_confirmation) return false;
      return !(k === "ptt" && v === false);
    });
  }

  private async ensureControl(p: Principal, deviceId: string): Promise<string | null> {
    const res = await this.takeControl(p, deviceId);
    return res.granted ? (this.tokens.get(this.holderId(p.session)) ?? null) : null;
  }

  private async noControl(p: Principal, deviceId: string): Promise<Violation> {
    const lease = await this.dm.getLease(deviceId);
    let who = "Someone else";
    if (lease?.holder.id === p.user.id) who = "Another of your sessions";
    else if (lease) {
      const holder = await this.store.getUser(lease.holder.id);
      who = holder ? (holder.callsign ? `${holder.name} (${holder.callsign})` : holder.name) : lease.holder.id;
    }
    return { code: "NO_CONTROL", message: `${who} has control of this radio. Take control to make changes.` };
  }

  private async rejected(p: Principal, req: ChangeRequest, violations: Violation[]): Promise<ChangeResponse> {
    await this.record(p.user, req.device_id, { kind: "changeset", status: "rejected", changes: req.changes, violations, reason: req.reason, preset_id: req.preset_id });
    return { result: { status: "rejected", diff: [], violations } };
  }

  private async actionRejected(p: Principal, req: ActionRequest, violations: Violation[]): Promise<ActionResponse> {
    await this.record(p.user, req.device_id, { kind: "action", action: req.action, status: "rejected", violations, reason: req.reason });
    return { result: { ok: false, violations } };
  }

  private async record(user: Pick<User, "id">, deviceId: string, e: Omit<AuditEntry, "id" | "time" | "actor" | "summary">, actor?: Actor) {
    const entry: AuditEntry = {
      id: randomUUID(),
      time: new Date().toISOString(),
      actor: actor ?? { type: "user", id: user.id },
      summary: this.summarize(e),
      ...e,
    };
    await this.store.addAudit(deviceId, entry);
    // Send it with the names filled in, as listAudit does.
    const [who, approver] = await Promise.all([this.store.getUser(entry.actor.id), entry.approved_by ? this.store.getUser(entry.approved_by) : null]);
    if (who) entry.actor_name = displayName(who);
    if (approver) entry.approved_by_name = displayName(approver);
    for (const l of this.listeners) if (l.deviceId === deviceId) l.fn({ type: "audit", device_id: deviceId, entry });
  }

  private summarize(e: Omit<AuditEntry, "id" | "time" | "actor" | "summary">): string {
    if (e.kind === "control") return e.status === "released" ? "Released control" : "Took control";
    if (e.kind === "action") {
      const a = this.model.catalog.actions.find((x) => x.name === e.action);
      return a?.label ?? String(e.action);
    }
    const labels = Object.keys(e.changes ?? {}).map((k) => this.model.catalog.params.find((p) => p.key === k)?.label ?? k);
    if (e.kind === "approval") {
      const verb = { requested: "Asked for approval", rejected: "Rejected request", cancelled: "Withdrew request" }[e.status] ?? "Request";
      return `${verb}: ${labels.join(", ")}`;
    }
    if (e.preset_id) return e.reason ?? "Recall preset";
    return labels.join(", ");
  }

  private async broadcastPresets(deviceId: string) {
    const presets = await this.store.listPresets();
    for (const l of this.listeners) if (l.deviceId === deviceId) l.fn({ type: "presets", device_id: deviceId, presets });
  }

  /** Approvers hear about every request; others only about their own. */
  private broadcastApproval(a: Approval) {
    for (const l of this.listeners)
      if (l.deviceId === a.device_id && (this.canApprove(l.user) || a.requested_by === l.user.id)) l.fn({ type: "approval", device_id: a.device_id, approval: a });
  }
}

function checkChanges(changes: unknown): asserts changes is Values {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new ControlApiError(400, "changes must be an object.");
  const entries = Object.entries(changes as Record<string, unknown>);
  if (!entries.length) throw new ControlApiError(400, "changes is empty.");
  for (const [k, v] of entries) {
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(k)) throw new ControlApiError(400, `Bad key ${k}.`);
    if (!["number", "boolean", "string"].includes(typeof v)) throw new ControlApiError(400, `Bad value for ${k}.`);
  }
}

export type { Value };
