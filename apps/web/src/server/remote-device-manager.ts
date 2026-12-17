// The Go device manager over ConnectRPC (proto/radio/v1/radio.proto).
// Implements the same DeviceManager interface as the mock, so the Control
// API and the UI do not know which one they talk to.
//
// The proto has no RPC for the lease holder or the active alarms: the
// device manager sends both when a stream starts and whenever they change.
// This client keeps one background stream per device to track them, and
// reconnects when the device manager restarts.

import { Code, ConnectError, createClient, type Client, type Transport } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { timestampDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import * as pb from "@/generated/radio/v1/radio_pb";
import type {
  ActionResult,
  Actor,
  Alarm,
  Capabilities,
  Changeset,
  ChangesetResult,
  ConnectionState,
  ControlLease,
  Device,
  RadioEvent,
  RadioState,
  Value,
  Values,
  Violation,
} from "@/lib/types";
import {
  DeviceManagerError,
  type AcquireControlRequest,
  type AcquireControlResponse,
  type DeviceManager,
  type ExecuteActionRequest,
} from "./device-manager";

const RETRY_MS = 1000;

/** Lower-case name of a generated enum value: ConnectionState.ONLINE -> "online". */
function enumName(e: Record<number, string>, v: number): string {
  return (e[v] ?? "UNSPECIFIED").toLowerCase();
}

function enumValue<T extends number>(e: Record<string, string | number>, name: string | undefined): T {
  const v = name ? e[name.toUpperCase()] : undefined;
  return (typeof v === "number" ? v : 0) as T;
}

function iso(ts: Timestamp | undefined): string {
  return (ts ? timestampDate(ts) : new Date()).toISOString();
}

// ------------------------------------------------------------ values

export function valueFromPb(v: pb.Value | undefined): Value | undefined {
  switch (v?.kind.case) {
    case "intValue":
      return Number(v.kind.value);
    case "realValue":
    case "boolValue":
    case "enumValue":
    case "stringValue":
      return v.kind.value;
  }
  return undefined;
}

function valuesFromPb(m: { [k: string]: pb.Value }): Values {
  const out: Values = {};
  for (const [k, v] of Object.entries(m)) {
    const x = valueFromPb(v);
    if (x !== undefined) out[k] = x;
  }
  return out;
}

/**
 * Typed value for the wire. The catalog type decides int or real for a
 * number; whole numbers go as int and the device manager widens them for
 * real parameters. Enums and strings both go as enum_value when the key is
 * an enum, which the device manager accepts for either.
 */
export function valueToPb(v: Value): pb.Value["kind"] {
  if (typeof v === "boolean") return { case: "boolValue", value: v };
  if (typeof v === "string") return { case: "enumValue", value: v };
  if (Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER) return { case: "intValue", value: BigInt(v) };
  return { case: "realValue", value: v };
}

function changesToPb(changes: Values): { [k: string]: { kind: pb.Value["kind"] } } {
  const out: { [k: string]: { kind: pb.Value["kind"] } } = {};
  for (const [k, v] of Object.entries(changes)) out[k] = { kind: valueToPb(v) };
  return out;
}

function actorToPb(a: Actor) {
  return { type: enumValue<pb.ActorType>(pb.ActorType, a.type), id: a.id, onBehalfOf: a.on_behalf_of ?? "", runId: a.run_id ?? "" };
}

function actorFromPb(a: pb.Actor | undefined): Actor | undefined {
  if (!a) return undefined;
  const out: Actor = { type: enumName(pb.ActorType, a.type) as Actor["type"], id: a.id };
  if (a.onBehalfOf) out.on_behalf_of = a.onBehalfOf;
  if (a.runId) out.run_id = a.runId;
  return out;
}

function leaseFromPb(l: pb.ControlLease | undefined): ControlLease | null {
  if (!l || !l.holderId) return null;
  return { device_id: l.deviceId, holder_id: l.holderId, holder: actorFromPb(l.holder) ?? { type: "user", id: "?" }, expires_at: iso(l.expiresAt) };
}

function violationsFromPb(vs: pb.Violation[]): Violation[] {
  return vs.map((v) => {
    const out: Violation = { code: pb.ViolationCode[v.code] as Violation["code"], message: v.message };
    if (v.key) out.key = v.key;
    return out;
  });
}

function checksFromPb(cs: pb.VerificationCheck[]) {
  return cs.map((c) => (c.detail ? { check: c.check, passed: c.passed, detail: c.detail } : { check: c.check, passed: c.passed }));
}

function resultFromPb(r: pb.ChangesetResult | undefined): ChangesetResult {
  if (!r) throw new Error("device manager sent no result");
  const out: ChangesetResult = {
    changeset_id: r.changesetId,
    status: enumName(pb.ChangesetStatus, r.status) as ChangesetResult["status"],
    diff: r.diff.map((d) => {
      const e: ChangesetResult["diff"][number] = { key: d.key, after: valueFromPb(d.after) as Value, risk: enumName(pb.RiskTier, d.risk) as never };
      const before = valueFromPb(d.before);
      if (before !== undefined) e.before = before;
      return e;
    }),
    violations: violationsFromPb(r.violations),
    verification: checksFromPb(r.verification),
  };
  if (r.newVersion) out.new_version = Number(r.newVersion);
  return out;
}

function deviceFromPb(d: pb.Device | undefined): Device {
  if (!d) throw new Error("device manager sent no device");
  const s = d.safetyLimits;
  return {
    id: d.id,
    name: d.name,
    driver_id: d.driverId,
    profile_id: d.profileId,
    vendor: d.vendor,
    model: d.model,
    enabled: d.enabled,
    connection_state: enumName(pb.ConnectionState, d.connectionState) as ConnectionState,
    safety_limits: {
      tx_allowed: (s?.txAllowed ?? []).map((r) => ({
        min_hz: Number(r.minHz),
        max_hz: Number(r.maxHz),
        ...(r.label ? { label: r.label } : {}),
        ...(r.maxPowerW ? { max_power_w: r.maxPowerW } : {}),
      })),
      max_tx_power_w: s?.maxTxPowerW ?? 0,
      max_commands_per_second: s?.maxCommandsPerSecond ?? 0,
      swr_alarm: s?.swrAlarm ?? 0,
    },
  };
}

export function eventFromPb(e: pb.SubscribeResponse): RadioEvent | null {
  const base = { device_id: e.deviceId, time: iso(e.time) };
  const ev = e.event;
  switch (ev.case) {
    case "stateChanged": {
      const out: RadioEvent = {
        type: "state_changed",
        ...base,
        version: Number(ev.value.version),
        changes: valuesFromPb(ev.value.changes),
        source: enumName(pb.ChangeSource, ev.value.source) as never,
      };
      const actor = actorFromPb(ev.value.actor);
      if (actor) out.actor = actor;
      if (ev.value.changesetId) out.changeset_id = ev.value.changesetId;
      return out;
    }
    case "telemetry":
      return { type: "telemetry", ...base, meters: { ...ev.value.meters } };
    case "alarm":
      return {
        type: "alarm",
        ...base,
        code: ev.value.code,
        severity: enumName(pb.AlarmSeverity, ev.value.severity) as "minor" | "major" | "critical",
        active: ev.value.active,
        message: ev.value.message,
      };
    case "connectionChanged": {
      const out: RadioEvent = { type: "connection_changed", ...base, state: enumName(pb.ConnectionState, ev.value.state) as ConnectionState };
      if (ev.value.detail) out.detail = ev.value.detail;
      return out;
    }
    case "controlChanged":
      return { type: "control_changed", ...base, lease: leaseFromPb(ev.value.lease) };
  }
  return null; // keepalive
}

function translate(e: unknown): never {
  const err = ConnectError.from(e);
  if (err.code === Code.NotFound) throw new DeviceManagerError("NOT_FOUND", err.rawMessage);
  if (err.code === Code.InvalidArgument) throw new DeviceManagerError("INVALID_ARGUMENT", err.rawMessage);
  throw new DeviceManagerError("UNAVAILABLE", unavailableMessage(err));
}

function unavailableMessage(err: ConnectError): string {
  if (err.code === Code.Unauthenticated)
    return "The device manager refused the web app's token. Give both the same DEVICE_MANAGER_TOKEN.";
  if (err.code === Code.Unavailable && err.rawMessage.includes("capabilities")) return err.rawMessage;
  return `The device manager is not reachable (${err.rawMessage}). Is it running?`;
}

// ------------------------------------------------------------ client

interface Tracked {
  lease: ControlLease | null;
  alarms: Map<string, Alarm>;
  ready: Promise<void>;
  stop: () => void;
}

export interface RemoteOptions {
  /** e.g. http://127.0.0.1:50051 */
  baseUrl: string;
  /** Sent as "Authorization: Bearer <token>" (DEVICE_MANAGER_TOKEN). */
  token?: string;
  /** For tests. */
  transport?: Transport;
}

export class RemoteDeviceManager implements DeviceManager {
  private client: Client<typeof pb.RadioService>;
  private tracked = new Map<string, Tracked>();
  private closed = false;

  constructor(opts: RemoteOptions) {
    const token = opts.token;
    const transport =
      opts.transport ??
      createConnectTransport({
        baseUrl: opts.baseUrl,
        httpVersion: "1.1",
        interceptors: token
          ? [
              (next) => (req) => {
                req.header.set("Authorization", `Bearer ${token}`);
                return next(req);
              },
            ]
          : [],
      });
    this.client = createClient(pb.RadioService, transport);
  }

  /** Stops the background streams. */
  close() {
    this.closed = true;
    for (const t of this.tracked.values()) t.stop();
    this.tracked.clear();
  }

  async listDevices(): Promise<Device[]> {
    try {
      const res = await this.client.listDevices({});
      return res.devices.map(deviceFromPb);
    } catch (e) {
      translate(e);
    }
  }

  async getDevice(deviceId: string): Promise<Device> {
    try {
      const res = await this.client.getDevice({ deviceId });
      return deviceFromPb(res.device);
    } catch (e) {
      translate(e);
    }
  }

  async getCapabilities(deviceId: string): Promise<Capabilities> {
    try {
      const res = await this.client.getCapabilities({ deviceId });
      return JSON.parse(res.capabilitiesJson) as Capabilities;
    } catch (e) {
      translate(e);
    }
  }

  async getState(deviceId: string): Promise<RadioState> {
    try {
      const res = await this.client.getState({ deviceId });
      return { version: Number(res.version), values: valuesFromPb(res.params), meters: { ...res.meters } };
    } catch (e) {
      translate(e);
    }
  }

  async getLease(deviceId: string): Promise<ControlLease | null> {
    const t = this.track(deviceId);
    await t.ready;
    if (t.lease && Date.parse(t.lease.expires_at) <= Date.now()) return null;
    return t.lease;
  }

  /** Active alarms, from the background stream (all tracked devices when no id is given). */
  getAlarms(deviceId?: string): Alarm[] {
    const out: Alarm[] = [];
    for (const [id, t] of this.tracked) if (!deviceId || id === deviceId) out.push(...t.alarms.values());
    return out;
  }

  async validateChangeset(cs: Changeset, controlToken?: string): Promise<ChangesetResult> {
    try {
      const res = await this.client.validateChangeset({ changeset: this.changeset(cs, controlToken) });
      return resultFromPb(res.result);
    } catch (e) {
      translate(e);
    }
  }

  async applyChangeset(cs: Changeset, controlToken?: string): Promise<ChangesetResult> {
    try {
      const res = await this.client.applyChangeset({ changeset: this.changeset(cs, controlToken) });
      return resultFromPb(res.result);
    } catch (e) {
      translate(e);
    }
  }

  private changeset(cs: Changeset, controlToken?: string) {
    return {
      deviceId: cs.radio_id,
      expectedVersion: BigInt(cs.expected_version),
      changes: changesToPb(cs.changes),
      reason: cs.reason ?? "",
      actor: actorToPb(cs.actor),
      controlToken: controlToken ?? "",
    };
  }

  async executeAction(req: ExecuteActionRequest): Promise<ActionResult> {
    try {
      const res = await this.client.executeAction({
        deviceId: req.device_id,
        action: req.action,
        argsJson: req.args ? JSON.stringify(req.args) : "",
        actor: actorToPb(req.actor),
        controlToken: req.control_token ?? "",
        reason: req.reason ?? "",
      });
      const out: ActionResult = { ok: res.ok, violations: violationsFromPb(res.violations), verification: checksFromPb(res.verification) };
      if (res.resultJson) {
        try {
          out.result = JSON.parse(res.resultJson) as Record<string, unknown>;
        } catch {
          // A driver sent something that is not JSON: leave it out.
        }
      }
      return out;
    } catch (e) {
      translate(e);
    }
  }

  async acquireControl(req: AcquireControlRequest): Promise<AcquireControlResponse> {
    try {
      const res = await this.client.acquireControl({
        deviceId: req.device_id,
        actor: actorToPb(req.actor),
        holderId: req.holder_id,
        ttlSeconds: req.ttl_seconds ?? 0,
        force: req.force ?? false,
      });
      const lease = leaseFromPb(res.lease);
      const t = this.tracked.get(req.device_id);
      if (t && res.granted) t.lease = lease;
      const out: AcquireControlResponse = { granted: res.granted, lease };
      if (res.controlToken) out.control_token = res.controlToken;
      return out;
    } catch (e) {
      translate(e);
    }
  }

  async releaseControl(deviceId: string, controlToken: string): Promise<void> {
    try {
      await this.client.releaseControl({ deviceId, controlToken });
    } catch (e) {
      translate(e);
    }
  }

  subscribe(deviceIds: string[], wantMeters: boolean, onEvent: (e: RadioEvent) => void): () => void {
    for (const id of deviceIds) this.track(id);
    return this.stream(deviceIds, wantMeters, onEvent);
  }

  /**
   * Runs a Subscribe stream until stopped, reconnecting after failures.
   * While the device manager is unreachable the devices show as offline.
   */
  private stream(deviceIds: string[], wantMeters: boolean, onEvent: (e: RadioEvent) => void, onDown?: () => void): () => void {
    const ac = new AbortController();
    let wasDown = false;
    const run = async () => {
      while (!ac.signal.aborted && !this.closed) {
        try {
          for await (const msg of this.client.subscribe({ deviceIds, wantMeters }, { signal: ac.signal })) {
            const e = eventFromPb(msg);
            wasDown = false;
            if (e) onEvent(e);
          }
        } catch (err) {
          if (ac.signal.aborted) return;
          const ce = ConnectError.from(err);
          if (ce.code === Code.NotFound) {
            onDown?.();
            return;
          }
          if (!wasDown) {
            wasDown = true;
            const time = new Date().toISOString();
            for (const id of deviceIds)
              onEvent({ type: "connection_changed", device_id: id, time, state: "offline", detail: "The device manager is not reachable." });
          }
        }
        onDown?.();
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    };
    void run();
    return () => ac.abort();
  }

  private track(deviceId: string): Tracked {
    let t = this.tracked.get(deviceId);
    if (t) return t;
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => (resolveReady = r));
    // Never hold a page load for long if the device manager is down.
    const timer = setTimeout(resolveReady, 1500);
    const done = () => {
      clearTimeout(timer);
      resolveReady();
    };
    const tracked: Tracked = { lease: null, alarms: new Map(), ready, stop: () => {} };
    tracked.stop = this.stream(
      [deviceId],
      false,
      (e) => {
        if (e.type === "control_changed") {
          tracked.lease = e.lease;
          // The snapshot sends connection, control, then active alarms.
          setTimeout(done, 50);
        }
        if (e.type === "alarm") {
          if (e.active) tracked.alarms.set(e.code, { code: e.code, severity: e.severity, message: e.message });
          else tracked.alarms.delete(e.code);
        }
      },
      done,
    );
    this.tracked.set(deviceId, tracked);
    return tracked;
  }
}
