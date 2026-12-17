"use client";

import { useEffect, useRef, useState } from "react";
import { findRange, formatFreq, formatMHz, parseFreq } from "@/lib/radio";
import { MODEL, type RadioApi } from "./useRadio";
import { Segmented } from "./controls";

const STEPS = [
  { value: 10, label: "10 Hz" },
  { value: 100, label: "100 Hz" },
  { value: 1000, label: "1k" },
  { value: 5000, label: "5k" },
  { value: 10000, label: "10k" },
];

/**
 * The big frequency readout. Scroll over a digit to change it, use the arrow
 * keys (or − / +) to step, or click to type a frequency.
 */
export function FrequencyDisplay({ api }: { api: RadioApi }) {
  const hz = Number(api.values["rx.freq_hz"]);
  const cap = api.caps.params["rx.freq_hz"];
  const [step, setStep] = useState(100);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const digitsRef = useRef<HTMLDivElement>(null);
  const hzRef = useRef(hz);
  hzRef.current = hz;
  const disabled = api.readOnly || !api.values["radio.powered"];

  const tune = (to: number) => {
    if (disabled) return;
    const clamped = Math.min(cap?.max ?? to, Math.max(cap?.min ?? to, Math.round(to)));
    if (clamped !== hzRef.current) {
      hzRef.current = clamped;
      void api.set({ "rx.freq_hz": clamped });
    }
  };

  // Wheel needs a non-passive listener to stop the page scrolling.
  useEffect(() => {
    const el = digitsRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const place = Number((e.target as HTMLElement).dataset.place ?? NaN);
      if (Number.isNaN(place)) return;
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      tune(hzRef.current + dir * 10 ** place);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  const text15 = formatFreq(hz);
  let place = text15.replace(/\./g, "").length;
  const digits = [...text15].map((ch, i) => {
    if (ch === ".") return <span key={i} className="sep">.</span>;
    place--;
    const p = place;
    return (
      <span key={i} className="digit" data-place={p} title={`Scroll to change by ${p >= 6 ? `${10 ** (p - 6)} MHz` : p >= 3 ? `${10 ** (p - 3)} kHz` : `${10 ** p} Hz`}`}>
        {ch}
      </span>
    );
  });

  const allowed = findRange(hz, MODEL.safety_limits.tx_allowed);
  const band = findRange(hz, api.caps.tx_ranges_hz);
  const split = api.values["split.enabled"] === true;
  const txHz = Number(api.values["tx.freq_hz"]);
  const txAllowed = split ? findRange(txHz, MODEL.safety_limits.tx_allowed) : allowed;

  return (
    <section className="card freq-card" aria-label="Frequency">
      <div className="freq-top">
        <span className="vfo-badge" title="Active VFO">VFO {String(api.values["vfo.active"])}</span>
        <span className={`plan ${txAllowed ? "ok" : "warn"}`}>
          {band?.label ? `${band.label}` : "Outside the amateur bands"}
          {" · "}
          {txAllowed ? "TX allowed" : "receive only (outside your band plan)"}
        </span>
        {api.values["rit.enabled"] === true && Number(api.values["rit.offset_hz"]) !== 0 && (
          <span className="pill">RIT {Number(api.values["rit.offset_hz"]) > 0 ? "+" : ""}{String(api.values["rit.offset_hz"])} Hz</span>
        )}
      </div>

      {editing ? (
        <form
          className="freq-edit"
          onSubmit={(e) => {
            e.preventDefault();
            const v = parseFreq(text);
            if (v === null) {
              api.toast("error", `“${text}” is not a frequency. Try 14.074 or 7074k.`);
              return;
            }
            tune(v);
            setEditing(false);
          }}
        >
          <input
            autoFocus
            aria-label="Type a frequency"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
            placeholder="14.074 or 7074k"
            inputMode="decimal"
          />
          <span className="freq-unit">MHz</span>
        </form>
      ) : (
        <div
          ref={digitsRef}
          className={`freq ${disabled ? "disabled" : ""}`}
          role="spinbutton"
          tabIndex={0}
          aria-label="Frequency"
          aria-valuenow={hz}
          aria-valuetext={formatMHz(hz)}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowRight" || e.key === "+") (e.preventDefault(), tune(hz + step));
            else if (e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "-") (e.preventDefault(), tune(hz - step));
            else if (e.key === "PageUp") (e.preventDefault(), tune(hz + step * 10));
            else if (e.key === "PageDown") (e.preventDefault(), tune(hz - step * 10));
            else if (e.key === "Enter" && !disabled) {
              setText((hz / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, ""));
              setEditing(true);
            }
          }}
          onDoubleClick={() => {
            if (disabled) return;
            setText((hz / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, ""));
            setEditing(true);
          }}
        >
          {digits}
          <span className="freq-unit">MHz</span>
        </div>
      )}

      <BandPosition hz={hz} api={api} />

      <div className="freq-controls">
        <div className="stepper">
          <button type="button" className="btn round" aria-label={`Down ${step} Hz`} disabled={disabled} onClick={() => tune(hz - step)}>
            −
          </button>
          <Segmented value={step} options={STEPS} onChange={setStep} label="Tuning step" />
          <button type="button" className="btn round" aria-label={`Up ${step} Hz`} disabled={disabled} onClick={() => tune(hz + step)}>
            +
          </button>
        </div>
        <button
          type="button"
          className="btn ghost small"
          disabled={disabled}
          onClick={() => {
            setText("");
            setEditing(true);
          }}
        >
          Type frequency
        </button>
      </div>

      {split && (
        <div className="split-line">
          <span className="pill tx">SPLIT</span> TX on <b>{formatMHz(txHz)}</b>
          {!txAllowed && <span className="warn-text"> · outside your band plan</span>}
        </div>
      )}
      <p className="hint">Scroll over a digit to tune it · arrow keys step · double-click to type</p>
    </section>
  );
}

function BandPosition({ hz, api }: { hz: number; api: RadioApi }) {
  const band = findRange(hz, api.caps.tx_ranges_hz);
  if (!band) return <div className="band-pos empty" />;
  const pct = ((hz - band.min_hz) / (band.max_hz - band.min_hz)) * 100;
  return (
    <div className="band-pos" aria-hidden>
      <span>{formatMHz(band.min_hz).replace(" MHz", "")}</span>
      <div className="band-track">
        {MODEL.safety_limits.tx_allowed
          .filter((r) => r.max_hz >= band.min_hz && r.min_hz <= band.max_hz)
          .map((r) => (
            <div
              key={`${r.min_hz}`}
              className="band-allowed"
              style={{
                left: `${Math.max(0, ((r.min_hz - band.min_hz) / (band.max_hz - band.min_hz)) * 100)}%`,
                width: `${Math.max(0.8, ((Math.min(r.max_hz, band.max_hz) - Math.max(r.min_hz, band.min_hz)) / (band.max_hz - band.min_hz)) * 100)}%`,
              }}
            />
          ))}
        <div className="band-cursor" style={{ left: `${pct}%` }} />
      </div>
      <span>{formatMHz(band.max_hz).replace(" MHz", "")}</span>
    </div>
  );
}
