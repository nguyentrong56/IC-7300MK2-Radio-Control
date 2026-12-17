// Pure helpers shared by the UI, the Control API and the mock device manager.

import type { CatalogParam, ParamCap, Range, Value, Violation } from "./types";

// ------------------------------------------------------------ frequencies

/** 14074000 -> "14.074.000" (MHz . kHz . Hz). */
export function formatFreq(hz: number): string {
  const n = Math.max(0, Math.round(hz));
  const mhz = Math.floor(n / 1e6);
  const khz = Math.floor((n % 1e6) / 1e3);
  const h = n % 1e3;
  return `${mhz}.${String(khz).padStart(3, "0")}.${String(h).padStart(3, "0")}`;
}

/** 14074000 -> "14.074 MHz", 7185500 -> "7.1855 MHz". */
export function formatMHz(hz: number): string {
  const s = (hz / 1e6).toFixed(6).replace(/0+$/, "");
  const [whole, frac = ""] = s.split(".");
  return `${whole}.${frac.padEnd(3, "0")} MHz`;
}

/**
 * Reads a frequency typed by a person.
 *   "14.074" -> 14074000 (MHz when there is a decimal point and it is < 100)
 *   "14074"  -> 14074000 (kHz for 1000..99999)
 *   "7"      -> 7000000  (MHz below 100)
 *   "7074k", "7.074M", "14074000Hz" use the suffix.
 */
export function parseFreq(input: string): number | null {
  const m = input.trim().toLowerCase().replace(/,/g, "").replace(/\s+/g, "").match(/^(\d+(?:\.\d+)?|\.\d+)(mhz|khz|hz|m|k)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2];
  let hz: number;
  if (unit === "mhz" || unit === "m") hz = n * 1e6;
  else if (unit === "khz" || unit === "k") hz = n * 1e3;
  else if (unit === "hz") hz = n;
  else if (n < 100) hz = n * 1e6;
  else if (n < 100000) hz = n * 1e3;
  else hz = n;
  return Math.round(hz);
}

export function findRange(hz: number, ranges: Range[]): Range | undefined {
  return ranges.find((r) => hz >= r.min_hz && hz <= r.max_hz);
}

/** Usual starting frequency per band (the FT8 calling frequency, which most operators know). */
export const BAND_HOME_HZ: Record<string, number> = {
  "160 m": 1840000,
  "80 m": 3573000,
  "60 m": 5357000,
  "40 m": 7074000,
  "30 m": 10136000,
  "20 m": 14074000,
  "17 m": 18100000,
  "15 m": 21074000,
  "12 m": 24915000,
  "10 m": 28074000,
  "6 m": 50313000,
};

/** Convention: LSB below 10 MHz, USB above (60 m is USB by regulation). */
export function sidebandFor(hz: number, mode: string): string {
  if (mode !== "LSB" && mode !== "USB") return mode;
  if (hz >= 5330500 && hz <= 5406500) return "USB";
  return hz < 10e6 ? "LSB" : "USB";
}

// ----------------------------------------------------------------- meters

/** S9 = -73 dBm on HF, 6 dB per S-unit. */
export function sUnits(dbm: number): string {
  if (dbm >= -73) {
    const over = Math.round((dbm + 73) / 10) * 10;
    return over <= 0 ? "S9" : `S9+${over}`;
  }
  const s = Math.max(0, Math.floor((dbm + 127) / 6));
  return `S${Math.min(9, s)}`;
}

/** 0..1 position on an S-meter running from S0 (-127 dBm) to S9+60 (-13 dBm). */
export function sMeterFraction(dbm: number): number {
  return Math.min(1, Math.max(0, (dbm + 127) / 114));
}

// ------------------------------------------------------------- validation

export function valueMatchesType(p: CatalogParam, v: unknown): v is Value {
  switch (p.type) {
    case "int":
      return typeof v === "number" && Number.isInteger(v);
    case "real":
      return typeof v === "number" && Number.isFinite(v);
    case "bool":
      return typeof v === "boolean";
    case "enum":
    case "string":
      return typeof v === "string";
  }
}

/** Limits for a parameter, taking per-mode overrides into account. */
export function limitsFor(cap: ParamCap, mode?: string): { min?: number; max?: number; step?: number } {
  const override = mode ? cap.per_mode?.[mode] : undefined;
  return { min: override?.min ?? cap.min, max: override?.max ?? cap.max, step: cap.step };
}

/** Type, enum and range checks for one value. Safety rules (band plan, power) live in the device manager. */
export function checkValue(p: CatalogParam, cap: ParamCap, v: unknown, mode?: string): Violation | null {
  const key = p.key;
  if (!valueMatchesType(p, v)) return { key, code: "WRONG_TYPE", message: `${p.label} must be ${describeType(p)}.` };
  if (p.type === "enum") {
    const allowed = cap.values ?? p.values ?? [];
    if (!allowed.includes(v as string))
      return { key, code: "INVALID_VALUE", message: `${p.label} cannot be ${v}. Choose ${allowed.join(", ")}.` };
  }
  if (typeof v === "number") {
    const { min, max, step } = limitsFor(cap, mode);
    if ((min !== undefined && v < min) || (max !== undefined && v > max)) {
      const unit = p.unit ? ` ${p.unit}` : "";
      const where = mode && cap.per_mode?.[mode] ? ` in ${mode}` : "";
      return { key, code: "OUT_OF_RANGE", message: `${p.label} must be ${min}–${max}${unit}${where}.` };
    }
    if (step && step > 1 && min !== undefined && (v - min) % step !== 0)
      return { key, code: "INVALID_VALUE", message: `${p.label} moves in steps of ${step}${p.unit ? ` ${p.unit}` : ""}.` };
  }
  return null;
}

function describeType(p: CatalogParam): string {
  return { int: "a whole number", real: "a number", bool: "on or off", enum: "one of the listed values", string: "text" }[p.type];
}

/** Human-readable value for logs, toasts and diffs. */
export function formatValue(p: CatalogParam | undefined, v: Value | undefined): string {
  if (v === undefined) return "—";
  if (!p) return String(v);
  if (p.key.endsWith("freq_hz") && typeof v === "number") return formatMHz(v);
  if (p.type === "bool") return v ? "on" : "off";
  if (typeof v === "number") {
    const shown = Number.isInteger(v) ? String(v) : v.toFixed(1);
    if (p.unit === "%") return `${shown}%`;
    return p.unit ? `${shown} ${p.unit}` : shown;
  }
  return String(v).replace("_R", "-R");
}
