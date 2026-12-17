"use client";

import { useEffect, useState } from "react";
import { bandCommand } from "@/lib/commands";
import { findRange, sMeterFraction, sUnits } from "@/lib/radio";
import { HoldButton, PairedControl, ParamControl, Segmented, enumLabel } from "./controls";
import { MODEL, type RadioApi } from "./useRadio";

// ------------------------------------------------------------------ bands

const BAND_MEMORY_KEY = "radio-control.band-memory";

export function useBandMemory(api: RadioApi) {
  const [memory, setMemory] = useState<Record<string, number>>({});
  useEffect(() => {
    try {
      setMemory(JSON.parse(localStorage.getItem(BAND_MEMORY_KEY) ?? "{}"));
    } catch {
      /* ignore */
    }
  }, []);
  const hz = Number(api.values["rx.freq_hz"]);
  useEffect(() => {
    const band = findRange(hz, api.caps.tx_ranges_hz);
    if (!band?.label) return;
    setMemory((m) => {
      if (m[band.label!] === hz) return m;
      const next = { ...m, [band.label!]: hz };
      localStorage.setItem(BAND_MEMORY_KEY, JSON.stringify(next));
      return next;
    });
  }, [hz, api.caps.tx_ranges_hz]);
  return memory;
}

export function BandBar({ api, memory }: { api: RadioApi; memory: Record<string, number> }) {
  const hz = Number(api.values["rx.freq_hz"]);
  const current = findRange(hz, api.caps.tx_ranges_hz);
  const modes = api.caps.params.mode?.values ?? [];
  const disabled = api.readOnly || !api.values["radio.powered"];
  return (
    <section className="card bands" aria-label="Bands">
      <h2>Band</h2>
      <div className="band-grid">
        {api.caps.tx_ranges_hz.map((b) => {
          const inPlan = MODEL.safety_limits.tx_allowed.some((r) => r.min_hz < b.max_hz && r.max_hz > b.min_hz);
          const cmd = bandCommand(b, { bandMemory: memory }, String(api.values.mode), modes);
          return (
            <button
              key={b.label}
              type="button"
              className={`band ${current?.label === b.label ? "active" : ""} ${inPlan ? "" : "noplan"}`}
              title={`${cmd.hint}${inPlan ? "" : " · not in your band plan"}`}
              disabled={disabled}
              onClick={() => cmd.run.kind === "set" && api.set(cmd.run.changes)}
            >
              {b.label?.replace(" m", "")}
              <small>m</small>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ------------------------------------------------------------ mode, VFO

export function ModePanel({ api }: { api: RadioApi }) {
  const modes = api.caps.params.mode?.values ?? [];
  const disabled = api.readOnly || !api.values["radio.powered"];
  return (
    <section className="card" aria-label="Mode and filter">
      <h2>Mode</h2>
      <Segmented
        size="lg"
        value={String(api.values.mode)}
        options={modes.map((m) => ({ value: m, label: enumLabel(m) }))}
        onChange={(m) => api.set({ mode: m })}
        disabled={disabled}
        label="Mode"
      />
      <div className="param-list">
        <ParamControl api={api} k="mode.data" />
        <ParamControl api={api} k="rx.filter" />
        <ParamControl api={api} k="rx.bandwidth_hz" />
      </div>
    </section>
  );
}

export function VfoPanel({ api }: { api: RadioApi }) {
  const disabled = api.readOnly || !api.values["radio.powered"];
  const has = (a: string) => api.caps.actions.includes(a);
  return (
    <section className="card" aria-label="VFO, split and RIT">
      <h2>VFO</h2>
      <div className="row">
        {api.caps.params["vfo.active"] && (
          <Segmented
            value={String(api.values["vfo.active"])}
            options={[{ value: "A", label: "A" }, { value: "B", label: "B" }]}
            onChange={(v) => api.set({ "vfo.active": v })}
            disabled={disabled}
            label="Active VFO"
          />
        )}
        {has("vfo.equalize") && (
          <button type="button" className="btn" disabled={disabled} onClick={() => api.action("vfo.equalize")} title="Copy this VFO to the other">
            A = B
          </button>
        )}
        {has("vfo.swap") && (
          <button type="button" className="btn" disabled={disabled} onClick={() => api.action("vfo.swap")} title="Exchange the two VFOs">
            A ⇄ B
          </button>
        )}
      </div>
      <div className="param-list">
        <ParamControl api={api} k="split.enabled" />
        <PairedControl api={api} toggle="rit.enabled" level="rit.offset_hz" />
        <ParamControl api={api} k="xit.enabled" />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- meters

export function MetersPanel({ api }: { api: RadioApi }) {
  const m = api.meters;
  const tx = api.values["status.transmitting"] === true;
  const has = (k: string) => api.caps.meters.includes(k) && m[k] !== undefined;
  const dbm = m["meter.signal_dbm"] ?? -127;
  const swr = m["meter.swr"] ?? 1;
  const maxPo = api.caps.params["tx.power_w"]?.max ?? 100;
  return (
    <section className={`card meters ${tx ? "tx" : ""}`} aria-label="Meters">
      <h2>
        Meters
        <span className={`squelch ${api.values["status.squelch_open"] ? "open" : ""}`} title="Squelch open">
          {tx ? "TX" : api.values["status.squelch_open"] ? "Signal" : "Squelched"}
        </span>
      </h2>
      {!tx && has("meter.signal_dbm") && (
        <div className="meter big" title={PARAMS_METER("meter.signal_dbm")}>
          <div className="meter-head">
            <span>S</span>
            <b>{sUnits(dbm)}</b>
            <span className="muted">{dbm.toFixed(0)} dBm</span>
          </div>
          <Bar fraction={sMeterFraction(dbm)} zone={(-73 + 127) / 114} />
          <div className="scale">
            {["1", "3", "5", "7", "9", "+20", "+40", "+60"].map((s) => (
              <span key={s}>{s}</span>
            ))}
          </div>
        </div>
      )}
      {tx && (
        <>
          {has("meter.po_w") && <MeterRow label="Power" value={`${(m["meter.po_w"] ?? 0).toFixed(0)} W`} fraction={(m["meter.po_w"] ?? 0) / maxPo} />}
          {has("meter.swr") && (
            <MeterRow
              label="SWR"
              value={swr.toFixed(1)}
              fraction={Math.min(1, (swr - 1) / 2.5)}
              zone={(2 - 1) / 2.5}
              danger={swr > MODEL.safety_limits.swr_alarm}
            />
          )}
          {has("meter.alc_pct") && <MeterRow label="ALC" value={`${(m["meter.alc_pct"] ?? 0).toFixed(0)}%`} fraction={(m["meter.alc_pct"] ?? 0) / 100} zone={0.6} />}
          {has("meter.comp_db") && api.values["tx.comp.enabled"] === true && (
            <MeterRow label="Comp" value={`${(m["meter.comp_db"] ?? 0).toFixed(0)} dB`} fraction={(m["meter.comp_db"] ?? 0) / 30} />
          )}
        </>
      )}
      <div className="supply">
        {has("meter.vd_v") && <span title="Supply voltage">{(m["meter.vd_v"] ?? 0).toFixed(1)} V</span>}
        {has("meter.id_a") && <span title="Supply current">{(m["meter.id_a"] ?? 0).toFixed(1)} A</span>}
      </div>
    </section>
  );
}

function PARAMS_METER(k: string) {
  return MODEL.catalog.meters.find((x) => x.key === k)?.description ?? "";
}

function Bar({ fraction, zone, danger }: { fraction: number; zone?: number; danger?: boolean }) {
  return (
    <div className={`bar ${danger ? "danger" : ""}`}>
      <div className="bar-fill" style={{ width: `${Math.max(0, Math.min(1, fraction)) * 100}%` }} />
      {zone !== undefined && <div className="bar-zone" style={{ left: `${zone * 100}%` }} />}
    </div>
  );
}

function MeterRow(props: { label: string; value: string; fraction: number; zone?: number; danger?: boolean }) {
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{props.label}</span>
        <b className={props.danger ? "danger-text" : ""}>{props.value}</b>
      </div>
      <Bar fraction={props.fraction} zone={props.zone} danger={props.danger} />
    </div>
  );
}

// --------------------------------------------------------------- receive

export function ReceivePanel({ api }: { api: RadioApi }) {
  return (
    <section className="card" aria-label="Receive">
      <h2>Receive</h2>
      <div className="param-list">
        <ParamControl api={api} k="rx.af_gain_pct" />
        <ParamControl api={api} k="rx.rf_gain_pct" />
        <ParamControl api={api} k="rx.squelch_pct" />
        <ParamControl api={api} k="rx.agc" />
        <ParamControl api={api} k="rx.preamp" />
        <ParamControl api={api} k="rx.atten_db" />
        <PairedControl api={api} toggle="rx.nb.enabled" level="rx.nb.level_pct" />
        <PairedControl api={api} toggle="rx.nr.enabled" level="rx.nr.level_pct" />
        <ParamControl api={api} k="rx.notch.auto" />
        <ParamControl api={api} k="rx.notch.manual" />
        <OtherParams api={api} group="receive" shown={RX_SHOWN} />
      </div>
    </section>
  );
}

const RX_SHOWN = new Set([
  "rx.af_gain_pct", "rx.rf_gain_pct", "rx.squelch_pct", "rx.agc", "rx.preamp", "rx.atten_db",
  "rx.nb.enabled", "rx.nb.level_pct", "rx.nr.enabled", "rx.nr.level_pct", "rx.notch.auto", "rx.notch.manual",
]);
const TX_SHOWN = new Set(["tx.power_w", "tx.mic_gain_pct", "tx.comp.enabled", "tx.comp.level_pct", "tx.vox.enabled", "atu.enabled", "ptt"]);

/** Anything a future radio offers in this group that has no hand-placed control yet still appears. */
function OtherParams({ api, group, shown }: { api: RadioApi; group: string; shown: Set<string> }) {
  const extra = MODEL.catalog.params.filter((p) => p.group === group && !shown.has(p.key) && api.caps.params[p.key]);
  return (
    <>
      {extra.map((p) => (
        <ParamControl key={p.key} api={api} k={p.key} />
      ))}
    </>
  );
}

// -------------------------------------------------------------- transmit

export function TransmitPanel({ api }: { api: RadioApi }) {
  const tx = api.values["status.transmitting"] === true;
  const keyed = api.values.ptt === true;
  const disabled = api.readOnly || !api.values["radio.powered"];
  const canTx = api.user.licensed && api.user.role !== "viewer";
  const tuneAction = api.caps.actions.includes("atu.tune");
  return (
    <section className={`card transmit ${tx ? "keyed-card" : ""}`} aria-label="Transmit">
      <h2>
        Transmit
        {api.user.role === "viewer" ? <span className="pill">view only</span> : !api.user.licensed && <span className="pill warn" title="Transmit settings go to a licensed operator for approval">needs approval</span>}
      </h2>
      <div className="param-list">
        <ParamControl api={api} k="tx.power_w" />
        <ParamControl api={api} k="tx.mic_gain_pct" />
        <PairedControl api={api} toggle="tx.comp.enabled" level="tx.comp.level_pct" />
        <ParamControl api={api} k="tx.vox.enabled" />
        <ParamControl api={api} k="atu.enabled" />
        <OtherParams api={api} group="transmit" shown={TX_SHOWN} />
      </div>
      <div className="tx-buttons">
        {tuneAction && (
          <HoldButton
            ms={800}
            className="tune"
            disabled={disabled || !canTx || tx}
            title="Hold to tune the antenna. Transmits a low-power carrier for a few seconds."
            onFire={() => api.action("atu.tune", { confirm: true })}
          >
            Hold to tune
          </HoldButton>
        )}
        {api.caps.params.ptt && (
          <button
            type="button"
            className={`btn ptt ${keyed ? "keyed" : ""}`}
            disabled={disabled || !canTx}
            aria-pressed={keyed}
            title="Hold to transmit. Release to stop."
            onPointerDown={(e) => {
              (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
              void api.set({ ptt: true }, { confirm: true });
            }}
            onPointerUp={() => void api.set({ ptt: false })}
            onPointerCancel={() => void api.set({ ptt: false })}
            onKeyDown={(e) => (e.key === " " || e.key === "Enter") && !e.repeat && api.set({ ptt: true }, { confirm: true })}
            onKeyUp={(e) => (e.key === " " || e.key === "Enter") && api.set({ ptt: false })}
          >
            {keyed ? "ON AIR" : "Hold to talk"}
          </button>
        )}
      </div>
      <p className="hint">
        {api.user.licensed || api.user.role === "viewer"
          ? "Transmit settings ask you to confirm. PTT and Tune need a press and hold."
          : "You are not marked as licensed: PTT and Tune are off, and transmit settings are sent to a licensed operator to approve."}
      </p>
    </section>
  );
}

// ---------------------------------------------------------------- system

export function SystemPanel({ api }: { api: RadioApi }) {
  const powered = api.values["radio.powered"] !== false;
  const admin = api.user.role === "admin";
  const has = (a: string) => api.caps.actions.includes(a);
  const [channel, setChannel] = useState(1);
  const mem = api.caps.memory_channels;
  return (
    <section className="card" aria-label="Memory and power">
      <h2>Memory &amp; power</h2>
      {api.caps.params["memory.channel"] && mem && (
        <div className="row">
          <label className="param-label" htmlFor="mem-ch">
            Channel
          </label>
          <input
            id="mem-ch"
            type="number"
            className="num"
            min={mem.first}
            max={mem.last}
            value={channel}
            onChange={(e) => setChannel(Number(e.target.value))}
          />
          <button type="button" className="btn" disabled={api.readOnly || !powered} onClick={() => api.set({ "memory.channel": channel })}>
            Recall
          </button>
          {has("memory.write") && (
            <button
              type="button"
              className="btn ghost"
              disabled={api.readOnly || !powered || !admin}
              title={admin ? "Store the current frequency and mode in this channel" : "Admins only"}
              onClick={() => api.action("memory.write", { args: { channel } })}
            >
              Store
            </button>
          )}
        </div>
      )}
      <div className="row">
        <span className={`power-state ${powered ? "on" : ""}`}>{powered ? "Radio on" : "Radio off"}</span>
        {has(powered ? "radio.power_off" : "radio.power_on") && (
          <button
            type="button"
            className="btn ghost"
            disabled={api.readOnly || !admin}
            title={admin ? "" : "Admins only"}
            onClick={() => api.action(powered ? "radio.power_off" : "radio.power_on")}
          >
            {powered ? "Power off" : "Power on"}
          </button>
        )}
      </div>
      {!admin && <p className="hint">Storing memories and switching power need the admin role.</p>}
    </section>
  );
}

