"use client";

// What the radio did: meters over time (one small chart per meter, each
// with its own unit), alarms, every setting change and the audit log.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageShell } from "@/components/PageShell";
import { RadioSwitcher, type RadioSummary } from "@/components/RadioSwitcher";
import { MODEL, PARAMS } from "@/components/useRadio";
import { formatValue } from "@/lib/radio";
import type { AuditEntry, User } from "@/server/control-api";
import type { AlarmRecord, StateChangeRecord, TelemetrySample } from "@/server/db/store";

interface History {
  since: string;
  until: string;
  telemetry: TelemetrySample[];
  changes: StateChangeRecord[];
  alarms: AlarmRecord[];
}

const RANGES = [
  { label: "15 min", hours: 0.25 },
  { label: "1 h", hours: 1 },
  { label: "6 h", hours: 6 },
  { label: "24 h", hours: 24 },
  { label: "7 days", hours: 168 },
];

/** Meters shown, in reading order; each gets its own chart. */
const METERS: { key: string; digits: number; floor?: number }[] = [
  { key: "meter.signal_dbm", digits: 0 },
  { key: "meter.po_w", digits: 0, floor: 0 },
  { key: "meter.swr", digits: 2, floor: 1 },
  { key: "meter.alc_pct", digits: 0, floor: 0 },
  { key: "meter.vd_v", digits: 1 },
  { key: "meter.id_a", digits: 1, floor: 0 },
  { key: "meter.pa_temp_c", digits: 0 },
  { key: "meter.ref_w", digits: 1, floor: 0 },
];
const METER_INFO = new Map(MODEL.catalog.meters.map((m) => [m.key, m]));

const SOURCE: Record<string, string> = { user: "", ai_agent: "Assistant", radio_panel: "Front panel", poll: "Radio", safety: "Safety", rollback: "Rolled back", system: "System" };

export function HistoryView({ user, deviceId, radios = [] }: { user: User; deviceId: string; radios?: RadioSummary[] }) {
  const [hours, setHours] = useState(1);
  const [data, setData] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  const load = useCallback(async () => {
    const r = await fetch(`/api/radios/${encodeURIComponent(deviceId)}/history?hours=${hours}`).catch(() => null);
    if (r?.status === 401) return window.location.assign("/login");
    if (!r?.ok) return setError("Could not load the history.");
    setError(null);
    setData(await r.json());
  }, [deviceId, hours]);

  useEffect(() => {
    void load();
    const t = setInterval(load, hours <= 1 ? 10_000 : 60_000);
    return () => clearInterval(t);
  }, [load, hours]);

  const domain = data ? ([Date.parse(data.since), Date.parse(data.until)] as const) : null;

  return (
    <PageShell
      user={user}
      title="History"
      home={`/?radio=${encodeURIComponent(deviceId)}`}
      actions={
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <RadioSwitcher radios={radios} current={deviceId} path="/history" />
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.hours} type="button" aria-pressed={hours === r.hours} onClick={() => setHours(r.hours)}>
              {r.label}
            </button>
          ))}
        </div>
        </div>
      }
    >
      {error && <p className="error-text">{error}</p>}
      {data && domain && (
        <>
          <section className="card viz-root">
            <h2>
              Meters
              <span className="muted small" style={{ textTransform: "none", letterSpacing: 0 }}>
                {data.telemetry.length ? `${data.telemetry.length} samples, one every 5 s or less often` : "No samples in this range yet"}
              </span>
            </h2>
            <div className="multiples">
              {METERS.filter((m) => !data.telemetry.length || data.telemetry.some((t) => m.key in t.meters)).map((m) => (
                <MeterChart key={m.key} meter={m} samples={data.telemetry} alarms={data.alarms} domain={domain} hover={hover} setHover={setHover} />
              ))}
            </div>
            <details className="hint">
              <summary>Show the latest samples as a table</summary>
              <SampleTable samples={data.telemetry} />
            </details>
          </section>
          <section className="card">
            <h2>Alarms</h2>
            {data.alarms.length === 0 ? (
              <p className="hint">No alarms in this range.</p>
            ) : (
              <table className="data">
                <thead>
                  <tr>
                    <th>Alarm</th>
                    <th>Raised</th>
                    <th>Cleared</th>
                    <th>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {data.alarms.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <span className={`status-mark ${a.severity}`} aria-hidden>
                          ⚠
                        </span>{" "}
                        <b>{a.code.replace(/_/g, " ")}</b> <span className="muted small">{a.severity}</span>
                      </td>
                      <td>{fmtTime(a.raised_at)}</td>
                      <td>{a.cleared_at ? fmtTime(a.cleared_at) : <span className="pill warn">active</span>}</td>
                      <td>{a.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
          <section className="card">
            <h2>Setting changes</h2>
            {data.changes.length === 0 ? (
              <p className="hint">Nothing changed in this range.</p>
            ) : (
              <div className="table-scroll">
                <table className="data">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>By</th>
                      <th>Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.changes.slice(0, 300).map((c) => (
                      <tr key={c.id}>
                        <td>{fmtTime(c.time)}</td>
                        <td>{c.actor_name ?? (SOURCE[c.source] || c.actor?.id || c.source)}</td>
                        <td>
                          {Object.entries(c.changes)
                            .map(([k, v]) => `${PARAMS.get(k)?.label ?? k} → ${formatValue(PARAMS.get(k), v)}`)
                            .join(" · ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
      <AuditLog deviceId={deviceId} me={user} />
    </PageShell>
  );
}

// ------------------------------------------------------------- one meter

const H = 120;
const PAD = { top: 8, right: 10, bottom: 20, left: 44 };

function MeterChart({
  meter,
  samples,
  alarms,
  domain,
  hover,
  setHover,
}: {
  meter: (typeof METERS)[number];
  samples: TelemetrySample[];
  alarms: AlarmRecord[];
  domain: readonly [number, number];
  hover: number | null;
  setHover: (t: number | null) => void;
}) {
  const info = METER_INFO.get(meter.key);
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(200, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const points = useMemo(
    () => samples.flatMap((s) => (typeof s.meters[meter.key] === "number" ? [{ t: Date.parse(s.time), v: s.meters[meter.key] }] : [])),
    [samples, meter.key],
  );

  const [t0, t1] = domain;
  const innerW = width - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  let lo = Math.min(...points.map((p) => p.v));
  let hi = Math.max(...points.map((p) => p.v));
  if (!points.length) [lo, hi] = [0, 1];
  if (meter.floor !== undefined) lo = Math.min(lo, meter.floor);
  if (hi - lo < 1e-6) hi = lo + 1;
  const ticks = niceTicks(lo, hi, 3);
  [lo, hi] = [Math.min(lo, ticks[0]), Math.max(hi, ticks.at(-1)!)];
  const x = (t: number) => PAD.left + ((t - t0) / (t1 - t0)) * innerW;
  const y = (v: number) => PAD.top + (1 - (v - lo) / (hi - lo)) * innerH;

  // Break the line across gaps (the radio or the server was down).
  const gap = Math.max(20_000, medianStep(points) * 4);
  let d = "";
  points.forEach((p, i) => {
    d += `${i === 0 || p.t - points[i - 1].t > gap ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
  });

  const near = hover !== null && points.length ? points[nearest(points, hover)] : null;
  const shown = near && Math.abs(near.t - hover!) < gap ? near : null;
  const latest = points.at(-1);
  const unit = info?.unit && info.unit !== "ratio" ? ` ${info.unit}` : "";
  const fmt = (v: number) => `${v.toFixed(meter.digits)}${unit}`;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * width;
    if (px < PAD.left || px > width - PAD.right) return setHover(null);
    setHover(t0 + ((px - PAD.left) / innerW) * (t1 - t0));
  };

  const myAlarms = alarms.filter((a) => meterForAlarm(a.code) === meter.key);

  return (
    <figure className="multiple" ref={ref}>
      <figcaption>
        <span>{info?.label ?? meter.key}</span>
        <span className="readout">
          {shown ? (
            <>
              <b>{fmt(shown.v)}</b> <span className="muted">at {new Date(shown.t).toLocaleTimeString()}</span>
            </>
          ) : latest ? (
            <>
              <b>{fmt(latest.v)}</b> <span className="muted">latest</span>
            </>
          ) : (
            <span className="muted">no data</span>
          )}
        </span>
      </figcaption>
      <svg
        width={width}
        height={H}
        viewBox={`0 0 ${width} ${H}`}
        role="img"
        aria-label={`${info?.label ?? meter.key} over time${latest ? `, latest ${fmt(latest.v)}` : ""}`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {myAlarms.map((a) => {
          const a0 = Math.max(t0, Date.parse(a.raised_at));
          const a1 = Math.min(t1, a.cleared_at ? Date.parse(a.cleared_at) : t1);
          if (a1 <= a0) return null;
          return (
            <g key={a.id} className={`alarm-band ${a.severity}`}>
              <rect x={x(a0)} y={PAD.top} width={Math.max(2, x(a1) - x(a0))} height={innerH} />
              <text x={x(a0) + 3} y={PAD.top + 11}>
                ⚠ {a.code.replace(/_/g, " ").toLowerCase()}
              </text>
            </g>
          );
        })}
        {ticks.map((v) => (
          <g key={v}>
            <line className="grid" x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} />
            <text className="tick" x={PAD.left - 6} y={y(v) + 3} textAnchor="end">
              {v}
            </text>
          </g>
        ))}
        <line className="axis" x1={PAD.left} x2={width - PAD.right} y1={PAD.top + innerH} y2={PAD.top + innerH} />
        {timeTicks(t0, t1, Math.max(2, Math.floor(innerW / 90))).map((t) => (
          <text key={t} className="tick" x={x(t)} y={H - 5} textAnchor="middle">
            {fmtTick(t, t1 - t0)}
          </text>
        ))}
        <path className="series" d={d} />
        {points.length === 1 && <circle className="series-dot" cx={x(points[0].t)} cy={y(points[0].v)} r={4} />}
        {hover !== null && hover >= t0 && hover <= t1 && <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + innerH} />}
        {shown && <circle className="series-dot" cx={x(shown.t)} cy={y(shown.v)} r={4} />}
      </svg>
    </figure>
  );
}

/** Which meter an alarm is about, to shade it on that chart. */
function meterForAlarm(code: string) {
  return { HIGH_SWR: "meter.swr", PA_OVER_TEMP: "meter.pa_temp_c", LOW_SUPPLY_VOLTAGE: "meter.vd_v", HIGH_SUPPLY_VOLTAGE: "meter.vd_v", HIGH_ALC: "meter.alc_pct" }[code] ?? "meter.vd_v";
}

function SampleTable({ samples }: { samples: TelemetrySample[] }) {
  const rows = samples.slice(-120).reverse();
  return (
    <div className="table-scroll" style={{ maxHeight: 320, marginTop: 8 }}>
      <table className="data">
        <thead>
          <tr>
            <th>Time</th>
            {METERS.map((m) => (
              <th key={m.key}>
                {METER_INFO.get(m.key)?.label} {METER_INFO.get(m.key)?.unit && METER_INFO.get(m.key)?.unit !== "ratio" ? `(${METER_INFO.get(m.key)?.unit})` : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.time}>
              <td>{fmtTime(s.time)}</td>
              {METERS.map((m) => (
                <td key={m.key}>{typeof s.meters[m.key] === "number" ? s.meters[m.key].toFixed(m.digits) : "—"}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// -------------------------------------------------------------- audit log

function AuditLog({ deviceId, me }: { deviceId: string; me: User }) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [done, setDone] = useState(false);
  const more = useCallback(
    async (before?: string) => {
      const q = new URLSearchParams({ limit: "50", ...(before ? { before } : {}) });
      const r = await fetch(`/api/radios/${encodeURIComponent(deviceId)}/audit?${q}`);
      if (!r.ok) return;
      const page: AuditEntry[] = await r.json();
      setEntries((e) => (before ? [...e, ...page] : page));
      setDone(page.length < 50);
    },
    [deviceId],
  );
  useEffect(() => {
    void more();
  }, [more]);
  return (
    <section className="card">
      <h2>Audit log</h2>
      <p className="hint" style={{ marginTop: 0 }}>
        Every change, action and request made through the Control API, including the ones that were refused.
      </p>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Time</th>
              <th>Who</th>
              <th>What</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td>{fmtTime(e.time)}</td>
                <td>{e.actor.id === me.id ? "You" : (e.actor_name ?? e.actor.id)}</td>
                <td>
                  {e.summary}
                  {e.diff?.length ? (
                    <div className="muted small">{e.diff.map((d) => `${PARAMS.get(d.key)?.label ?? d.key} ${formatValue(PARAMS.get(d.key), d.before)} → ${formatValue(PARAMS.get(d.key), d.after)}`).join(" · ")}</div>
                  ) : null}
                  {e.approved_by && <div className="muted small">Approved by {e.approved_by === me.id ? "you" : (e.approved_by_name ?? e.approved_by)}</div>}
                  {e.violations.length > 0 && <div className="muted small">{e.violations.map((v) => v.message).join(" ")}</div>}
                </td>
                <td>{e.status.replace(/_/g, " ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!done && entries.length > 0 && (
        <button type="button" className="btn ghost small" style={{ marginTop: 10 }} onClick={() => more(entries.at(-1)!.time)}>
          Older entries
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- helpers

function fmtTime(iso: string) {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtTick(t: number, span: number) {
  const d = new Date(t);
  if (span > 36 * 3600_000) return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "2-digit" });
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function niceTicks(lo: number, hi: number, n: number): number[] {
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.999; v += step) out.push(Number(v.toFixed(6)));
  return out;
}

function timeTicks(t0: number, t1: number, n: number): number[] {
  const steps = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3600_000, 3 * 3600_000, 6 * 3600_000, 12 * 3600_000, 86400_000];
  const step = steps.find((s) => (t1 - t0) / s <= n) ?? 86400_000;
  const out: number[] = [];
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) out.push(t);
  return out;
}

function medianStep(points: { t: number }[]) {
  if (points.length < 3) return 5000;
  const d = points.slice(1).map((p, i) => p.t - points[i].t).sort((a, b) => a - b);
  return d[Math.floor(d.length / 2)];
}

function nearest(points: { t: number }[], t: number) {
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && Math.abs(points[lo - 1].t - t) < Math.abs(points[lo].t - t) ? lo - 1 : lo;
}
