"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { suggest, type Command } from "@/lib/commands";
import { formatMHz, formatValue } from "@/lib/radio";
import type { PresetGroup, Preset } from "@/server/control-api";
import { MODEL, PARAMS, type ConfirmRequest, type RadioApi, type Toast } from "./useRadio";

// ---------------------------------------------------------------- presets

const GROUPS: { id: PresetGroup; label: string }[] = [
  { id: "tuning", label: "Frequency" },
  { id: "mode", label: "Mode & filter" },
  { id: "receive", label: "Receive" },
  { id: "transmit", label: "Transmit" },
];

export function PresetsPanel({ api }: { api: RadioApi }) {
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [groups, setGroups] = useState<PresetGroup[]>(["tuning", "mode"]);
  const disabled = api.readOnly || !api.values["radio.powered"];
  return (
    <section className="card presets" aria-label="Presets">
      <h2>
        Presets
        {!saving && (
          <button type="button" className="btn ghost small" onClick={() => setSaving(true)} disabled={api.user.role === "viewer"}>
            Save current…
          </button>
        )}
      </h2>
      {saving && (
        <form
          className="save-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await api.savePreset(name, groups)) {
              setSaving(false);
              setName("");
            }
          }}
        >
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Sunday net" maxLength={60} aria-label="Preset name" />
          <fieldset>
            <legend>Include</legend>
            {GROUPS.map((g) => (
              <label key={g.id} className="check">
                <input
                  type="checkbox"
                  checked={groups.includes(g.id)}
                  onChange={(e) => setGroups((gs) => (e.target.checked ? [...gs, g.id] : gs.filter((x) => x !== g.id)))}
                />
                {g.label}
              </label>
            ))}
          </fieldset>
          <div className="row">
            <button type="submit" className="btn primary small" disabled={!name.trim() || !groups.length}>
              Save
            </button>
            <button type="button" className="btn ghost small" onClick={() => setSaving(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <ul className="preset-list">
        {api.presets.map((p) => (
          <li key={p.id}>
            <button type="button" className="preset" disabled={disabled} onClick={() => api.recall(p)} title={presetDetail(p)}>
              <span className="preset-name">{p.name}</span>
              <span className="preset-sum">{presetSummary(p)}</span>
            </button>
            {!p.builtin && (api.user.role === "admin" || p.created_by === api.user.id) && (
              <button type="button" className="icon-btn" aria-label={`Delete ${p.name}`} onClick={() => api.deletePreset(p)}>
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function presetSummary(p: Preset) {
  const v = p.values;
  const parts = [];
  if (typeof v["rx.freq_hz"] === "number") parts.push(formatMHz(v["rx.freq_hz"]));
  if (v.mode) parts.push(`${String(v.mode).replace("_R", "-R")}${v["mode.data"] ? "-D" : ""}`);
  if (typeof v["tx.power_w"] === "number") parts.push(`${v["tx.power_w"]} W`);
  return parts.join(" · ");
}

function presetDetail(p: Preset) {
  return Object.entries(p.values)
    .map(([k, v]) => `${PARAMS.get(k)?.label ?? k}: ${formatValue(PARAMS.get(k), v)}`)
    .join("\n");
}

// -------------------------------------------------------------- approvals

/** Requests waiting for a licensed operator. Hidden when there are none. */
export function ApprovalsPanel({ api }: { api: RadioApi }) {
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const now = useNow(15000);
  if (!api.approvals.length) return null;
  return (
    <section className="card approvals" aria-label="Approval requests">
      <h2>
        {api.canApprove ? "Waiting for your approval" : "Your requests"}
        <span className="pill warn">{api.approvals.length}</span>
      </h2>
      <ul className="approval-list">
        {api.approvals.map((a) => {
          const mine = a.requested_by === api.user.id;
          const minutes = Math.max(0, Math.round((Date.parse(a.expires_at) - now) / 60000));
          return (
            <li key={a.id} className="approval">
              <div>
                <b>{mine ? "You" : a.requested_by_name}</b> <span className="muted small">{mine ? "asked" : "asks"} to change</span>
              </div>
              <table className="diff compact">
                <tbody>
                  {a.diff.map((d) => (
                    <tr key={d.key}>
                      <td>{PARAMS.get(d.key)?.label ?? d.key}</td>
                      <td className="muted">{formatValue(PARAMS.get(d.key), d.before)}</td>
                      <td>→</td>
                      <td>
                        <b>{formatValue(PARAMS.get(d.key), d.after)}</b>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {a.reason && <div className="muted small">“{a.reason}”</div>}
              <div className="muted small">Expires in {minutes} min</div>
              {rejecting === a.id ? (
                <form
                  className="row"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    await api.decide(a, "reject", note.trim() || undefined);
                    setRejecting(null);
                    setNote("");
                  }}
                >
                  <input autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why? (optional)" maxLength={300} aria-label="Reason for rejecting" />
                  <button type="submit" className="btn small">
                    Reject
                  </button>
                  <button type="button" className="btn ghost small" onClick={() => setRejecting(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="row">
                  {api.canApprove && !mine && (
                    <>
                      <button type="button" className="btn primary small" onClick={() => api.decide(a, "approve")} disabled={!api.values["radio.powered"]}>
                        Approve…
                      </button>
                      <button type="button" className="btn ghost small" onClick={() => setRejecting(a.id)}>
                        Reject
                      </button>
                    </>
                  )}
                  {mine && (
                    <button type="button" className="btn ghost small" onClick={() => api.withdraw(a)}>
                      Withdraw
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function useNow(everyMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

// --------------------------------------------------------------- activity

export function ActivityPanel({ api }: { api: RadioApi }) {
  return (
    <section className="card activity" aria-label="Activity">
      <h2>
        Activity
        <a className="btn ghost small" href="/history">
          History
        </a>
      </h2>
      {api.feed.length === 0 && <p className="hint">Changes you and others make show up here.</p>}
      <ol className="feed">
        {api.feed.slice(0, 40).map((f) => (
          <li key={f.id} className={`feed-${f.status}`}>
            <time dateTime={f.time}>{new Date(f.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
            <span className="feed-icon" aria-label={f.status}>
              {ICON[f.status] ?? "•"}
            </span>
            <div>
              <div>
                <b>{f.who}</b> {f.summary}
              </div>
              {f.detail && <div className="muted small">{f.detail}</div>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ICON: Record<string, string> = { requested: "?", cancelled: "–", applied: "✓", done: "✓", rejected: "✕", rolled_back: "↺", failed: "!", safety: "⚠", radio: "◎", granted: "⚑", released: "⚐" };

// ----------------------------------------------------------- confirmation

export function ConfirmDialog({ req }: { req: ConfirmRequest }) {
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ok.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && req.resolve(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [req]);
  const tx = req.diff.some((d) => d.risk === "tx" || d.risk === "system") || req.keys.some((k) => MODEL.catalog.actions.find((a) => a.name === k)?.risk !== "rx");
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && req.resolve(false)}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <h3 id="confirm-title">{req.title}</h3>
        {req.detail && <p className="muted">{req.detail}</p>}
        {req.diff.length > 0 && (
          <table className="diff">
            <tbody>
              {req.diff.map((d) => {
                const p = PARAMS.get(d.key);
                return (
                  <tr key={d.key} className={`risk-${d.risk}`}>
                    <td>
                      {p?.label ?? d.key}
                      {d.risk === "tx" && <span className="tx-dot" />}
                    </td>
                    <td className="muted">{formatValue(p, d.before)}</td>
                    <td>→</td>
                    <td>
                      <b>{formatValue(p, d.after)}</b>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <div className="row end">
          <button type="button" className="btn ghost" onClick={() => req.resolve(false)}>
            Cancel
          </button>
          <button ref={ok} type="button" className={`btn ${tx ? "tx" : "primary"}`} onClick={() => req.resolve(true)}>
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// -------------------------------------------------------------- toasts

export function Toasts({ toasts, dismiss }: { toasts: Toast[]; dismiss: (id: number) => void }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.text}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------- command palette

export function CommandPalette({ api, open, onClose, bandMemory }: { api: RadioApi; open: boolean; onClose: () => void; bandMemory: Record<string, number> }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const items = useMemo(
    () =>
      suggest(q, {
        catalog: MODEL.catalog,
        caps: api.caps,
        values: api.values,
        presets: api.presets,
        bands: api.caps.tx_ranges_hz,
        bandMemory,
      }),
    [q, api.caps, api.values, api.presets, bandMemory],
  );
  useEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
    }
  }, [open]);
  useEffect(() => setSel(0), [q]);
  if (!open) return null;

  const run = (c: Command | undefined) => {
    if (!c) return;
    if (c.run.kind === "set") {
      if (!Object.keys(c.run.changes).length) return;
      void api.set(c.run.changes);
    } else if (c.run.kind === "action") void api.action(c.run.name);
    else {
      const id = c.run.id;
      const p = api.presets.find((x) => x.id === id);
      if (p) void api.recall(p);
    }
    onClose();
  };

  return (
    <div className="modal-backdrop top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="14.074 usb · 40m · power 30 · nb · preset name"
          aria-label="Command"
          aria-controls="palette-list"
          aria-activedescendant={items[sel] ? `cmd-${sel}` : undefined}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(items.length - 1, s + 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(0, s - 1)));
            else if (e.key === "Enter") (e.preventDefault(), run(items[sel]));
          }}
        />
        <ul id="palette-list" role="listbox">
          {items.map((c, i) => (
            <li
              key={c.id}
              id={`cmd-${i}`}
              role="option"
              aria-selected={i === sel}
              className={i === sel ? "sel" : ""}
              onMouseEnter={() => setSel(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                run(c);
              }}
            >
              <span>{c.title}</span>
              {c.hint && <span className={`muted small ${c.hint.includes("transmit") ? "tx-text" : ""}`}>{c.hint}</span>}
            </li>
          ))}
          {q && items.length === 0 && <li className="muted">No match. Try a frequency like 7.074, a band like 20m, or a setting like nb.</li>}
        </ul>
        <div className="palette-foot muted small">
          <kbd>↑</kbd> <kbd>↓</kbd> choose · <kbd>Enter</kbd> run · <kbd>Esc</kbd> close
        </div>
      </div>
    </div>
  );
}
