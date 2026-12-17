import type { Preset } from "./control-api";

/** Starter presets so the first feedback round has something to recall. */
export const SEED_PRESETS: Omit<Preset, "created_at" | "updated_at">[] = [
  {
    id: "preset_ft8_20m",
    name: "FT8 20 m",
    builtin: true,
    values: { "rx.freq_hz": 14074000, mode: "USB", "mode.data": true, "rx.filter": "FIL1", "rx.bandwidth_hz": 3000, "rx.agc": "FAST", "tx.power_w": 30 },
  },
  {
    id: "preset_evening_net_40m",
    name: "Evening net 40 m",
    builtin: true,
    values: { "rx.freq_hz": 7185000, mode: "LSB", "mode.data": false, "rx.filter": "FIL2", "rx.bandwidth_hz": 2400, "rx.agc": "MID", "tx.power_w": 50 },
  },
  {
    id: "preset_cw_40m",
    name: "CW 40 m",
    builtin: true,
    values: { "rx.freq_hz": 7030000, mode: "CW", "mode.data": false, "rx.filter": "FIL1", "rx.bandwidth_hz": 500, "rx.agc": "FAST" },
  },
  {
    id: "preset_wwv_10",
    name: "WWV 10 MHz (listen)",
    builtin: true,
    values: { "rx.freq_hz": 10000000, mode: "AM", "mode.data": false, "rx.filter": "FIL1", "rx.bandwidth_hz": 3600, "rx.agc": "SLOW" },
  },
];
