import { beforeEach, describe, expect, it } from "vitest";
import model from "@/generated/model.json";
import type { Changeset, Model, RadioEvent, Values } from "@/lib/types";
import { MockDeviceManager } from "./mock-device-manager";

const M = model as unknown as Model;
const user = { type: "user" as const, id: "op1" };

let clock = 1_000_000;
let dm: MockDeviceManager;
let token: string;
let events: RadioEvent[];

async function setup(opts: ConstructorParameters<typeof MockDeviceManager>[1] = {}) {
  clock = 1_000_000;
  dm = new MockDeviceManager(M, { now: () => clock, random: () => 0.5, ...opts });
  events = [];
  dm.subscribe([], true, (e) => events.push(e));
  const res = await dm.acquireControl({ device_id: "hf-1", actor: user, holder_id: "s1" });
  token = res.control_token!;
}

async function apply(changes: Values, extra: Partial<Changeset> = {}) {
  const { version } = await dm.getState("hf-1");
  return dm.applyChangeset({ radio_id: "hf-1", expected_version: version, changes, actor: user, ...extra }, token);
}

const codes = (r: { violations: { code: string }[] }) => r.violations.map((v) => v.code);

describe("MockDeviceManager safety kernel", () => {
  beforeEach(() => setup());

  it("applies a valid changeset, bumps the version and verifies by read-back", async () => {
    const before = await dm.getState("hf-1");
    const r = await apply({ "rx.freq_hz": 14074000, mode: "USB", "mode.data": true });
    expect(r.status).toBe("applied");
    expect(r.new_version).toBe(before.version + 1);
    expect(r.diff.map((d) => d.key).sort()).toEqual(["mode.data", "rx.freq_hz"]);
    expect(r.verification?.every((v) => v.passed)).toBe(true);
    const ev = events.find((e) => e.type === "state_changed");
    expect(ev).toMatchObject({ source: "client", actor: user, changes: { "rx.freq_hz": 14074000 } });
  });

  it("validate is a dry run", async () => {
    const before = await dm.getState("hf-1");
    const r = await dm.validateChangeset({ radio_id: "hf-1", expected_version: before.version, changes: { "rx.freq_hz": 7074000 }, actor: user }, token);
    expect(r.status).toBe("validated");
    expect((await dm.getState("hf-1")).values["rx.freq_hz"]).toBe(before.values["rx.freq_hz"]);
  });

  it("rejects stale versions", async () => {
    const r = await apply({ "rx.freq_hz": 7074000 }, { expected_version: 0 });
    expect(r.status).toBe("rejected");
    expect(codes(r)).toEqual(["VERSION_CONFLICT"]);
  });

  it("checks keys, types, enums and ranges against the capabilities", async () => {
    const r = await apply({
      "no.such": 1,
      "rx.nb.enabled": "yes",
      mode: "DATA", // in the catalog, not offered by the IC-7300MK2
      "rx.agc": "OFF", // likewise
      "rx.freq_hz": 80_000_000,
      "rx.atten_db": 10, // only 0 or 20
      "status.transmitting": true,
    });
    expect(r.status).toBe("rejected");
    expect(codes(r).sort()).toEqual(
      ["INVALID_VALUE", "INVALID_VALUE", "INVALID_VALUE", "OUT_OF_RANGE", "READ_ONLY", "UNKNOWN_KEY", "WRONG_TYPE"].sort(),
    );
  });

  it("uses per-mode limits: AM allows at most 25 W", async () => {
    const r = await apply({ mode: "AM", "tx.power_w": 50 });
    expect(codes(r)).toEqual(["OUT_OF_RANGE"]);
    expect(r.violations[0].message).toContain("AM");
  });

  it("lowers power when switching to AM, and shows it in the diff", async () => {
    const r = await apply({ mode: "AM" });
    expect(r.status).toBe("applied");
    expect(r.diff.find((d) => d.key === "tx.power_w")).toMatchObject({ before: 50, after: 25, risk: "tx" });
  });

  it("refuses to key up outside the band plan, but lets you listen there", async () => {
    expect((await apply({ "rx.freq_hz": 7350000 })).status).toBe("applied"); // receive is fine
    const r = await apply({ ptt: true });
    expect(codes(r)).toEqual(["BAND_PLAN"]);
    expect(r.violations[0]).toMatchObject({ key: "ptt" });
    expect(r.violations[0].message).toContain("40 m");
  });

  it("refuses a split TX frequency outside the band plan (example changeset)", async () => {
    await apply({ "rx.freq_hz": 7185000, "tx.freq_hz": 7185000 });
    const r = await apply({ "split.enabled": true, "tx.freq_hz": 7350000 });
    expect(r.status).toBe("rejected");
    expect(r.violations).toEqual([expect.objectContaining({ key: "tx.freq_hz", code: "BAND_PLAN" })]);
  });

  it("refuses to tune out of the band while transmitting", async () => {
    expect((await apply({ "rx.freq_hz": 7290000 })).status).toBe("applied");
    expect((await apply({ ptt: true })).status).toBe("applied");
    const r = await apply({ "rx.freq_hz": 7310000 });
    expect(codes(r)).toEqual(["BAND_PLAN"]);
  });

  it("needs the control lease", async () => {
    const { version } = await dm.getState("hf-1");
    const r = await dm.applyChangeset({ radio_id: "hf-1", expected_version: version, changes: { "rx.freq_hz": 7074000 }, actor: user }, "wrong");
    expect(codes(r)).toEqual(["NO_CONTROL"]);
    const other = await dm.acquireControl({ device_id: "hf-1", actor: user, holder_id: "s2" });
    expect(other.granted).toBe(false);
    const forced = await dm.acquireControl({ device_id: "hf-1", actor: user, holder_id: "s2", force: true });
    expect(forced.granted).toBe(true);
    expect(codes(await apply({ "rx.freq_hz": 7074000 }))).toEqual(["NO_CONTROL"]);
  });

  it("expires the lease and unkeys when it does", async () => {
    await apply({ "rx.freq_hz": 14200000 });
    await apply({ ptt: true });
    clock += 301_000;
    dm.tick();
    const s = await dm.getState("hf-1");
    expect(s.values.ptt).toBe(false);
    expect(await dm.getLease("hf-1")).toBeNull();
    expect(events.some((e) => e.type === "state_changed" && e.source === "safety")).toBe(true);
  });

  it("rate-limits bursts", async () => {
    let last;
    for (let i = 0; i < 25; i++) last = await apply({ "rx.freq_hz": 14000000 + i * 10 });
    expect(codes(last!)).toContain("RATE_LIMITED");
  });

  it("rolls back when read-back fails", async () => {
    await setup({ failReadback: new Set(["rx.filter"]) });
    const r = await apply({ "rx.filter": "FIL3", "rx.agc": "SLOW" });
    expect(r.status).toBe("rolled_back");
    const s = await dm.getState("hf-1");
    expect(s.values["rx.filter"]).toBe("FIL2");
    expect(s.values["rx.agc"]).toBe("MID");
    expect(events.some((e) => e.type === "state_changed" && e.source === "rollback")).toBe(true);
  });

  it("releases PTT after the TX timeout", async () => {
    await setup({ txTimeoutMs: 5_000 });
    await apply({ ptt: true });
    expect((await dm.getState("hf-1")).values["status.transmitting"]).toBe(true);
    clock += 5_000;
    dm.tick();
    const s = await dm.getState("hf-1");
    expect(s.values.ptt).toBe(false);
    expect(s.values["status.transmitting"]).toBe(false);
  });

  it("status flicker does not move the version", async () => {
    const { version } = await dm.getState("hf-1");
    await dm.simulatePanel({ "rx.squelch_pct": 0 }); // no change
    dm.tick();
    dm.tick();
    expect((await dm.getState("hf-1")).version).toBe(version);
  });

  it("follows front-panel changes", async () => {
    const { version } = await dm.getState("hf-1");
    expect(dm.simulatePanel({ "rx.freq_hz": 7074000 })).toEqual([]);
    const s = await dm.getState("hf-1");
    expect(s.version).toBe(version + 1);
    expect(events.at(-1)).toMatchObject({ type: "state_changed", source: "radio_panel" });
  });
});

describe("MockDeviceManager radio behaviour", () => {
  beforeEach(() => setup({ tuneMs: 1000 }));

  it("tunes the antenna, then the SWR is low", async () => {
    await apply({ "rx.freq_hz": 1990000 }); // edge of 160 m: poor SWR
    await apply({ ptt: true });
    dm.tick();
    expect((await dm.getState("hf-1")).meters["meter.swr"]).toBeGreaterThan(3);
    expect(events.some((e) => e.type === "alarm" && e.code === "HIGH_SWR" && e.active)).toBe(true);
    await apply({ ptt: false });

    const tune = await dm.executeAction({ device_id: "hf-1", action: "atu.tune", actor: user, control_token: token });
    expect(tune.ok).toBe(true);
    expect((await dm.getState("hf-1")).values["status.transmitting"]).toBe(true);
    clock += 1000;
    dm.tick();
    const after = await dm.getState("hf-1");
    expect(after.values["atu.enabled"]).toBe(true);
    expect(after.values["status.transmitting"]).toBe(false);

    await apply({ ptt: true });
    dm.tick();
    expect((await dm.getState("hf-1")).meters["meter.swr"]).toBeLessThan(1.5);
  });

  it("will not tune outside the band plan", async () => {
    await apply({ "rx.freq_hz": 10000000 });
    const r = await dm.executeAction({ device_id: "hf-1", action: "atu.tune", actor: user, control_token: token });
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(["BAND_PLAN"]);
  });

  it("swaps and equalizes VFOs", async () => {
    await apply({ "rx.freq_hz": 7074000 });
    const before = await dm.getState("hf-1");
    await dm.executeAction({ device_id: "hf-1", action: "vfo.swap", actor: user, control_token: token });
    const swapped = await dm.getState("hf-1");
    expect(swapped.values["rx.freq_hz"]).toBe(before.values["tx.freq_hz"]);
    expect(swapped.values["tx.freq_hz"]).toBe(7074000);
    await dm.executeAction({ device_id: "hf-1", action: "vfo.equalize", actor: user, control_token: token });
    const eq = await dm.getState("hf-1");
    expect(eq.values["tx.freq_hz"]).toBe(eq.values["rx.freq_hz"]);
  });

  it("selecting VFO B brings B's frequency to the front", async () => {
    const before = await dm.getState("hf-1");
    await apply({ "vfo.active": "B" });
    const s = await dm.getState("hf-1");
    expect(s.values["rx.freq_hz"]).toBe(before.values["tx.freq_hz"]);
  });

  it("recalls memories and rejects empty ones", async () => {
    expect((await apply({ "memory.channel": 3 })).status).toBe("applied");
    const s = await dm.getState("hf-1");
    expect(s.values).toMatchObject({ "rx.freq_hz": 7185000, mode: "LSB" });
    expect(codes(await apply({ "memory.channel": 42 }))).toEqual(["INVALID_VALUE"]);
  });

  it("shows a station on the S-meter when tuned to it", async () => {
    await apply({ "rx.freq_hz": 7185000, "rx.bandwidth_hz": 2400 });
    dm.tick();
    const loud = (await dm.getState("hf-1")).meters["meter.signal_dbm"];
    await apply({ "rx.freq_hz": 7160000 });
    dm.tick();
    const quiet = (await dm.getState("hf-1")).meters["meter.signal_dbm"];
    expect(loud).toBeGreaterThan(quiet + 20);
  });

  it("reports only the meters this radio has", async () => {
    dm.tick();
    expect(Object.keys((await dm.getState("hf-1")).meters).sort()).toEqual([...M.capabilities.meters].sort());
  });

  it("does nothing while switched off, except power on", async () => {
    await dm.executeAction({ device_id: "hf-1", action: "radio.power_off", actor: user, control_token: token });
    expect(codes(await apply({ "rx.freq_hz": 7074000 }))).toContain("NOT_CONNECTED");
    const on = await dm.executeAction({ device_id: "hf-1", action: "radio.power_on", actor: user, control_token: token });
    expect(on.ok).toBe(true);
    expect((await apply({ "rx.freq_hz": 7074000 })).status).toBe("applied");
  });
});
