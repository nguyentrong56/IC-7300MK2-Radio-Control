import { describe, expect, it } from "vitest";
import model from "@/generated/model.json";
import { chooseRadio } from "@/components/RadioSwitcher";
import type { Model, RadioEvent } from "@/lib/types";
import { DeviceManagerError } from "../device-manager";
import { MOCK_RADIOS } from "../runtime";
import { MockDeviceManager } from "./mock-device-manager";
import { MockFleet } from "./mock-fleet";

const M = model as unknown as Model;
const actor = { type: "user" as const, id: "u1" };

function fleet() {
  return new MockFleet(
    MOCK_RADIOS.map((r) => new MockDeviceManager(M, { deviceId: r.id, name: r.name, capabilities: M.profiles?.[r.profile], random: () => 0.5 })),
  );
}

describe("model profiles", () => {
  it("has capabilities for every radio the mock plays", () => {
    for (const r of MOCK_RADIOS) expect(M.profiles?.[r.profile]?.identity.profile_id).toBe(r.profile);
    const b = M.profiles!["example-hf-snmp-1"];
    expect(b.identity.driver_id).toBe("snmp-generic");
    expect(b.params.mode.values).toEqual(["LSB", "USB", "CW", "AM", "FM", "FSK"]);
    expect(b.params["status.transmitting"].access).toBe("ro");
    expect(b.params["memory.channel"]).toBeUndefined();
    expect(b.meters).toContain("meter.pa_temp_c");
  });
});

describe("MockFleet", () => {
  it("lists every radio and routes each call to the radio it names", async () => {
    const f = fleet();
    const devices = await f.listDevices();
    expect(devices.map((d) => [d.id, d.profile_id])).toEqual([
      ["hf-1", "icom-ic7300mk2"],
      ["hf-2", "example-hf-snmp-1"],
    ]);
    expect((await f.getCapabilities("hf-2")).identity.model).toBe("HF-SNMP-1 (emulated)");
    await expect(f.getState("hf-9")).rejects.toSatisfy((e) => DeviceManagerError.is(e) && e.code === "NOT_FOUND");

    const lease = await f.acquireControl({ device_id: "hf-2", actor, holder_id: "u1", ttl_seconds: 60 });
    const v = (await f.getState("hf-2")).version;
    const r = await f.applyChangeset(
      { radio_id: "hf-2", expected_version: v, changes: { "rx.freq_hz": 7_100_000 }, actor, reason: "test" } as never,
      lease.control_token,
    );
    expect(r.status).toBe("applied");
    expect((await f.getState("hf-2")).values["rx.freq_hz"]).toBe(7_100_000);
    expect((await f.getState("hf-1")).values["rx.freq_hz"]).toBe(14_200_000);
  });

  it("plays radio B with only radio B's settings, and refuses the rest", async () => {
    const f = fleet();
    const s = await f.getState("hf-2");
    expect(s.values["memory.channel"]).toBeUndefined();
    expect(s.values["rx.agc"]).toBe("OFF"); // the IC-7300's MID is not offered: first value
    expect(s.values["radio.powered"]).toBe(true);
    const lease = await f.acquireControl({ device_id: "hf-2", actor, holder_id: "u1", ttl_seconds: 60 });
    const r = await f.validateChangeset(
      { radio_id: "hf-2", expected_version: s.version, changes: { "memory.channel": 2, mode: "RTTY" }, actor, reason: "test" } as never,
      lease.control_token,
    );
    expect(r.violations.map((x) => `${x.key}:${x.code}`).sort()).toEqual(["memory.channel:UNSUPPORTED", "mode:INVALID_VALUE"]);
  });

  it("subscribes to the radios asked for", async () => {
    const f = fleet();
    const seen: RadioEvent[] = [];
    const stop = f.subscribe(["hf-2"], false, (e) => seen.push(e));
    f.get("hf-1")!.simulatePanel({ "rx.freq_hz": 7_000_000 });
    f.get("hf-2")!.simulatePanel({ "rx.freq_hz": 7_010_000 });
    stop();
    f.get("hf-2")!.simulatePanel({ "rx.freq_hz": 7_020_000 });
    expect(seen.filter((e) => e.type === "state_changed").map((e) => e.device_id)).toEqual(["hf-2"]);
  });
});

describe("chooseRadio", () => {
  const radios = [
    { id: "hf-1", name: "A", model: "a", connection_state: "online" as const },
    { id: "hf-2", name: "B", model: "b", connection_state: "offline" as const },
  ];
  it("takes the radio asked for if it exists, else the first", () => {
    expect(chooseRadio(radios, "hf-2")).toBe("hf-2");
    expect(chooseRadio(radios, ["hf-2", "hf-1"])).toBe("hf-2");
    expect(chooseRadio(radios, "nope")).toBe("hf-1");
    expect(chooseRadio(radios, undefined)).toBe("hf-1");
    expect(chooseRadio([], "hf-1")).toBeUndefined();
  });
});
