"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatValue, limitsFor } from "@/lib/radio";
import type { CatalogParam, ParamCap, Value } from "@/lib/types";
import { PARAMS, type RadioApi } from "./useRadio";

export function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string; tone?: "tx" }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      className={`toggle ${props.checked ? "on" : ""} ${props.tone ?? ""}`}
      onClick={() => props.onChange(!props.checked)}
    >
      <span className="knob" />
    </button>
  );
}

export function Segmented<T extends string | number>(props: {
  value: T;
  options: { value: T; label: string; title?: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
  label: string;
  size?: "lg";
}) {
  return (
    <div className={`segmented ${props.size ?? ""}`} role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === props.value}
          title={o.title}
          disabled={props.disabled}
          className={o.value === props.value ? "active" : ""}
          onClick={() => o.value !== props.value && props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Range slider. Receive settings update live while dragging; transmit
 * settings (live = false) are sent once, when you let go, so they can be
 * confirmed.
 */
export function Slider(props: {
  value: number;
  min: number;
  max: number;
  step: number;
  live: boolean;
  disabled?: boolean;
  label: string;
  format: (v: number) => string;
  onSet: (v: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? props.value;
  const last = useRef<number | null>(null);
  useEffect(() => {
    if (draft !== null && draft === props.value) setDraft(null);
  }, [props.value, draft]);
  const commit = () => {
    if (draft !== null && !props.live && draft !== props.value) props.onSet(draft);
    if (!props.live) setDraft(null);
  };
  const pct = ((shown - props.min) / (props.max - props.min)) * 100;
  return (
    <div className="slider">
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={shown}
        disabled={props.disabled}
        aria-label={props.label}
        aria-valuetext={props.format(shown)}
        style={{ "--pct": `${pct}%` } as React.CSSProperties}
        onChange={(e) => {
          const v = Number(e.target.value);
          setDraft(v);
          if (props.live && v !== last.current) {
            last.current = v;
            props.onSet(v);
          }
        }}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <output className="slider-value">{props.format(shown)}</output>
    </div>
  );
}

/** Builds the right control for a catalog parameter from the radio's capabilities. */
export function ParamControl({ api, k, compact }: { api: RadioApi; k: string; compact?: boolean }) {
  const p = PARAMS.get(k);
  const cap = api.caps.params[k];
  if (!p || !cap) return null; // this radio does not have it
  const value = api.values[k];
  const disabled = api.readOnly || cap.access !== "rw" || !api.values["radio.powered"];
  const set = (v: Value) => api.set({ [k]: v }, { inline: true });
  const confirming = api.confirmReq && api.confirmReq.keys.length === 1 && api.confirmReq.keys[0] === k ? api.confirmReq : null;

  return (
    <div className={`param ${compact ? "compact" : ""} risk-${p.risk}`} data-key={k}>
      <label className="param-label" title={p.description}>
        {p.label}
        {p.risk === "tx" && <span className="tx-dot" title="Transmit setting: asks you to confirm" aria-label="transmit setting" />}
      </label>
      <div className="param-control">{widget(p, cap, value, set, disabled, String(api.values.mode))}</div>
      {confirming && <InlineConfirm req={confirming} />}
    </div>
  );
}

function widget(p: CatalogParam, cap: ParamCap, value: Value | undefined, set: (v: Value) => void, disabled: boolean, mode: string): ReactNode {
  if (p.type === "bool") return <Toggle checked={value === true} onChange={set} disabled={disabled} label={p.label} tone={p.risk === "tx" ? "tx" : undefined} />;
  if (p.type === "enum") {
    const values = cap.values ?? p.values ?? [];
    return (
      <Segmented
        value={String(value)}
        options={values.map((v) => ({ value: v, label: enumLabel(v) }))}
        onChange={set}
        disabled={disabled}
        label={p.label}
      />
    );
  }
  const { min = 0, max = 100, step = p.type === "int" ? 1 : 1 } = limitsFor(cap, mode);
  const n = typeof value === "number" ? value : min;
  if ((max - min) / step <= 3) {
    const options = [];
    for (let v = min; v <= max; v += step) options.push({ value: v, label: v === 0 && p.unit === "dB" ? "Off" : formatValue(p, v) });
    return <Segmented value={n} options={options} onChange={set} disabled={disabled} label={p.label} />;
  }
  return (
    <Slider
      value={n}
      min={min}
      max={max}
      step={step}
      live={p.risk === "rx"}
      disabled={disabled}
      label={p.label}
      format={(v) => formatValue(p, v)}
      onSet={set}
    />
  );
}

export function enumLabel(v: string): string {
  return { FIL1: "1", FIL2: "2", FIL3: "3", AMP1: "Amp 1", AMP2: "Amp 2", OFF: "Off", FAST: "Fast", MID: "Mid", SLOW: "Slow" }[v] ?? v.replace("_R", "-R");
}

export function InlineConfirm({ req }: { req: NonNullable<RadioApi["confirmReq"]> }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const d = req.diff.find((x) => x.key === req.keys[0]);
  const p = d ? PARAMS.get(d.key) : undefined;
  return (
    <div className="inline-confirm" role="alertdialog" aria-label={req.title}>
      <span>
        {p ? (
          <>
            {p.label} <b>{formatValue(p, d!.before)}</b> → <b>{formatValue(p, d!.after)}</b>?
          </>
        ) : (
          req.title
        )}
      </span>
      <button ref={ref} type="button" className="btn tx small" onClick={() => req.resolve(true)}>
        {req.confirmLabel}
      </button>
      <button
        type="button"
        className="btn ghost small"
        onClick={() => req.resolve(false)}
        onKeyDown={(e) => e.key === "Escape" && req.resolve(false)}
      >
        Cancel
      </button>
    </div>
  );
}

/** A toggle with its level slider beside it (NB + NB level, NR + NR level, ...). */
export function PairedControl({ api, toggle, level }: { api: RadioApi; toggle: string; level: string }) {
  const lp = PARAMS.get(level);
  const lc = api.caps.params[level];
  const tp = PARAMS.get(toggle);
  if (!tp || !api.caps.params[toggle]) return null;
  const on = api.values[toggle] === true;
  const disabled = api.readOnly || !api.values["radio.powered"];
  const confirming = api.confirmReq && api.confirmReq.keys.length === 1 && [toggle, level].includes(api.confirmReq.keys[0]) ? api.confirmReq : null;
  return (
    <div className={`param paired risk-${tp.risk}`} data-key={toggle}>
      <label className="param-label" title={tp.description}>
        {tp.label}
        {tp.risk === "tx" && <span className="tx-dot" title="Transmit setting: asks you to confirm" />}
      </label>
      <div className="param-control">
        <Toggle checked={on} onChange={(v) => api.set({ [toggle]: v }, { inline: true })} disabled={disabled} label={tp.label} tone={tp.risk === "tx" ? "tx" : undefined} />
        {lp && lc && (
          <Slider
            value={Number(api.values[level] ?? 0)}
            min={lc.min ?? 0}
            max={lc.max ?? 100}
            step={lc.step ?? 1}
            live={lp.risk === "rx"}
            disabled={disabled || !on}
            label={lp.label}
            format={(v) => formatValue(lp, v)}
            onSet={(v) => api.set({ [level]: v }, { inline: true })}
          />
        )}
      </div>
      {confirming && <InlineConfirm req={confirming} />}
    </div>
  );
}

/** Press and hold for `ms` to run; shows progress while holding. For actions that transmit. */
export function HoldButton(props: { ms: number; onFire: () => void; disabled?: boolean; children: ReactNode; className?: string; title?: string }) {
  const [progress, setProgress] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const start = () => {
    if (props.disabled) return;
    const t0 = Date.now();
    timer.current = setInterval(() => {
      const p = Math.min(1, (Date.now() - t0) / props.ms);
      setProgress(p);
      if (p >= 1) {
        stop();
        props.onFire();
      }
    }, 30);
  };
  const stop = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    setProgress(0);
  };
  return (
    <button
      type="button"
      className={`btn hold ${props.className ?? ""}`}
      disabled={props.disabled}
      title={props.title}
      style={{ "--hold": `${progress * 100}%` } as React.CSSProperties}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => (e.key === " " || e.key === "Enter") && !e.repeat && start()}
      onKeyUp={stop}
    >
      {props.children}
    </button>
  );
}
