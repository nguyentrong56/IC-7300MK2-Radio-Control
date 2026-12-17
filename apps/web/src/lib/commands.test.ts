import { describe, expect, it } from "vitest";
import model from "@/generated/model.json";
import { initialValues } from "@/server/mock/mock-device-manager";
import type { Model } from "./types";
import { suggest, type CommandContext } from "./commands";

const M = model as unknown as Model;
const ctx: CommandContext = {
  catalog: M.catalog,
  caps: M.capabilities,
  values: initialValues(), // 14.200 USB, NB off
  presets: [
    { id: "p1", name: "FT8 20 m" },
    { id: "p2", name: "Evening net 40 m" },
  ],
  bands: M.capabilities.tx_ranges_hz,
};
const first = (q: string) => suggest(q, ctx)[0];

describe("command palette", () => {
  it("tunes to a typed frequency and picks the usual sideband", () => {
    expect(first("14.074")?.run).toEqual({ kind: "set", changes: { "rx.freq_hz": 14074000 } });
    expect(first("7185")?.run).toEqual({ kind: "set", changes: { "rx.freq_hz": 7185000, mode: "LSB" } });
    expect(first("7030 cw")?.run).toEqual({ kind: "set", changes: { "rx.freq_hz": 7030000, mode: "CW" } });
  });

  it("goes to a band", () => {
    expect(first("40m")).toMatchObject({ title: "40 m band", run: { changes: { "rx.freq_hz": 7074000, mode: "LSB" } } });
    expect(first("20 m")?.run).toEqual({ kind: "set", changes: { "rx.freq_hz": 14074000 } });
  });

  it("changes mode", () => {
    expect(first("lsb")?.run).toEqual({ kind: "set", changes: { mode: "LSB" } });
    expect(first("cw-r")?.run).toEqual({ kind: "set", changes: { mode: "CW_R" } });
    expect(suggest("data", ctx).some((c) => c.title === "Mode DATA")).toBe(false); // not offered by this radio
  });

  it("toggles and sets parameters by label or short name", () => {
    expect(first("nb")?.run).toEqual({ kind: "set", changes: { "rx.nb.enabled": true } });
    expect(first("noise blanker")?.title).toBe("Turn on Noise blanker");
    expect(first("power 30")?.run).toEqual({ kind: "set", changes: { "tx.power_w": 30 } });
    expect(first("agc fast")?.run).toEqual({ kind: "set", changes: { "rx.agc": "FAST" } });
    expect(first("af 20")?.run).toEqual({ kind: "set", changes: { "rx.af_gain_pct": 20 } });
  });

  it("recalls presets by name", () => {
    expect(first("evening")?.run).toEqual({ kind: "preset", id: "p2" });
  });

  it("runs actions", () => {
    expect(first("a=b")?.run).toEqual({ kind: "action", name: "vfo.equalize" });
    expect(first("tune")?.run).toEqual({ kind: "action", name: "atu.tune" });
  });

  it("never offers PTT", () => {
    expect(suggest("ptt", ctx).some((c) => c.run.kind === "set" && "ptt" in c.run.changes)).toBe(false);
  });
});
