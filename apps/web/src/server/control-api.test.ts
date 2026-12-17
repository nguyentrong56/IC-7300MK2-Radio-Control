import { beforeEach, describe, expect, it } from "vitest";
import model from "@/generated/model.json";
import type { Model } from "@/lib/types";
import { ControlApi, type ControlEvent, type Principal } from "./control-api";
import { MockDeviceManager } from "./mock/mock-device-manager";
import { makeUser, useTestDb } from "./test-db";

const M = model as unknown as Model;
const t = useTestDb();

let dm: MockDeviceManager;
let api: ControlApi;
let op: Principal; // licensed operator
let novice: Principal; // unlicensed operator
let admin: Principal;
let viewer: Principal;

beforeEach(async () => {
  dm = new MockDeviceManager(M, { random: () => 0.5 });
  api = new ControlApi(dm, M, t.store);
  op = { user: await makeUser(t.store, "op", "operator", true, "Op"), session: "sess-op" };
  novice = { user: await makeUser(t.store, "novice", "operator", false, "Novice"), session: "sess-novice" };
  admin = { user: await makeUser(t.store, "admin", "admin"), session: "sess-admin" };
  viewer = { user: await makeUser(t.store, "viewer", "viewer"), session: "sess-viewer" };
});

async function version() {
  return (await dm.getState("hf-1")).version;
}

const change = async (p: Principal, changes: Record<string, number | boolean | string>, extra: { confirm?: boolean } = {}) =>
  api.change(p, { device_id: "hf-1", changes, expected_version: await version(), ...extra });

describe("ControlApi", () => {
  it("applies rx changes straight away and takes control implicitly", async () => {
    const r = await change(op, { "rx.freq_hz": 7074000 });
    expect(r.result.status).toBe("applied");
    expect((await dm.getLease("hf-1"))?.holder_id).toBe(api.holderId(op.session));
  });

  it("asks for confirmation before transmitting changes, then applies them", async () => {
    const first = await change(op, { "tx.power_w": 80 });
    expect(first.confirmation_required).toBe(true);
    expect(first.approval_required).toBeUndefined();
    expect(first.result.status).toBe("validated");
    expect((await dm.getState("hf-1")).values["tx.power_w"]).toBe(50);
    const second = await change(op, { "tx.power_w": 80 }, { confirm: true });
    expect(second.result.status).toBe("applied");
  });

  it("never asks to confirm releasing PTT", async () => {
    await change(op, { ptt: true }, { confirm: true });
    const r = await change(op, { ptt: false });
    expect(r.confirmation_required).toBeUndefined();
    expect(r.result.status).toBe("applied");
  });

  it("does not ask for confirmation when the change is rejected anyway", async () => {
    const r = await change(op, { "tx.power_w": 500 });
    expect(r.confirmation_required).toBeUndefined();
    expect(r.result.status).toBe("rejected");
  });

  it("keeps another session out until it takes control, and names the holder", async () => {
    await change(op, { "rx.freq_hz": 7074000 });
    const mine = await change({ ...op, session: "sess-op-2" }, { "rx.freq_hz": 7075000 });
    expect(mine.result.violations[0].message).toContain("Another of your sessions");
    const theirs = await change(admin, { "rx.freq_hz": 7075000 });
    expect(theirs.result.violations[0]).toMatchObject({ code: "NO_CONTROL" });
    expect(theirs.result.violations[0].message).toContain("Op has control");
    expect((await api.takeControl({ ...op, session: "sess-op-2" }, "hf-1", true)).granted).toBe(true);
  });

  it("only admins can force someone else out", async () => {
    await change(op, { "rx.freq_hz": 7074000 });
    expect((await api.takeControl(novice, "hf-1", true)).granted).toBe(false);
    expect((await api.takeControl(admin, "hf-1", true)).granted).toBe(true);
  });

  it("forbids system actions for operators and allows them for admins after confirming", async () => {
    const r = await api.action(op, { device_id: "hf-1", action: "radio.power_off", confirm: true });
    expect(r.result.violations[0]).toMatchObject({ code: "FORBIDDEN" });
    const ask = await api.action(admin, { device_id: "hf-1", action: "radio.power_off" });
    expect(ask.confirmation_required).toBe(true);
    expect((await api.action(admin, { device_id: "hf-1", action: "radio.power_off", confirm: true })).result.ok).toBe(true);
  });

  it("viewers change nothing and cannot take control", async () => {
    const r = await change(viewer, { "rx.freq_hz": 7074000 });
    expect(r.result.violations[0]).toMatchObject({ code: "FORBIDDEN" });
    await expect(api.takeControl(viewer, "hf-1")).rejects.toThrow("cannot operate");
  });

  it("unlicensed operators can tune but never transmit", async () => {
    expect((await change(novice, { "rx.freq_hz": 7074000 })).result.status).toBe("applied");
    const ptt = await change(novice, { ptt: true }, { confirm: true });
    expect(ptt.result.violations[0]).toMatchObject({ code: "FORBIDDEN", message: "Only a licensed operator can transmit." });
    const tune = await api.action(novice, { device_id: "hf-1", action: "atu.tune", confirm: true });
    expect(tune.result.violations[0]).toMatchObject({ code: "FORBIDDEN" });
  });

  it("recalls presets as one changeset and confirms when they set TX power", async () => {
    const ask = await api.recallPreset(op, { device_id: "hf-1", preset_id: "preset_ft8_20m", expected_version: await version() });
    expect(ask.confirmation_required).toBe(true);
    const r = await api.recallPreset(op, { device_id: "hf-1", preset_id: "preset_ft8_20m", expected_version: await version(), confirm: true });
    expect(r.result.status).toBe("applied");
    expect((await dm.getState("hf-1")).values).toMatchObject({ "rx.freq_hz": 14074000, "mode.data": true, "tx.power_w": 30 });
    const listen = await api.recallPreset(op, { device_id: "hf-1", preset_id: "preset_wwv_10", expected_version: await version() });
    expect(listen.confirmation_required).toBeUndefined();
    expect(listen.result.status).toBe("applied");
  });

  it("saves presets by group, broadcasts them, and lets only the author or an admin delete", async () => {
    const seen: ControlEvent[] = [];
    api.subscribe("hf-1", op.user, (e) => seen.push(e));
    const p = await api.savePreset(op, "hf-1", "My spot", ["tuning", "mode"]);
    expect(p.values).toHaveProperty("rx.freq_hz");
    expect(p.values).not.toHaveProperty("tx.power_w");
    expect(p.values).not.toHaveProperty("ptt");
    expect(p.values).not.toHaveProperty("tx.freq_hz"); // split is off
    expect(seen.some((e) => e.type === "presets")).toBe(true);
    await expect(api.deletePreset(novice, "hf-1", p.id)).rejects.toThrow("Only its author");
    await expect(api.deletePreset(admin, "hf-1", "preset_ft8_20m")).rejects.toThrow("Built-in");
    await expect(api.savePreset(viewer, "hf-1", "x", ["tuning"])).rejects.toThrow("Viewers");
    await api.deletePreset(admin, "hf-1", p.id);
    expect((await api.listPresets()).find((x) => x.id === p.id)).toBeUndefined();
  });

  it("records every attempt in the audit log with its actor's name", async () => {
    await change(op, { "rx.freq_hz": 7074000 });
    await change(op, { "rx.freq_hz": 99_000_000 });
    const { audit } = await api.snapshot("hf-1", op.user);
    const changes = audit.filter((a) => a.kind === "changeset");
    expect(changes.map((a) => a.status)).toEqual(["rejected", "applied"]);
    expect(changes[0]).toMatchObject({ actor: { type: "user", id: op.user.id }, actor_name: "Op", summary: "Frequency" });
  });

  it("validates request shapes", async () => {
    await expect(api.change(op, { device_id: "hf-1", changes: {}, expected_version: 1 })).rejects.toThrow("empty");
    await expect(api.change(op, { device_id: "hf-1", changes: { "rx.freq_hz": 1 }, expected_version: -1 })).rejects.toThrow("expected_version");
  });
});

describe("approvals", () => {
  it("turns an unlicensed operator's transmit setting into a request a licensed operator applies", async () => {
    const events: ControlEvent[] = [];
    api.subscribe("hf-1", op.user, (e) => events.push(e));
    const viewerEvents: ControlEvent[] = [];
    api.subscribe("hf-1", viewer.user, (e) => viewerEvents.push(e));

    const preview = await change(novice, { "tx.power_w": 20, "rx.freq_hz": 7100000 });
    expect(preview).toMatchObject({ confirmation_required: true, approval_required: true, result: { status: "validated", required_approval: true } });

    const asked = await change(novice, { "tx.power_w": 20, "rx.freq_hz": 7100000 }, { confirm: true });
    expect(asked.result.status).toBe("pending_approval");
    expect((await dm.getState("hf-1")).values["tx.power_w"]).toBe(50); // nothing applied yet
    const id = asked.approval!.id;
    expect(events.some((e) => e.type === "approval" && e.approval.id === id)).toBe(true);
    expect(viewerEvents.some((e) => e.type === "approval")).toBe(false);

    // Who sees it: approvers and the requester.
    expect((await api.pendingFor("hf-1", op.user)).map((a) => a.id)).toEqual([id]);
    expect((await api.pendingFor("hf-1", novice.user)).map((a) => a.id)).toEqual([id]);
    expect(await api.pendingFor("hf-1", viewer.user)).toEqual([]);
    expect((await api.snapshot("hf-1", op.user)).can_approve).toBe(true);
    expect((await api.snapshot("hf-1", novice.user)).can_approve).toBe(false);

    // Someone else changes the radio meanwhile: the approval still applies (at the version then).
    await change(admin, { "rx.agc": "SLOW" });
    await api.releaseControl(admin, "hf-1");

    await expect(api.decide(novice, id, "approve")).rejects.toThrow("licensed operator");
    const done = await api.decide(op, id, "approve", "ok for the net");
    expect(done).toMatchObject({ status: "applied", decided_by: op.user.id, note: "ok for the net" });
    expect((await dm.getState("hf-1")).values).toMatchObject({ "tx.power_w": 20, "rx.freq_hz": 7100000 });

    const audit = await t.store.listAudit("hf-1");
    const applied = audit.find((a) => a.approval_id === id && a.kind === "changeset")!;
    expect(applied).toMatchObject({ status: "applied", actor: { id: novice.user.id }, actor_name: "Novice", approved_by: op.user.id, approved_by_name: "Op" });
    await expect(api.decide(admin, id, "reject")).rejects.toThrow("already applied");
  });

  it("does not let you approve your own request, and lets you withdraw it", async () => {
    const licensedNoviceAdmin = { user: await makeUser(t.store, "boss", "admin", false), session: "sess-boss" };
    const asked = await change(licensedNoviceAdmin, { "tx.power_w": 20 }, { confirm: true });
    expect(asked.result.status).toBe("pending_approval");
    await expect(api.decide(licensedNoviceAdmin, asked.approval!.id, "approve")).rejects.toThrow();
    await expect(api.cancel(op, asked.approval!.id)).rejects.toThrow("No such");
    expect((await api.cancel(licensedNoviceAdmin, asked.approval!.id)).status).toBe("cancelled");
    expect(await api.pendingFor("hf-1", op.user)).toEqual([]);
  });

  it("rejects with a note", async () => {
    const asked = await change(novice, { "tx.power_w": 20 }, { confirm: true });
    const r = await api.decide(admin, asked.approval!.id, "reject", "Not during the contest");
    expect(r).toMatchObject({ status: "rejected", note: "Not during the contest" });
    expect((await dm.getState("hf-1")).values["tx.power_w"]).toBe(50);
  });

  it("refuses requests that break a safety limit straight away", async () => {
    const r = await change(novice, { "tx.power_w": 500 }, { confirm: true });
    expect(r.result.status).toBe("rejected");
    expect(await t.store.listApprovals("hf-1")).toEqual([]);
  });

  it("expires requests nobody decided", async () => {
    const asked = await change(novice, { "tx.power_w": 20 }, { confirm: true });
    await t.db.query("update approvals set expires_at = now() - interval '1 second'");
    expect(await api.pendingFor("hf-1", op.user)).toEqual([]);
    await expect(api.decide(op, asked.approval!.id, "approve")).rejects.toThrow("already expired");
  });

  it("does not apply twice when two approvers race", async () => {
    const asked = await change(novice, { "tx.power_w": 20 }, { confirm: true });
    const results = await Promise.allSettled([api.decide(op, asked.approval!.id, "approve"), api.decide(admin, asked.approval!.id, "approve")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("an approver who cannot get control leaves the request pending", async () => {
    const asked = await change(novice, { "tx.power_w": 20 }, { confirm: true });
    await api.takeControl(admin, "hf-1"); // admin holds it now
    await expect(api.decide(op, asked.approval!.id, "approve")).rejects.toThrow("has control");
    expect((await t.store.getApproval(asked.approval!.id))?.status).toBe("pending");
  });
});
