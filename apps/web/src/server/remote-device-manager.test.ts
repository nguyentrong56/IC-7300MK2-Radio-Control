import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import * as pb from "@/generated/radio/v1/radio_pb";
import { eventFromPb, RemoteDeviceManager, valueFromPb, valueToPb } from "./remote-device-manager";
import { DeviceManagerError } from "./device-manager";

describe("RemoteDeviceManager mapping", () => {
  it("sends whole numbers as int and the rest by type", () => {
    expect(valueToPb(7074000)).toEqual({ case: "intValue", value: 7074000n });
    expect(valueToPb(12.5)).toEqual({ case: "realValue", value: 12.5 });
    expect(valueToPb(true)).toEqual({ case: "boolValue", value: true });
    expect(valueToPb("USB")).toEqual({ case: "enumValue", value: "USB" });
  });

  it("reads values back as plain JSON values", () => {
    expect(valueFromPb(create(pb.ValueSchema, { kind: { case: "intValue", value: 14074000n } }))).toBe(14074000);
    expect(valueFromPb(create(pb.ValueSchema, { kind: { case: "enumValue", value: "FIL2" } }))).toBe("FIL2");
    expect(valueFromPb(create(pb.ValueSchema, {}))).toBeUndefined();
  });

  it("turns stream messages into UI events", () => {
    const time = timestampFromDate(new Date("2026-12-17T10:00:00Z"));
    const sc = eventFromPb(
      create(pb.SubscribeResponseSchema, {
        deviceId: "hf-1",
        time,
        event: {
          case: "stateChanged",
          value: {
            version: 7n,
            source: pb.ChangeSource.RADIO_PANEL,
            changes: { "rx.freq_hz": { kind: { case: "intValue", value: 7074000n } } },
          },
        },
      }),
    );
    expect(sc).toEqual({ type: "state_changed", device_id: "hf-1", time: "2026-12-17T10:00:00.000Z", version: 7, changes: { "rx.freq_hz": 7074000 }, source: "radio_panel" });

    const alarm = eventFromPb(
      create(pb.SubscribeResponseSchema, { deviceId: "hf-1", time, event: { case: "alarm", value: { code: "HIGH_SWR", severity: pb.AlarmSeverity.MAJOR, active: true, message: "SWR 4" } } }),
    );
    expect(alarm).toMatchObject({ type: "alarm", code: "HIGH_SWR", severity: "major", active: true });

    const free = eventFromPb(create(pb.SubscribeResponseSchema, { deviceId: "hf-1", time, event: { case: "controlChanged", value: {} } }));
    expect(free).toMatchObject({ type: "control_changed", lease: null });

    expect(eventFromPb(create(pb.SubscribeResponseSchema, { time }))).toBeNull(); // keepalive
  });

  it("reports an unreachable device manager as UNAVAILABLE", async () => {
    const dm = new RemoteDeviceManager({ baseUrl: "http://127.0.0.1:9" });
    const err = await dm.getState("hf-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceManagerError);
    expect((err as DeviceManagerError).code).toBe("UNAVAILABLE");
    // The lease lookup gives up quickly instead of hanging a page load.
    const t0 = Date.now();
    expect(await dm.getLease("hf-1")).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
    dm.close();
  });
});
