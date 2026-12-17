// The ⌘K command palette: turns what an operator types into suggested
// commands. Pure, so it is easy to test, and later the AI assistant can use
// the same vocabulary.

import { BAND_HOME_HZ, formatMHz, formatValue, parseFreq, sidebandFor } from "./radio";
import type { Capabilities, Catalog, Range, Values } from "./types";

export type CommandRun =
  | { kind: "set"; changes: Values }
  | { kind: "action"; name: string }
  | { kind: "preset"; id: string };

export interface Command {
  id: string;
  title: string;
  hint?: string;
  run: CommandRun;
}

export interface CommandContext {
  catalog: Catalog;
  caps: Capabilities;
  values: Values;
  presets: { id: string; name: string }[];
  bands: Range[];
  /** Last frequency used per band label. */
  bandMemory?: Record<string, number>;
}

const MODE_ALIASES: Record<string, string> = { "cw-r": "CW_R", cwr: "CW_R", "rtty-r": "RTTY_R", rttyr: "RTTY_R" };
/** Words people use for parameters, besides their catalog labels. */
const PARAM_ALIASES: Record<string, string> = {
  power: "tx.power_w",
  pwr: "tx.power_w",
  af: "rx.af_gain_pct",
  volume: "rx.af_gain_pct",
  vol: "rx.af_gain_pct",
  rf: "rx.rf_gain_pct",
  sql: "rx.squelch_pct",
  nb: "rx.nb.enabled",
  nr: "rx.nr.enabled",
  notch: "rx.notch.auto",
  anf: "rx.notch.auto",
  att: "rx.atten_db",
  atten: "rx.atten_db",
  pre: "rx.preamp",
  amp: "rx.preamp",
  mic: "tx.mic_gain_pct",
  comp: "tx.comp.enabled",
  bw: "rx.bandwidth_hz",
  width: "rx.bandwidth_hz",
  data: "mode.data",
  atu: "atu.enabled",
  tuner: "atu.enabled",
  split: "split.enabled",
  rit: "rit.enabled",
  xit: "xit.enabled",
  vox: "tx.vox.enabled",
  agc: "rx.agc",
  filter: "rx.filter",
};
/** Never offered from the palette: keying needs the hold-to-talk button. */
const NOT_FROM_PALETTE = new Set(["ptt"]);

export function suggest(query: string, ctx: CommandContext): Command[] {
  const q = query.trim().toLowerCase();
  // Higher scores first: band 5, frequency 4, exact name 3, prefix 2, partial 1.
  const scored: { c: Command; score: number; order: number }[] = [];
  const add = (c: Command, score = 3) => {
    const existing = scored.find((x) => x.c.id === c.id);
    if (existing) existing.score = Math.max(existing.score, score);
    else scored.push({ c, score, order: scored.length });
  };
  const out = () => scored.sort((a, b) => b.score - a.score || a.order - b.order).map((x) => x.c);
  const modes = ctx.caps.params.mode?.values ?? [];
  const mode = String(ctx.values.mode ?? "");

  if (!q) {
    for (const p of ctx.presets) add(presetCommand(p));
    add({ id: "hint", title: "Type a frequency, band, mode or setting", hint: "14.074 usb · 40m · power 30 · nb", run: { kind: "set", changes: {} } });
    return out().slice(0, 9);
  }

  const words = q.split(/\s+/);

  // "20m", "20 m", "band 20"
  const bandMatch = q.match(/^(?:band\s*)?(\d+)\s*m?$/);
  if (bandMatch && (q.includes("m") || q.startsWith("band"))) {
    const band = ctx.bands.find((b) => b.label?.replace(/\s/g, "") === `${bandMatch[1]}m`);
    if (band?.label) add(bandCommand(band, ctx, mode, modes), 5);
  }
  const isBand = scored.length > 0;

  // "14.074", "7074k usb", "14.2 lsb"
  const hz = parseFreq(words[0]);
  if (hz !== null && words.length <= 2 && !isBand) {
    const wantMode = words[1] ? matchMode(words[1], modes) : null;
    if (!words[1] || wantMode) {
      const changes: Values = { "rx.freq_hz": hz };
      const m = wantMode ?? sidebandFor(hz, mode);
      if (m !== mode && modes.includes(m)) changes.mode = m;
      add({ id: `freq:${hz}:${changes.mode ?? ""}`, title: `Tune to ${formatMHz(hz)}${changes.mode ? ` ${label(String(changes.mode))}` : ""}`, run: { kind: "set", changes } }, 4);
    }
  }

  // Modes: "usb", "cw-r"
  const m = matchMode(q, modes);
  if (m && m !== mode) add({ id: `mode:${m}`, title: `Mode ${label(m)}`, run: { kind: "set", changes: { mode: m } } }, 3.5);

  // Presets
  for (const p of ctx.presets) {
    const n = p.name.toLowerCase();
    if (n.includes(q)) add(presetCommand(p), n === q ? 3 : n.startsWith(q) ? 2 : 1);
  }

  // Parameters: "nb", "noise blanker", "power 30", "agc fast", "preamp off"
  const [head, ...rest] = words;
  const arg = rest.join(" ");
  for (const p of ctx.catalog.params) {
    const cap = ctx.caps.params[p.key];
    if (!cap || cap.access !== "rw" || NOT_FROM_PALETTE.has(p.key) || p.key.endsWith("freq_hz") || p.key === "mode") continue;
    const names = [p.label.toLowerCase(), ...Object.entries(PARAM_ALIASES).filter(([, k]) => k === p.key).map(([a]) => a)];
    const exact = names.some((n) => n === q || n === head || (arg && n === words.slice(0, -1).join(" ")));
    const prefix = q.length >= 3 && names.some((n) => n.startsWith(q));
    if (!exact && !prefix) continue;
    const score = exact ? 3 : 2;
    const valueWord = names.includes(q) || names.some((n) => n.startsWith(q)) ? "" : words.at(-1)!;
    const cur = ctx.values[p.key];

    if (p.type === "bool") {
      const want = valueWord === "on" ? true : valueWord === "off" ? false : !cur;
      add({ id: `set:${p.key}:${want}`, title: `${want ? "Turn on" : "Turn off"} ${p.label}`, hint: p.risk === "tx" ? "transmit setting" : undefined, run: { kind: "set", changes: { [p.key]: want } } }, score);
    } else if (p.type === "enum") {
      const values = cap.values ?? p.values ?? [];
      const hits = valueWord ? values.filter((v) => v.toLowerCase() === valueWord || v.toLowerCase().endsWith(valueWord)) : values.filter((v) => v !== cur);
      for (const v of hits) add({ id: `set:${p.key}:${v}`, title: `${p.label} ${label(v)}`, run: { kind: "set", changes: { [p.key]: v } } }, score);
    } else if (valueWord) {
      const n = Number(valueWord.replace(/[a-z%]+$/, ""));
      if (Number.isFinite(n)) {
        const v = p.type === "int" ? Math.round(n) : n;
        add({ id: `set:${p.key}:${v}`, title: `${p.label} ${formatValue(p, v)}`, hint: p.risk === "tx" ? "transmit setting" : undefined, run: { kind: "set", changes: { [p.key]: v } } }, score);
      }
    }
  }

  // Actions: "tune", "a=b", "swap"
  for (const a of ctx.catalog.actions) {
    if (!ctx.caps.actions.includes(a.name)) continue;
    const names = [a.label.toLowerCase(), a.name, ...(a.name === "vfo.swap" ? ["swap", "a/b", "a<>b"] : []), ...(a.name === "vfo.equalize" ? ["a=b", "equalize"] : [])];
    const exact = names.some((n) => n === q || n.split(/[ .]/).includes(q));
    if (exact || (q.length >= 3 && names.some((n) => n.includes(q))))
      add({ id: `action:${a.name}`, title: a.label, hint: a.transmits ? "transmits" : a.risk === "system" ? "admin" : undefined, run: { kind: "action", name: a.name } }, exact ? 3.5 : 1);
  }

  return out().slice(0, 9);
}

function matchMode(word: string, modes: string[]): string | null {
  const w = word.toLowerCase();
  const m = MODE_ALIASES[w] ?? modes.find((x) => x.toLowerCase() === w);
  return m && modes.includes(m) ? m : null;
}

function label(v: string) {
  return v.replace("_R", "-R");
}

function presetCommand(p: { id: string; name: string }): Command {
  return { id: `preset:${p.id}`, title: `Recall ${p.name}`, hint: "preset", run: { kind: "preset", id: p.id } };
}

export function bandCommand(band: Range, ctx: Pick<CommandContext, "bandMemory">, mode: string, modes: string[]): Command {
  const hz = ctx.bandMemory?.[band.label!] ?? BAND_HOME_HZ[band.label!] ?? band.min_hz;
  const changes: Values = { "rx.freq_hz": hz };
  const m = sidebandFor(hz, mode);
  if (m !== mode && modes.includes(m)) changes.mode = m;
  return { id: `band:${band.label}`, title: `${band.label} band`, hint: formatMHz(hz), run: { kind: "set", changes } };
}
