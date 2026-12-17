import { describe, expect, it, vi } from "vitest";
import model from "@/generated/model.json";
import type { Alarm, Model, RadioEvent } from "@/lib/types";
import type { DeviceManager } from "./device-manager";
import { MockDeviceManager } from "./mock/mock-device-manager";
import { Recorder } from "./recorder";
import { useTestDb } from "./test-db";

const M = model as unknown as Model;
const t = useTestDb();

describe("Recorder", () => {
  it("records state changes, telemetry samples and alarms", async () => {
    const dm = new MockDeviceManager(M, { random: () => 0.5 });
    const rec = new Recorder(dm, t.store, { sampleMs: 60_000, log: () => {} });
    rec.watch(["hf-1"]);
    dm.simulatePanel({ mode: "CW" });
    dm.tick();
    await rec.flush();

    const since = new Date(Date.now() - 60_000);
    const changes = await t.store.listStateChanges("hf-1", since);
    expect(changes[0]).toMatchObject({ source: "radio_panel", changes: { mode: "CW" } });
    const samples = await t.store.listTelemetry("hf-1", since);
    expect(samples).toHaveLength(1);
    expect(Object.keys(samples[0].meters).length).toBeGreaterThan(3);

    rec.stop();
  });

  it("opens and closes alarm rows, and closes stale ones after a restart", async () => {
    let emit: (e: RadioEvent) => void = () => {};
    let active: Alarm[] = [];
    const fake = {
      subscribe: (_ids: string[], _m: boolean, fn: (e: RadioEvent) => void) => ((emit = fn), () => {}),
      getAlarms: () => active,
    } as unknown as DeviceManager;
    // Left open by a previous run:
    await t.store.raiseAlarm("hf-1", { code: "PA_OVER_TEMP", severity: "major", message: "hot" });

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const rec = new Recorder(fake, t.store, { log: () => {} });
    rec.watch(["hf-1"]);
    const time = new Date().toISOString();
    emit({ type: "alarm", device_id: "hf-1", time, code: "LOW_SUPPLY_VOLTAGE", severity: "major", active: true, message: "11.2 V" });
    emit({ type: "alarm", device_id: "hf-1", time, code: "LOW_SUPPLY_VOLTAGE", severity: "major", active: true, message: "11.2 V" });
    active = [{ code: "LOW_SUPPLY_VOLTAGE", severity: "major", message: "11.2 V" }];
    vi.advanceTimersByTime(3000);
    vi.useRealTimers();
    await rec.flush();

    let rows = await t.store.listAlarms("hf-1", new Date(Date.now() - 60_000));
    expect(rows.map((r) => [r.code, !!r.cleared_at]).sort()).toEqual([["LOW_SUPPLY_VOLTAGE", false], ["PA_OVER_TEMP", true]]);

    emit({ type: "alarm", device_id: "hf-1", time: new Date().toISOString(), code: "LOW_SUPPLY_VOLTAGE", severity: "major", active: false, message: "" });
    await rec.flush();
    rows = await t.store.listAlarms("hf-1", new Date(Date.now() - 60_000));
    expect(rows.every((r) => r.cleared_at)).toBe(true);
    rec.stop();
  });
});
