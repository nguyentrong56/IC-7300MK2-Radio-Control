// In-memory stand-in for the Go device manager (Milestone 1).
//
// It implements the same DeviceManager interface and the same safety kernel
// the real one will have (capabilities, band plan, power limit, version
// check, control lease, rate limit, read-back verify and rollback, TX
// timeout), and it simulates an IC-7300MK2 well enough to operate: VFOs,
// memories, an S-meter with band activity, TX meters, antenna SWR and the
// antenna tuner.

import { randomUUID } from "node:crypto";
import { checkValue, findRange, formatMHz } from "@/lib/radio";
import type {
  ActionResult,
  Alarm,
  Capabilities,
  CatalogParam,
  ChangeSource,
  Changeset,
  ChangesetResult,
  ControlLease,
  Device,
  DiffEntry,
  Model,
  RadioEvent,
  RadioState,
  Value,
  Values,
  Actor,
  Violation,
} from "@/lib/types";
import {
  DeviceManagerError,
  type AcquireControlRequest,
  type AcquireControlResponse,
  type DeviceManager,
  type ExecuteActionRequest,
} from "../device-manager";
import { antennaSwr, noiseFloorDbm, stationInPassband } from "./signals";

export interface MockOptions {
  deviceId?: string;
  name?: string;
  /** The radio to play (a profile's capabilities); default the IC-7300MK2. */
  capabilities?: Capabilities;
  now?: () => number;
  random?: () => number;
  /** Run the internal clock (meters, tuning, TX timeout). Off in tests, which call tick(). */
  autoTick?: boolean;
  tickMs?: number;
  /** PTT is released after this long. */
  txTimeoutMs?: number;
  tuneMs?: number;
  /** Keys whose read-back fails after a write, to exercise rollback. */
  failReadback?: Set<string>;
}

type Subscriber = { ids: string[]; meters: boolean; fn: (e: RadioEvent) => void };

/** Read-only status: changes are announced but do not move the state version. */
const STATUS_KEYS = new Set(["status.transmitting", "status.squelch_open", "radio.powered"]);
const VOICE_MODES = new Set(["LSB", "USB", "AM", "FM"]);

export function initialValues(): Values {
  return {
    "rx.freq_hz": 14200000,
    "tx.freq_hz": 14074000,
    "vfo.active": "A",
    "split.enabled": false,
    "rit.enabled": false,
    "rit.offset_hz": 0,
    "xit.enabled": false,
    "memory.channel": 1,
    mode: "USB",
    "mode.data": false,
    "rx.filter": "FIL2",
    "rx.bandwidth_hz": 2400,
    "rx.af_gain_pct": 35,
    "rx.rf_gain_pct": 100,
    "rx.squelch_pct": 0,
    "rx.agc": "MID",
    "rx.preamp": "AMP1",
    "rx.atten_db": 0,
    "rx.nb.enabled": false,
    "rx.nb.level_pct": 50,
    "rx.nr.enabled": false,
    "rx.nr.level_pct": 40,
    "rx.notch.auto": false,
    "rx.notch.manual": false,
    "tx.power_w": 50,
    "tx.mic_gain_pct": 50,
    "tx.comp.enabled": false,
    "tx.comp.level_pct": 30,
    "tx.vox.enabled": false,
    "atu.enabled": false,
    ptt: false,
    "status.transmitting": false,
    "status.squelch_open": true,
    "radio.powered": true,
  };
}

export class MockDeviceManager implements DeviceManager {
  readonly id: string;
  private readonly name: string;
  private readonly caps: Capabilities;
  private readonly params: Map<string, CatalogParam>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly txTimeoutMs: number;
  private readonly tuneMs: number;
  private readonly failReadback: Set<string>;

  private version = 1;
  private values: Values = initialValues();
  private otherMode = "USB";
  private memories = new Map<number, { freq: number; mode: string }>([
    [1, { freq: 14074000, mode: "USB" }],
    [2, { freq: 7074000, mode: "USB" }],
    [3, { freq: 7185000, mode: "LSB" }],
    [4, { freq: 10000000, mode: "AM" }],
    [5, { freq: 14025000, mode: "CW" }],
  ]);
  private meters: Record<string, number> = {};
  private lease: { token: string; lease: ControlLease; expiresAt: number } | null = null;
  private subs = new Set<Subscriber>();
  private tx: { source: "ptt" | "tune"; since: number; until?: number; actor?: Actor } | null = null;
  private tunedHz: number | null = null;
  private paTemp = 31;
  private commandTimes: number[] = [];
  private alarms = new Map<string, Alarm>();
  private phase = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly model: Model,
    opts: MockOptions = {},
  ) {
    this.id = opts.deviceId ?? "hf-1";
    this.name = opts.name ?? "HF station";
    this.caps = opts.capabilities ?? model.capabilities;
    this.params = new Map(model.catalog.params.map((p) => [p.key, p]));
    this.values = fitValues(this.values, this.caps);
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.txTimeoutMs = opts.txTimeoutMs ?? 120_000;
    this.tuneMs = opts.tuneMs ?? 2_500;
    this.failReadback = opts.failReadback ?? new Set();
    this.computeMeters();
    if (opts.autoTick) {
      this.timer = setInterval(() => this.tick(), opts.tickMs ?? 200);
      this.timer.unref?.();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------- devices

  async listDevices(): Promise<Device[]> {
    return [this.deviceInfo()];
  }

  async getDevice(deviceId: string): Promise<Device> {
    this.mustBe(deviceId);
    return this.deviceInfo();
  }

  async getCapabilities(deviceId: string): Promise<Capabilities> {
    this.mustBe(deviceId);
    return this.caps;
  }

  async getState(deviceId: string): Promise<RadioState> {
    this.mustBe(deviceId);
    return { version: this.version, values: { ...this.values }, meters: { ...this.meters } };
  }

  async getLease(deviceId: string): Promise<ControlLease | null> {
    this.mustBe(deviceId);
    this.expireLease();
    return this.lease?.lease ?? null;
  }

  getAlarms(): Alarm[] {
    return [...this.alarms.values()];
  }

  // ---------------------------------------------------------- changesets

  async validateChangeset(cs: Changeset, controlToken?: string): Promise<ChangesetResult> {
    this.mustBe(cs.radio_id);
    const { violations, diff } = this.check(cs, controlToken, false);
    return { changeset_id: newId("cs"), status: violations.length ? "rejected" : "validated", diff, violations };
  }

  async applyChangeset(cs: Changeset, controlToken?: string): Promise<ChangesetResult> {
    this.mustBe(cs.radio_id);
    const changesetId = newId("cs");
    const { violations, diff, next, otherMode } = this.check(cs, controlToken, true);
    if (violations.length) return { changeset_id: changesetId, status: "rejected", diff, violations };
    if (diff.length === 0)
      return { changeset_id: changesetId, status: "applied", diff, violations, new_version: this.version, verification: [] };

    const before = { ...this.values };
    const beforeOther = this.otherMode;
    this.write(next, otherMode, cs.actor);
    this.version++;
    this.emitState(diffValues(diff, this.values), "client", cs.actor, changesetId);

    // Read back every written key and compare.
    const verification = diff.map((d) => {
      const passed = !this.failReadback.has(d.key) && this.values[d.key] === d.after;
      return { check: `read back ${d.key}`, passed, detail: passed ? undefined : "radio reported a different value" };
    });
    if (verification.every((v) => v.passed)) {
      return { changeset_id: changesetId, status: "applied", diff, violations, new_version: this.version, verification };
    }

    // Roll back to the values before the changeset.
    this.write(before, beforeOther, { type: "system", id: "rollback" });
    this.version++;
    this.emitState(
      Object.fromEntries(diff.map((d) => [d.key, this.values[d.key]])),
      "rollback",
      { type: "system", id: "rollback" },
      changesetId,
    );
    verification.push({ check: "rollback", passed: true, detail: "previous values restored" });
    return { changeset_id: changesetId, status: "rolled_back", diff, violations, new_version: this.version, verification };
  }

  /** Someone turned a knob on the radio itself. No lease, no version check. */
  simulatePanel(changes: Values) {
    const violations: Violation[] = [];
    const valid: Values = {};
    for (const [key, v] of Object.entries(changes)) {
      const p = this.params.get(key);
      const cap = this.caps.params[key];
      const bad = !p || !cap ? { key, code: "UNSUPPORTED" as const, message: `${key} is not supported` } : checkValue(p, cap, v, String(this.values.mode));
      if (bad) violations.push(bad);
      else valid[key] = v;
    }
    if (violations.length) return violations;
    const { next, otherMode } = this.project(valid);
    const changed = Object.keys(next).filter((k) => next[k] !== this.values[k]);
    if (!changed.length) return [];
    this.write(next, otherMode, undefined);
    this.version++;
    this.emitState(Object.fromEntries(changed.map((k) => [k, this.values[k]])), "radio_panel");
    return [];
  }

  // ------------------------------------------------------------- actions

  async executeAction(req: ExecuteActionRequest): Promise<ActionResult> {
    this.mustBe(req.device_id);
    const fail = (v: Violation): ActionResult => ({ ok: false, violations: [v] });
    const action = this.model.catalog.actions.find((a) => a.name === req.action);
    if (!action) return fail({ code: "UNKNOWN_KEY", message: `Unknown action ${req.action}.` });
    if (!this.caps.actions.includes(action.name))
      return fail({ code: "UNSUPPORTED", message: `${this.caps.identity.model} cannot ${action.label.toLowerCase()}.` });
    if (!this.holds(req.control_token)) return fail(this.noControl());
    if (this.rateLimited()) return fail(rateLimited());
    if (action.name !== "radio.power_on" && !this.values["radio.powered"])
      return fail({ code: "NOT_CONNECTED", message: "The radio is switched off. Power it on first." });

    switch (action.name) {
      case "atu.tune": {
        if (this.tx) return fail({ code: "INVALID_VALUE", message: "The radio is already transmitting." });
        const hz = txHz(this.values);
        const bp = this.bandPlanViolation(hz, "atu.tune");
        if (bp) return { ok: false, violations: [bp] };
        this.tx = { source: "tune", since: this.now(), until: this.now() + this.tuneMs, actor: req.actor };
        this.syncTransmitting();
        return { ok: true, violations: [], result: { duration_ms: this.tuneMs, freq_hz: hz } };
      }
      case "vfo.equalize":
      case "vfo.swap": {
        const next = { ...this.values };
        let other = this.otherMode;
        if (action.name === "vfo.equalize") {
          next["tx.freq_hz"] = next["rx.freq_hz"];
          other = String(next.mode);
        } else {
          [next["rx.freq_hz"], next["tx.freq_hz"]] = [next["tx.freq_hz"], next["rx.freq_hz"]];
          [next.mode, other] = [other, String(next.mode)];
        }
        const changed = Object.keys(next).filter((k) => next[k] !== this.values[k]);
        this.write(next, other, req.actor);
        if (changed.length) {
          this.version++;
          this.emitState(Object.fromEntries(changed.map((k) => [k, this.values[k]])), "client", req.actor);
        }
        return { ok: true, violations: [], result: { new_version: this.version } };
      }
      case "memory.write": {
        const ch = Number((req.args ?? {}).channel);
        const range = this.caps.memory_channels;
        if (!Number.isInteger(ch) || !range || ch < range.first || ch > range.last)
          return fail({ code: "OUT_OF_RANGE", message: `Channel must be ${range?.first}–${range?.last}.` });
        this.memories.set(ch, { freq: Number(this.values["rx.freq_hz"]), mode: String(this.values.mode) });
        return { ok: true, violations: [], result: { channel: ch } };
      }
      case "radio.power_off": {
        this.tx = null;
        const changes: Values = { "radio.powered": false, ...(this.values.ptt ? { ptt: false } : {}) };
        Object.assign(this.values, changes);
        if ("ptt" in changes) this.version++;
        this.syncTransmitting();
        this.computeMeters();
        this.emitState(changes, "client", req.actor);
        return { ok: true, violations: [] };
      }
      case "radio.power_on": {
        if (this.values["radio.powered"]) return { ok: true, violations: [] };
        this.values["radio.powered"] = true;
        this.emitState({ "radio.powered": true }, "client", req.actor);
        return { ok: true, violations: [] };
      }
    }
    return fail({ code: "UNSUPPORTED", message: `${action.label} is not simulated.` });
  }

  // --------------------------------------------------------------- lease

  async acquireControl(req: AcquireControlRequest): Promise<AcquireControlResponse> {
    this.mustBe(req.device_id);
    this.expireLease();
    const ttl = Math.min(req.ttl_seconds ?? 300, 3600);
    const current = this.lease;
    if (current && current.lease.holder_id !== req.holder_id && !req.force) {
      return { granted: false, lease: current.lease };
    }
    const expiresAt = this.now() + ttl * 1000;
    const token = current && current.lease.holder_id === req.holder_id ? current.token : newId("ctl");
    const lease: ControlLease = {
      device_id: this.id,
      holder_id: req.holder_id,
      holder: req.actor,
      expires_at: new Date(expiresAt).toISOString(),
    };
    this.lease = { token, lease, expiresAt };
    if (!current || current.lease.holder_id !== req.holder_id) this.emit({ type: "control_changed", device_id: this.id, time: this.iso(), lease });
    return { granted: true, control_token: token, lease };
  }

  async releaseControl(deviceId: string, controlToken: string): Promise<void> {
    this.mustBe(deviceId);
    if (this.lease?.token !== controlToken) return;
    this.lease = null;
    if (this.values.ptt) this.unkey("safety", { type: "system", id: "control-released" });
    this.emit({ type: "control_changed", device_id: this.id, time: this.iso(), lease: null });
  }

  // -------------------------------------------------------------- events

  subscribe(deviceIds: string[], wantMeters: boolean, onEvent: (e: RadioEvent) => void): () => void {
    const sub: Subscriber = { ids: deviceIds, meters: wantMeters, fn: onEvent };
    this.subs.add(sub);
    return () => this.subs.delete(sub);
  }

  /** Advance the simulation by one step: tuning, TX timeout, meters, alarms, lease expiry. */
  tick() {
    const now = this.now();
    this.phase++;

    if (this.tx?.source === "tune" && this.tx.until !== undefined && now >= this.tx.until) {
      this.tunedHz = txHz(this.values);
      this.tx = null;
      this.syncTransmitting();
      if (!this.values["atu.enabled"]) {
        this.values["atu.enabled"] = true;
        this.version++;
        this.emitState({ "atu.enabled": true }, "poll");
      }
    }
    if (this.tx?.source === "ptt" && now - this.tx.since >= this.txTimeoutMs) {
      this.unkey("safety", { type: "system", id: "tx-timeout" });
    }
    this.expireLease();
    this.computeMeters();
    this.updateAlarms();
    this.emit({ type: "telemetry", device_id: this.id, time: this.iso(), meters: { ...this.meters } });
  }

  // ------------------------------------------------------------ internals

  private check(cs: Changeset, token: string | undefined, forApply: boolean) {
    const violations: Violation[] = [];
    const valid: Values = {};
    if (!this.values["radio.powered"]) violations.push({ code: "NOT_CONNECTED", message: "The radio is switched off. Power it on first." });
    if (!this.holds(token)) violations.push(this.noControl());
    if (cs.expected_version !== this.version)
      violations.push({
        code: "VERSION_CONFLICT",
        message: `The radio changed after you loaded it (version ${cs.expected_version}, now ${this.version}).`,
      });
    if (forApply && this.rateLimited()) violations.push(rateLimited());
    if (Object.keys(cs.changes).length === 0) violations.push({ code: "INVALID_VALUE", message: "Nothing to change." });

    const mode = typeof cs.changes.mode === "string" ? cs.changes.mode : String(this.values.mode);
    for (const [key, v] of Object.entries(cs.changes)) {
      const p = this.params.get(key);
      if (!p) {
        violations.push({ key, code: "UNKNOWN_KEY", message: `${key} is not a known setting.` });
        continue;
      }
      const cap = this.caps.params[key];
      if (!cap) {
        violations.push({ key, code: "UNSUPPORTED", message: `The ${this.caps.identity.model} has no ${p.label}.` });
        continue;
      }
      if (p.access === "ro" || cap.access === "ro") {
        violations.push({ key, code: "READ_ONLY", message: `${p.label} is read-only.` });
        continue;
      }
      const bad = checkValue(p, cap, v, mode);
      if (bad) {
        violations.push(bad);
        continue;
      }
      if (key === "tx.power_w" && (v as number) > this.model.safety_limits.max_tx_power_w) {
        violations.push({ key, code: "POWER_LIMIT", message: `TX power is limited to ${this.model.safety_limits.max_tx_power_w} W.` });
        continue;
      }
      if (key === "memory.channel" && !this.memories.has(v as number)) {
        violations.push({ key, code: "INVALID_VALUE", message: `Memory channel ${v} is empty.` });
        continue;
      }
      valid[key] = v;
    }

    const { next, otherMode } = this.project(valid);

    // AM limits carrier power; the radio lowers it when the mode changes.
    const powerCap = this.caps.params["tx.power_w"];
    if (powerCap && !("tx.power_w" in valid)) {
      const max = powerCap.per_mode?.[String(next.mode)]?.max ?? powerCap.max;
      if (max !== undefined && Number(next["tx.power_w"]) > max) next["tx.power_w"] = max;
    }

    // Band plan: refuse anything that would transmit, or prepare to, outside it.
    const hz = txHz(next);
    const keying = next.ptt === true;
    const transmitting = keying || this.tx !== null;
    const movesTx = ["rx.freq_hz", "tx.freq_hz", "split.enabled", "xit.enabled", "rit.offset_hz", "vfo.active", "memory.channel"].some(
      (k) => k in valid,
    );
    if ((keying && "ptt" in valid) || (transmitting && movesTx)) {
      const culprit = "ptt" in valid ? "ptt" : next["split.enabled"] ? "tx.freq_hz" : "rx.freq_hz";
      const bp = this.bandPlanViolation(hz, culprit);
      if (bp) violations.push(bp);
    } else if (next["split.enabled"] === true && ("tx.freq_hz" in valid || "split.enabled" in valid)) {
      const bp = this.bandPlanViolation(hz, "tx.freq_hz");
      if (bp) violations.push(bp);
    }
    if ("ptt" in valid && keying && this.tx?.source === "tune")
      violations.push({ key: "ptt", code: "INVALID_VALUE", message: "Wait for the antenna tuner to finish." });

    // Band power cap (for example 60 m channels).
    const band = findRange(hz, this.model.safety_limits.tx_allowed);
    if (band?.max_power_w !== undefined && "tx.power_w" in valid && Number(next["tx.power_w"]) > band.max_power_w)
      violations.push({ key: "tx.power_w", code: "POWER_LIMIT", message: `${band.label} allows at most ${band.max_power_w} W.` });

    const diff: DiffEntry[] = Object.keys(next)
      .filter((k) => !STATUS_KEYS.has(k) && next[k] !== this.values[k])
      .map((k) => ({ key: k, before: this.values[k], after: next[k], risk: this.params.get(k)?.risk ?? "rx" }));
    return { violations, diff, next, otherMode };
  }

  /** The values the radio would have after these (already validated) changes. */
  private project(changes: Values): { next: Values; otherMode: string } {
    const next = { ...this.values };
    let otherMode = this.otherMode;
    if ("vfo.active" in changes && changes["vfo.active"] !== next["vfo.active"]) {
      [next["rx.freq_hz"], next["tx.freq_hz"]] = [next["tx.freq_hz"], next["rx.freq_hz"]];
      [next.mode, otherMode] = [otherMode, String(next.mode)];
      next["vfo.active"] = changes["vfo.active"];
    }
    if ("memory.channel" in changes) {
      const mem = this.memories.get(changes["memory.channel"] as number);
      if (mem) {
        next["rx.freq_hz"] = mem.freq;
        next.mode = mem.mode;
      }
      next["memory.channel"] = changes["memory.channel"];
    }
    for (const [k, v] of Object.entries(changes)) if (k !== "vfo.active" && k !== "memory.channel") next[k] = v;
    return { next, otherMode };
  }

  private write(next: Values, otherMode: string, actor: Actor | undefined) {
    const wasKeyed = this.values.ptt === true;
    this.values = { ...next };
    this.otherMode = otherMode;
    if (!wasKeyed && next.ptt === true) this.tx = { source: "ptt", since: this.now(), actor };
    if (wasKeyed && next.ptt !== true && this.tx?.source === "ptt") this.tx = null;
    this.values["status.transmitting"] = this.tx !== null;
    this.computeMeters();
  }

  private unkey(source: ChangeSource, actor: Actor) {
    if (this.tx?.source === "ptt") this.tx = null;
    if (this.values.ptt) {
      this.values.ptt = false;
      this.version++;
      this.values["status.transmitting"] = this.tx !== null;
      this.emitState({ ptt: false, "status.transmitting": this.values["status.transmitting"] }, source, actor);
    }
  }

  private syncTransmitting() {
    const on = this.tx !== null;
    if (this.values["status.transmitting"] !== on) {
      this.values["status.transmitting"] = on;
      this.emitState({ "status.transmitting": on }, "poll");
    }
  }

  private bandPlanViolation(hz: number, key: string): Violation | null {
    const allowed = this.model.safety_limits.tx_allowed;
    if (findRange(hz, allowed)) return null;
    const nearest = [...allowed].sort((a, b) => distance(hz, a) - distance(hz, b))[0];
    const hint = nearest
      ? ` The nearest allowed range is ${nearest.label} (${formatMHz(nearest.min_hz)} – ${formatMHz(nearest.max_hz)}).`
      : "";
    return { key, code: "BAND_PLAN", message: `${formatMHz(hz)} is outside your band plan, so the radio will not transmit there.${hint}` };
  }

  private computeMeters() {
    const v = this.values;
    if (!v["radio.powered"]) {
      this.meters = { "meter.signal_dbm": -127, "meter.po_w": 0, "meter.ref_w": 0, "meter.swr": 1, "meter.alc_pct": 0, "meter.comp_db": 0, "meter.vd_v": 13.8, "meter.id_a": 0, "meter.pa_temp_c": round(this.paTemp, 1) };
      return;
    }
    const jitter = () => (this.random() - 0.5) * 3;
    const m: Record<string, number> = {};
    if (this.tx) {
      const hz = txHz(v);
      const voice = VOICE_MODES.has(String(v.mode)) && !v["mode.data"] && String(v.mode) !== "AM" && String(v.mode) !== "FM";
      let po: number;
      let swr: number;
      if (this.tx.source === "tune") {
        const progress = Math.min(1, (this.now() - this.tx.since) / this.tuneMs);
        po = 10;
        swr = antennaSwr(hz, this.caps.tx_ranges_hz) * (1 - progress) + 1.15 * progress;
      } else {
        const set = Number(v["tx.power_w"]);
        po = voice ? set * (0.45 + 0.45 * Math.abs(Math.sin(this.phase / 3))) : set;
        const tuned = v["atu.enabled"] && this.tunedHz !== null && Math.abs(hz - this.tunedHz) <= hz * 0.01;
        swr = tuned ? 1.1 + this.random() * 0.05 : antennaSwr(hz, this.caps.tx_ranges_hz);
      }
      const gamma = (swr - 1) / (swr + 1);
      m["meter.signal_dbm"] = -127;
      m["meter.po_w"] = round(po, 1);
      m["meter.swr"] = round(swr, 2);
      m["meter.ref_w"] = round(po * gamma * gamma, 1);
      m["meter.alc_pct"] = round(voice ? 20 + this.random() * 35 : 4, 0);
      m["meter.comp_db"] = round(voice && v["tx.comp.enabled"] ? 4 + Number(v["tx.comp.level_pct"]) / 10 + jitter() : 0, 1);
      m["meter.id_a"] = round(1.0 + po * 0.19, 1);
      this.paTemp += po * 0.004;
    } else {
      const rxHz = Number(v["rx.freq_hz"]) + (v["rit.enabled"] ? Number(v["rit.offset_hz"]) : 0);
      const station = stationInPassband(rxHz, Number(v["rx.bandwidth_hz"]));
      let dbm = noiseFloorDbm(rxHz) + jitter();
      if (station) dbm = Math.max(dbm, station.dbm + 4 * Math.sin(this.phase / 7 + (station.hz % 13)) + jitter());
      dbm += { OFF: 0, AMP1: 10, AMP2: 16 }[String(v["rx.preamp"])] ?? 0;
      dbm -= Number(v["rx.atten_db"]);
      dbm += (Number(v["rx.rf_gain_pct"]) - 100) * 0.3;
      m["meter.signal_dbm"] = round(Math.min(-13, Math.max(-127, dbm)), 1);
      m["meter.po_w"] = 0;
      m["meter.swr"] = 1;
      m["meter.ref_w"] = 0;
      m["meter.alc_pct"] = 0;
      m["meter.comp_db"] = 0;
      m["meter.id_a"] = round(0.9 + this.random() * 0.1, 2);
    }
    this.paTemp += (30 - this.paTemp) * 0.01;
    m["meter.vd_v"] = round(13.8 - m["meter.id_a"] * 0.03, 2);
    m["meter.pa_temp_c"] = round(this.paTemp, 1);
    // Report only the meters this radio has (capabilities), like the real driver.
    this.meters = Object.fromEntries(Object.entries(m).filter(([k]) => this.caps.meters.includes(k)));

    // Squelch follows the signal (0 % = always open).
    const threshold = -127 + Number(v["rx.squelch_pct"]) * 1.1;
    const open = !this.tx && (Number(v["rx.squelch_pct"]) === 0 || m["meter.signal_dbm"] >= threshold);
    if (v["status.squelch_open"] !== open) {
      v["status.squelch_open"] = open;
      this.emitState({ "status.squelch_open": open }, "poll");
    }
  }

  private updateAlarms() {
    const set = (code: string, active: boolean, severity: Alarm["severity"], message: string) => {
      if (active === this.alarms.has(code)) return;
      if (active) this.alarms.set(code, { code, severity, message });
      else this.alarms.delete(code);
      this.emit({ type: "alarm", device_id: this.id, time: this.iso(), code, severity, active, message });
    };
    const swr = this.meters["meter.swr"] ?? 1;
    const limit = this.model.safety_limits.swr_alarm;
    set("HIGH_SWR", this.tx?.source === "ptt" && swr > limit, "major", `SWR ${swr.toFixed(1)} is above ${limit.toFixed(1)}. Stop transmitting and tune the antenna.`);
    set("PA_OVER_TEMP", this.paTemp > 75, "major", `PA temperature ${this.paTemp.toFixed(0)} °C. Let the radio cool down.`);
  }

  private holds(token?: string): boolean {
    this.expireLease();
    return !!this.lease && !!token && this.lease.token === token;
  }

  private noControl(): Violation {
    const holder = this.lease?.lease.holder;
    return {
      code: "NO_CONTROL",
      message: holder ? `${holder.id} has control of this radio.` : "Take control of the radio first.",
    };
  }

  private expireLease() {
    if (this.lease && this.lease.expiresAt <= this.now()) {
      this.lease = null;
      if (this.values.ptt) this.unkey("safety", { type: "system", id: "lease-expired" });
      this.emit({ type: "control_changed", device_id: this.id, time: this.iso(), lease: null });
    }
  }

  private rateLimited(): boolean {
    const now = this.now();
    this.commandTimes = this.commandTimes.filter((t) => now - t < 1000);
    if (this.commandTimes.length >= this.model.safety_limits.max_commands_per_second) return true;
    this.commandTimes.push(now);
    return false;
  }

  private emitState(changes: Values, source: ChangeSource, actor?: Actor, changesetId?: string) {
    this.emit({
      type: "state_changed",
      device_id: this.id,
      time: this.iso(),
      version: this.version,
      changes,
      source,
      ...(actor ? { actor } : {}),
      ...(changesetId ? { changeset_id: changesetId } : {}),
    });
  }

  private emit(e: RadioEvent) {
    for (const s of this.subs) {
      if (s.ids.length && !s.ids.includes(e.device_id)) continue;
      if (e.type === "telemetry" && !s.meters) continue;
      try {
        s.fn(e);
      } catch {
        // A broken subscriber must not stop the radio.
      }
    }
  }

  private deviceInfo(): Device {
    return {
      id: this.id,
      name: this.name,
      driver_id: "mock",
      profile_id: this.caps.identity.profile_id,
      vendor: this.caps.identity.vendor,
      model: this.caps.identity.model,
      enabled: true,
      connection_state: "online",
      safety_limits: this.model.safety_limits,
    };
  }

  private mustBe(deviceId: string) {
    if (deviceId !== this.id) throw new DeviceManagerError("NOT_FOUND", `No device ${deviceId}.`);
  }

  private iso() {
    return new Date(this.now()).toISOString();
  }
}

/**
 * Keeps only the settings this radio has and makes each one valid for it:
 * an enum value the radio does not offer becomes its first value, a number
 * outside its range is clamped. Status keys stay.
 */
export function fitValues(values: Values, caps: Capabilities): Values {
  const out: Values = {};
  for (const [k, v] of Object.entries(values)) {
    const cap = caps.params[k];
    if (!cap) {
      if (STATUS_KEYS.has(k)) out[k] = v;
      continue;
    }
    if (cap.values && !cap.values.includes(String(v))) out[k] = cap.values[0];
    else if (typeof v === "number" && cap.min !== undefined && v < cap.min) out[k] = cap.min;
    else if (typeof v === "number" && cap.max !== undefined && v > cap.max) out[k] = cap.max;
    else out[k] = v;
  }
  return out;
}

/** Where the radio would transmit: the other VFO when split is on, plus XIT. */
export function txHz(v: Values): number {
  const base = v["split.enabled"] ? Number(v["tx.freq_hz"]) : Number(v["rx.freq_hz"]);
  return base + (v["xit.enabled"] ? Number(v["rit.offset_hz"]) : 0);
}

function diffValues(diff: DiffEntry[], values: Values): Values {
  const out: Values = Object.fromEntries(diff.map((d) => [d.key, values[d.key]]));
  out["status.transmitting"] = values["status.transmitting"];
  return out;
}

function distance(hz: number, r: { min_hz: number; max_hz: number }) {
  return hz < r.min_hz ? r.min_hz - hz : hz > r.max_hz ? hz - r.max_hz : 0;
}

function rateLimited(): Violation {
  return { code: "RATE_LIMITED", message: "Too many commands. Slow down for a moment." };
}

function round(n: number, digits: number) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function newId(prefix: string) {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export type { Value };
