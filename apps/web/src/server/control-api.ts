// Control API core: the single path every client takes to the radio
// (rule 1 in docs/architecture.md). Route handlers in src/app/api are thin
// wrappers around this class.
//
// It applies the access policy (packages/radio-model/policy), asks for
// confirmation on transmitting changes, holds control leases per browser
// session, keeps presets and the audit log, and fans events out to clients.
// Milestone 1 keeps presets and audit in memory; Milestone 4 moves them to
// Postgres behind the same methods.

import { createHash, randomUUID } from "node:crypto";
import type {
  ActionResult,
  Actor,
  Alarm,
  ChangesetResult,
  ControlLease,
  Device,
  Capabilities,
  Model,
  RadioEvent,
  RadioState,
  Risk,
  Role,
  Value,
  Values,
  Violation,
} from "@/lib/types";
import type { DeviceManager } from "./device-manager";

export interface LocalUser {
  id: string;
  name: string;
  role: Role;
  licensed: boolean;
}

export interface Preset {
  id: string;
  name: string;
  values: Values;
  created_at: string;
  updated_at: string;
  builtin?: boolean;
}

export interface AuditEntry {
  id: string;
  time: string;
  actor: Actor;
  kind: "changeset" | "action" | "control";
  status: string;
  summary: string;
  changes?: Values;
  action?: string;
  diff?: ChangesetResult["diff"];
  violations: Violation[];
  reason?: string;
  preset_id?: string;
}

export type ControlEvent =
  | RadioEvent
  | { type: "audit"; device_id: string; entry: AuditEntry }
  | { type: "presets"; device_id: string; presets: Preset[] };

export interface Snapshot {
  device: Device;
  capabilities: Capabilities;
  state: RadioState;
  lease: ControlLease | null;
  alarms: Alarm[];
  presets: Preset[];
  audit: AuditEntry[];
  user: LocalUser;
}

export interface ChangeRequest {
  device_id: string;
  session: string;
  changes: Values;
  expected_version: number;
  reason?: string;
  preset_id?: string;
  /** The operator confirmed a transmitting change. */
  confirm?: boolean;
  dry_run?: boolean;
}

export interface ChangeResponse {
  result: ChangesetResult;
  /** Transmitting changes need the operator to confirm; resend with confirm: true. */
  confirmation_required?: boolean;
}

export interface ActionRequest {
  device_id: string;
  session: string;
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
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class ControlApi {
  private tokens = new Map<string, string>(); // holder id -> control token
  private audit: AuditEntry[] = [];
  private presets = new Map<string, Preset>();
  private listeners = new Set<{ deviceId: string; fn: (e: ControlEvent) => void }>();
  private readonly risks: Map<string, Risk>;

  constructor(
    private readonly dm: DeviceManager,
    private readonly model: Model,
    readonly user: LocalUser,
    seedPresets: Omit<Preset, "created_at" | "updated_at">[] = [],
  ) {
    this.risks = new Map([
      ...model.catalog.params.map((p) => [p.key, p.risk] as const),
      ...model.catalog.actions.map((a) => [a.name, a.risk] as const),
    ]);
    const t = new Date().toISOString();
    for (const p of seedPresets) this.presets.set(p.id, { ...p, created_at: t, updated_at: t });
  }

  get actor(): Actor {
    return { type: "user", id: this.user.id };
  }

  /** Stable, non-secret id for a browser session; shown in leases instead of the session itself. */
  holderId(session: string): string {
    return `web-${createHash("sha256").update(session).digest("hex").slice(0, 12)}`;
  }

  async snapshot(deviceId: string): Promise<Snapshot> {
    const [device, capabilities, state, lease] = await Promise.all([
      this.dm.getDevice(deviceId),
      this.dm.getCapabilities(deviceId),
      this.dm.getState(deviceId),
      this.dm.getLease(deviceId),
    ]);
    const alarms = "getAlarms" in this.dm ? (this.dm as unknown as { getAlarms(): Alarm[] }).getAlarms() : [];
    return { device, capabilities, state, lease, alarms, presets: this.listPresets(), audit: this.audit.slice(0, 50), user: this.user };
  }

  listDevices() {
    return this.dm.listDevices();
  }

  // ------------------------------------------------------------ changes

  async change(req: ChangeRequest): Promise<ChangeResponse> {
    checkChanges(req.changes);
    if (!Number.isInteger(req.expected_version) || req.expected_version < 0)
      throw new ControlApiError(400, "expected_version must be a non-negative integer.");

    const changeset = {
      radio_id: req.device_id,
      expected_version: req.expected_version,
      changes: req.changes,
      actor: this.actor,
      ...(req.reason ? { reason: req.reason.slice(0, 500) } : {}),
      ...(req.preset_id ? { preset_id: req.preset_id } : {}),
    };

    const forbidden = Object.keys(req.changes).flatMap((k) => this.policyViolation(k));
    if (forbidden.length) return this.rejected(changeset.changes, forbidden, req);

    const token = await this.ensureControl(req.device_id, req.session);
    if (!token) return this.rejected(changeset.changes, [await this.noControl(req.device_id)], req);

    const dry = await this.dm.validateChangeset(changeset, token);
    if (dry.status === "rejected") {
      this.record({ kind: "changeset", status: "rejected", changes: req.changes, diff: dry.diff, violations: dry.violations, reason: req.reason, preset_id: req.preset_id });
      return { result: dry };
    }
    if (this.needsConfirmation(req.changes) && !req.confirm) return { result: dry, confirmation_required: true };
    if (req.dry_run) return { result: dry };

    const result = await this.dm.applyChangeset(changeset, token);
    this.record({ kind: "changeset", status: result.status, changes: req.changes, diff: result.diff, violations: result.violations, reason: req.reason, preset_id: req.preset_id });
    return { result };
  }

  async action(req: ActionRequest): Promise<ActionResponse> {
    if (typeof req.action !== "string" || !req.action) throw new ControlApiError(400, "action is required.");
    const forbidden = this.policyViolation(req.action);
    if (forbidden.length) return this.actionRejected(req, forbidden);
    const tier = this.risks.get(req.action);
    if (tier && this.model.policy.tiers[tier]?.user_confirmation && !req.confirm)
      return { result: { ok: false, violations: [] }, confirmation_required: true };

    const token = await this.ensureControl(req.device_id, req.session);
    if (!token) return this.actionRejected(req, [await this.noControl(req.device_id)]);

    const result = await this.dm.executeAction({
      device_id: req.device_id,
      action: req.action,
      args: req.args,
      actor: this.actor,
      control_token: token,
      reason: req.reason,
    });
    this.record({ kind: "action", action: req.action, status: result.ok ? "done" : "rejected", violations: result.violations, reason: req.reason });
    return { result };
  }

  // ------------------------------------------------------------ control

  async takeControl(deviceId: string, session: string, force = false): Promise<{ granted: boolean; lease: ControlLease | null }> {
    const holder = this.holderId(session);
    const current = await this.dm.getLease(deviceId);
    // Taking over from yourself (another tab or device) is fine; from someone else needs admin.
    const mayForce = force && (this.user.role === "admin" || current?.holder.id === this.user.id);
    const res = await this.dm.acquireControl({
      device_id: deviceId,
      actor: this.actor,
      holder_id: holder,
      ttl_seconds: this.model.policy.control_lease.default_ttl_seconds,
      force: mayForce,
    });
    if (res.granted && res.control_token) {
      this.tokens.set(holder, res.control_token);
      if (current?.holder_id !== holder) this.record({ kind: "control", status: "granted", violations: [] });
    }
    return { granted: res.granted, lease: res.lease };
  }

  async releaseControl(deviceId: string, session: string) {
    const holder = this.holderId(session);
    const token = this.tokens.get(holder);
    if (!token) return;
    await this.dm.releaseControl(deviceId, token);
    this.tokens.delete(holder);
    this.record({ kind: "control", status: "released", violations: [] });
  }

  // ------------------------------------------------------------ presets

  listPresets(): Preset[] {
    return [...this.presets.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async savePreset(deviceId: string, name: string, groups: PresetGroup[]): Promise<Preset> {
    const clean = typeof name === "string" ? name.trim() : "";
    if (!clean || clean.length > 60) throw new ControlApiError(400, "Give the preset a name of up to 60 characters.");
    if (!Array.isArray(groups) || !groups.length || groups.some((g) => !PRESET_GROUPS.includes(g)))
      throw new ControlApiError(400, `groups must be some of ${PRESET_GROUPS.join(", ")}.`);
    const [state, caps] = await Promise.all([this.dm.getState(deviceId), this.dm.getCapabilities(deviceId)]);
    const values: Values = {};
    for (const p of this.model.catalog.params) {
      if (!groups.includes(p.group as PresetGroup) || PRESET_EXCLUDED.has(p.key)) continue;
      if (caps.params[p.key]?.access !== "rw" || state.values[p.key] === undefined) continue;
      if (p.key === "tx.freq_hz" && !state.values["split.enabled"]) continue;
      values[p.key] = state.values[p.key];
    }
    const existing = [...this.presets.values()].find((p) => p.name.toLowerCase() === clean.toLowerCase() && !p.builtin);
    const t = new Date().toISOString();
    const preset: Preset = existing
      ? { ...existing, values, updated_at: t }
      : { id: `preset_${randomUUID().slice(0, 8)}`, name: clean, values, created_at: t, updated_at: t };
    this.presets.set(preset.id, preset);
    this.broadcastPresets(deviceId);
    return preset;
  }

  deletePreset(deviceId: string, id: string) {
    if (!this.presets.delete(id)) throw new ControlApiError(404, "No such preset.");
    this.broadcastPresets(deviceId);
  }

  async recallPreset(req: Omit<ChangeRequest, "changes" | "reason" | "preset_id"> & { preset_id: string }): Promise<ChangeResponse> {
    const preset = this.presets.get(req.preset_id);
    if (!preset) throw new ControlApiError(404, "No such preset.");
    return this.change({ ...req, changes: preset.values, reason: `Recall preset: ${preset.name}`, preset_id: preset.id });
  }

  // ------------------------------------------------------------- events

  subscribe(deviceId: string, fn: (e: ControlEvent) => void): () => void {
    const l = { deviceId, fn };
    this.listeners.add(l);
    const off = this.dm.subscribe([deviceId], true, fn);
    return () => {
      off();
      this.listeners.delete(l);
    };
  }

  // ----------------------------------------------------------- internals

  private policyViolation(key: string): Violation[] {
    const tier = this.risks.get(key);
    if (!tier) return []; // unknown keys: the device manager reports UNKNOWN_KEY
    const rule = this.model.policy.tiers[tier];
    if (!rule.user_roles.includes(this.user.role))
      return [{ key, code: "FORBIDDEN", message: tier === "system" ? "Only an admin can do this." : `Your role (${this.user.role}) cannot change this.` }];
    if (rule.requires_licensed_operator && !this.user.licensed)
      return [{ key, code: "FORBIDDEN", message: "Only a licensed operator can change transmit settings." }];
    return [];
  }

  /** Transmitting changes need a confirm, except switching PTT off (always safe). */
  private needsConfirmation(changes: Values): boolean {
    return Object.entries(changes).some(([k, v]) => {
      const tier = this.risks.get(k);
      if (!tier || !this.model.policy.tiers[tier]?.user_confirmation) return false;
      return !(k === "ptt" && v === false);
    });
  }

  private async ensureControl(deviceId: string, session: string): Promise<string | null> {
    const res = await this.takeControl(deviceId, session);
    return res.granted ? (this.tokens.get(this.holderId(session)) ?? null) : null;
  }

  private async noControl(deviceId: string): Promise<Violation> {
    const lease = await this.dm.getLease(deviceId);
    const who = lease?.holder.id === this.user.id ? "Another of your sessions" : (lease?.holder.id ?? "Someone else");
    return { code: "NO_CONTROL", message: `${who} has control of this radio. Take control to make changes.` };
  }

  private rejected(changes: Values, violations: Violation[], req: ChangeRequest): ChangeResponse {
    this.record({ kind: "changeset", status: "rejected", changes, violations, reason: req.reason, preset_id: req.preset_id });
    return { result: { status: "rejected", diff: [], violations } };
  }

  private actionRejected(req: ActionRequest, violations: Violation[]): ActionResponse {
    this.record({ kind: "action", action: req.action, status: "rejected", violations, reason: req.reason });
    return { result: { ok: false, violations } };
  }

  private record(e: Omit<AuditEntry, "id" | "time" | "actor" | "summary">) {
    const entry: AuditEntry = {
      id: randomUUID(),
      time: new Date().toISOString(),
      actor: this.actor,
      summary: this.summarize(e),
      ...e,
    };
    this.audit.unshift(entry);
    if (this.audit.length > 300) this.audit.length = 300;
    for (const l of this.listeners) l.fn({ type: "audit", device_id: l.deviceId, entry });
  }

  private summarize(e: Omit<AuditEntry, "id" | "time" | "actor" | "summary">): string {
    if (e.kind === "control") return e.status === "released" ? "Released control" : "Took control";
    if (e.kind === "action") {
      const a = this.model.catalog.actions.find((x) => x.name === e.action);
      return a?.label ?? String(e.action);
    }
    if (e.preset_id) return e.reason ?? "Recall preset";
    const labels = Object.keys(e.changes ?? {}).map((k) => this.model.catalog.params.find((p) => p.key === k)?.label ?? k);
    return labels.join(", ");
  }

  private broadcastPresets(deviceId: string) {
    const presets = this.listPresets();
    for (const l of this.listeners) if (l.deviceId === deviceId) l.fn({ type: "presets", device_id: deviceId, presets });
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
