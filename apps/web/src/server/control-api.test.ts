import { beforeEach, describe, expect, it } from "vitest";
import model from "@/generated/model.json";
import type { Model } from "@/lib/types";
import { ControlApi, type ControlEvent, type LocalUser } from "./control-api";
import { MockDeviceManager } from "./mock/mock-device-manager";
import { SEED_PRESETS } from "./seed-presets";

const M = model as unknown as Model;
const operator: LocalUser = { id: "op1", name: "Op", role: "operator", licensed: true };

let dm: MockDeviceManager;
let api: ControlApi;

function make(user: LocalUser = operator) {
  dm = new MockDeviceManager(M, { random: () => 0.5 });
  api = new ControlApi(dm, M, user, SEED_PRESETS);
}

async function version() {
  return (await dm.getState("hf-1")).version;
}

describe("ControlApi", () => {
  beforeEach(() => make());

  it("applies rx changes straight away and takes control implicitly", async () => {
    const r = await api.change({ device_id: "hf-1", session: "a", changes: { "rx.freq_hz": 7074000 }, expected_version: await version() });
    expect(r.result.status).toBe("applied");
    expect((await dm.getLease("hf-1"))?.holder_id).toBe(api.holderId("a"));
  });

  it("asks for confirmation before transmitting changes, then applies them", async () => {
    const first = await api.change({ device_id: "hf-1", session: "a", changes: { "tx.power_w": 80 }, expected_version: await version() });
    expect(first.confirmation_required).toBe(true);
    expect(first.result.status).toBe("validated");
    expect((await dm.getState("hf-1")).values["tx.power_w"]).toBe(50);
    const second = await api.change({ device_id: "hf-1", session: "a", changes: { "tx.power_w": 80 }, expected_version: await version(), confirm: true });
    expect(second.result.status).toBe("applied");
  });

  it("never asks to confirm releasing PTT", async () => {
    await api.change({ device_id: "hf-1", session: "a", changes: { ptt: true }, expected_version: await version(), confirm: true });
    const r = await api.change({ device_id: "hf-1", session: "a", changes: { ptt: false }, expected_version: await version() });
    expect(r.confirmation_required).toBeUndefined();
    expect(r.result.status).toBe("applied");
  });

  it("does not ask for confirmation when the change is rejected anyway", async () => {
    const r = await api.change({ device_id: "hf-1", session: "a", changes: { "tx.power_w": 500 }, expected_version: await version() });
    expect(r.confirmation_required).toBeUndefined();
    expect(r.result.status).toBe("rejected");
  });

  it("keeps a second session out until it takes control", async () => {
    await api.change({ device_id: "hf-1", session: "a", changes: { "rx.freq_hz": 7074000 }, expected_version: await version() });
    const r = await api.change({ device_id: "hf-1", session: "b", changes: { "rx.freq_hz": 7075000 }, expected_version: await version() });
    expect(r.result.violations[0]).toMatchObject({ code: "NO_CONTROL" });
    expect(r.result.violations[0].message).toContain("Another of your sessions");
    expect((await api.takeControl("hf-1", "b", true)).granted).toBe(true);
    const again = await api.change({ device_id: "hf-1", session: "b", changes: { "rx.freq_hz": 7075000 }, expected_version: await version() });
    expect(again.result.status).toBe("applied");
  });

  it("forbids system actions for operators", async () => {
    const r = await api.action({ device_id: "hf-1", session: "a", action: "radio.power_off", confirm: true });
    expect(r.result.violations[0]).toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets admins power off after confirming", async () => {
    make({ ...operator, role: "admin" });
    const ask = await api.action({ device_id: "hf-1", session: "a", action: "radio.power_off" });
    expect(ask.confirmation_required).toBe(true);
    const r = await api.action({ device_id: "hf-1", session: "a", action: "radio.power_off", confirm: true });
    expect(r.result.ok).toBe(true);
  });

  it("viewers change nothing", async () => {
    make({ ...operator, role: "viewer" });
    const r = await api.change({ device_id: "hf-1", session: "a", changes: { "rx.freq_hz": 7074000 }, expected_version: await version() });
    expect(r.result.violations[0]).toMatchObject({ code: "FORBIDDEN" });
  });

  it("unlicensed users cannot change transmit settings", async () => {
    make({ ...operator, licensed: false });
    const r = await api.change({ device_id: "hf-1", session: "a", changes: { "tx.power_w": 10 }, expected_version: await version(), confirm: true });
    expect(r.result.violations[0]).toMatchObject({ code: "FORBIDDEN" });
  });

  it("recalls presets as one changeset and confirms when they set TX power", async () => {
    const ask = await api.recallPreset({ device_id: "hf-1", session: "a", preset_id: "preset_ft8_20m", expected_version: await version() });
    expect(ask.confirmation_required).toBe(true);
    const r = await api.recallPreset({ device_id: "hf-1", session: "a", preset_id: "preset_ft8_20m", expected_version: await version(), confirm: true });
    expect(r.result.status).toBe("applied");
    const s = await dm.getState("hf-1");
    expect(s.values).toMatchObject({ "rx.freq_hz": 14074000, "mode.data": true, "tx.power_w": 30 });

    const listen = await api.recallPreset({ device_id: "hf-1", session: "a", preset_id: "preset_wwv_10", expected_version: await version() });
    expect(listen.confirmation_required).toBeUndefined();
    expect(listen.result.status).toBe("applied");
  });

  it("saves the current settings as a preset by group, and broadcasts it", async () => {
    const seen: ControlEvent[] = [];
    api.subscribe("hf-1", (e) => seen.push(e));
    const p = await api.savePreset("hf-1", "My spot", ["tuning", "mode"]);
    expect(p.values).toHaveProperty("rx.freq_hz");
    expect(p.values).toHaveProperty("mode");
    expect(p.values).not.toHaveProperty("tx.power_w");
    expect(p.values).not.toHaveProperty("ptt");
    expect(p.values).not.toHaveProperty("tx.freq_hz"); // split is off
    expect(seen.some((e) => e.type === "presets")).toBe(true);
    api.deletePreset("hf-1", p.id);
    expect(api.listPresets().find((x) => x.id === p.id)).toBeUndefined();
  });

  it("records every attempt in the audit log with its actor", async () => {
    await api.change({ device_id: "hf-1", session: "a", changes: { "rx.freq_hz": 7074000 }, expected_version: await version() });
    await api.change({ device_id: "hf-1", session: "a", changes: { "rx.freq_hz": 99_000_000 }, expected_version: await version() });
    const { audit } = await api.snapshot("hf-1");
    const changes = audit.filter((a) => a.kind === "changeset");
    expect(changes.map((a) => a.status)).toEqual(["rejected", "applied"]);
    expect(changes[0].actor).toEqual({ type: "user", id: "op1" });
    expect(changes[0].summary).toBe("Frequency");
  });

  it("validates request shapes", async () => {
    await expect(api.change({ device_id: "hf-1", session: "a", changes: {}, expected_version: 1 })).rejects.toThrow("empty");
    await expect(api.change({ device_id: "hf-1", session: "a", changes: { "rx.freq_hz": 1 }, expected_version: -1 })).rejects.toThrow("expected_version");
  });
});
