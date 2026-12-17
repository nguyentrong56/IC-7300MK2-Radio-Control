import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, openPglite, type Db } from "./db";
import { Store } from "./store";

let db: Db;
let store: Store;

beforeAll(async () => {
  db = await openPglite();
  await migrate(db);
  await migrate(db); // twice: nothing happens the second time
  store = new Store(db);
});
afterAll(() => db.close());

describe("Store", () => {
  it("creates users with case-insensitive unique names", async () => {
    const u = await store.createUser({ username: "Alex", name: "Alex Doe", callsign: "W1AW", role: "admin", licensed: true, password_hash: "x" });
    expect(u).toMatchObject({ username: "Alex", role: "admin", licensed: true, disabled: false });
    await expect(store.createUser({ username: "alex", name: "Other", callsign: "", role: "viewer", licensed: false, password_hash: "x" })).rejects.toThrow();
    expect((await store.findLogin("ALEX"))?.id).toBe(u.id);
    expect(await store.countUsers()).toBe(1);
  });

  it("keeps sessions until they expire", async () => {
    const u = (await store.findLogin("alex"))!;
    await store.createSession("h1", u.id, new Date(Date.now() + 60_000), "test");
    await store.createSession("h2", u.id, new Date(Date.now() - 1), "test");
    expect((await store.sessionUser("h1"))?.user.id).toBe(u.id);
    expect(await store.sessionUser("h2")).toBeNull();
    await store.updateUser(u.id, { disabled: true });
    expect(await store.sessionUser("h1")).toBeNull();
    await store.updateUser(u.id, { disabled: false });
  });

  it("saves presets by name and keeps built-ins", async () => {
    await store.seedPresets([{ id: "preset_b", name: "Built in", values: { mode: "CW" } }]);
    await store.seedPresets([{ id: "preset_b", name: "Changed", values: { mode: "AM" } }]);
    const u = (await store.findLogin("alex"))!;
    const a = await store.savePreset("FT8", { "rx.freq_hz": 14074000 }, u.id);
    const b = await store.savePreset("ft8", { "rx.freq_hz": 7074000 }, u.id);
    expect(b.id).toBe(a.id);
    const all = await store.listPresets();
    expect(all.map((p) => p.name)).toEqual(["Built in", "FT8"]);
    expect(all[1].values["rx.freq_hz"]).toBe(7074000);
    expect(await store.deletePreset(a.id)).toBe(true);
  });

  it("records audit with names", async () => {
    const u = (await store.findLogin("alex"))!;
    await store.addAudit("hf-1", { id: "a1", time: new Date().toISOString(), actor: { type: "user", id: u.id }, kind: "changeset", status: "applied", summary: "Frequency", changes: { "rx.freq_hz": 1 }, violations: [] });
    const [e] = await store.listAudit("hf-1");
    expect(e).toMatchObject({ id: "a1", actor_name: "Alex Doe (W1AW)", changes: { "rx.freq_hz": 1 } });
  });

  it("moves approvals through their states once", async () => {
    const u = (await store.findLogin("alex"))!;
    const a = await store.createApproval({
      device_id: "hf-1",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      requested_by: u.id,
      actor: { type: "user", id: u.id },
      changes: { "tx.power_w": 40 },
      diff: [],
    });
    expect((await store.listApprovals("hf-1")).map((x) => x.id)).toEqual([a.id]);
    expect(await store.transitionApproval(a.id, "pending", "approved", { decided_by: u.id })).toMatchObject({ status: "approved", decided_by_name: "Alex Doe (W1AW)" });
    expect(await store.transitionApproval(a.id, "pending", "rejected")).toBeNull();
    const old = await store.createApproval({ device_id: "hf-1", expires_at: new Date(Date.now() - 1).toISOString(), requested_by: u.id, actor: { type: "user", id: u.id }, changes: {}, diff: [] });
    expect((await store.expireApprovals("hf-1")).map((x) => x.id)).toEqual([old.id]);
  });

  it("keeps one open row per alarm", async () => {
    const a = { code: "HIGH_SWR", severity: "major" as const, message: "SWR 4" };
    await store.raiseAlarm("hf-1", a);
    await store.raiseAlarm("hf-1", a);
    await store.raiseAlarm("hf-1", { ...a, code: "LINK_LOST", severity: "critical" });
    await store.clearAlarm("hf-1", "HIGH_SWR");
    await store.clearAlarmsExcept("hf-1", []);
    const rows = await store.listAlarms("hf-1", new Date(Date.now() - 60_000));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.cleared_at)).toBe(true);
  });

  it("stores history and prunes it", async () => {
    const t = new Date();
    await store.addTelemetry("hf-1", t, { "meter.swr": 1.2 });
    await store.addStateChange("hf-1", { time: t.toISOString(), version: 3, source: "radio_panel", changes: { mode: "CW" } });
    expect(await store.listTelemetry("hf-1", new Date(t.getTime() - 1000))).toHaveLength(1);
    expect((await store.listStateChanges("hf-1", new Date(t.getTime() - 1000)))[0]).toMatchObject({ version: 3, source: "radio_panel" });
    await store.prune(new Date(t.getTime() + 1000));
    expect(await store.listTelemetry("hf-1", new Date(0))).toHaveLength(0);
  });
});
