"use client";

// Client side of the Control API: live state over SSE, a write queue that
// merges rapid tuning into single changesets, optimistic display while a
// change is in flight, and the confirm step for transmitting changes.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import model from "@/generated/model.json";
import { formatValue } from "@/lib/radio";
import type { ActionResult, Alarm, ChangesetResult, ConnectionState, ControlLease, DiffEntry, Model, Values, Violation } from "@/lib/types";
import type { Approval, AuditEntry, ControlEvent, Preset, PresetGroup, Snapshot, User } from "@/server/control-api";

export const MODEL = model as unknown as Model;
export const PARAMS = new Map(MODEL.catalog.params.map((p) => [p.key, p]));

export interface Toast {
  id: number;
  kind: "info" | "ok" | "warn" | "error";
  text: string;
}

export interface ConfirmRequest {
  title: string;
  detail?: string;
  diff: DiffEntry[];
  /** Keys being confirmed; a single key gets an inline confirm next to its control. */
  keys: string[];
  confirmLabel: string;
  resolve: (ok: boolean) => void;
}

export interface FeedEntry {
  id: string;
  time: string;
  who: string;
  summary: string;
  status: string;
  detail?: string;
}

type Item = {
  changes: Values;
  mergeable: boolean;
  confirm: boolean;
  /** Confirm next to the control that made the change, not in a dialog. */
  inline?: boolean;
  path: string;
  body?: Record<string, unknown>;
  waiters: ((r: ChangesetResult | null) => void)[];
};

const RISK_ORDER = { read: 0, rx: 1, tx: 2, system: 3 } as const;

/** Signed out (expired session, disabled account, signed out in another tab): back to the sign-in page. */
export function toSignIn() {
  window.location.assign("/login");
}

// Who am I, once per page load (React runs effects twice in development).
let mePromise: Promise<{ holder_id: string; user: User }> | null = null;
function whoAmI() {
  mePromise ??= fetch("/api/auth/me").then((r) => {
    if (r.status === 401) toSignIn();
    if (!r.ok) throw new Error("session");
    return r.json();
  });
  mePromise.catch(() => (mePromise = null));
  return mePromise;
}

export function useRadio(initial: Snapshot) {
  const deviceId = initial.device.id;
  const [snap, setSnap] = useState(initial);
  const [values, setValues] = useState<Values>(initial.state.values);
  const [overlay, setOverlay] = useState<Values>({});
  const [meters, setMeters] = useState(initial.state.meters);
  const [lease, setLease] = useState<ControlLease | null>(initial.lease);
  const [alarms, setAlarms] = useState<Alarm[]>(initial.alarms);
  const [presets, setPresets] = useState<Preset[]>(initial.presets);
  const [feed, setFeed] = useState<FeedEntry[]>(() => initial.audit.map((a) => auditToFeed(a, initial.user)));
  const [approvals, setApprovals] = useState<Approval[]>(initial.approvals);
  const [holderId, setHolderId] = useState<string | null>(null);
  const [user, setUser] = useState<User>(initial.user);
  const [live, setLive] = useState(false);
  // How the device manager reaches the radio (or "offline" when the Control
  // API cannot reach the device manager).
  const [connection, setConnection] = useState<{ state: ConnectionState; detail?: string }>({ state: initial.device.connection_state });
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);

  const version = useRef(initial.state.version);
  const queue = useRef<Item[]>([]);
  const busy = useRef(false);
  const toastId = useRef(0);

  const toast = useCallback((kind: Toast["kind"], text: string) => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 8000 : 4500);
  }, []);

  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  // ------------------------------------------------------ session + events

  useEffect(() => {
    let es: EventSource | null = null;
    let cancelled = false;
    (async () => {
      try {
        const s = await whoAmI();
        if (cancelled) return;
        setHolderId(s.holder_id);
        setUser(s.user);
      } catch {
        toast("error", "Cannot reach the Control API.");
      }
      if (cancelled) return;
      es = new EventSource(`/api/radios/${encodeURIComponent(deviceId)}/events`);
      const on = <T,>(type: string, fn: (data: T) => void) => es!.addEventListener(type, (ev) => fn(JSON.parse((ev as MessageEvent).data) as T));
      let connected = initial.device.connection_state === "online" || initial.device.connection_state === "degraded";
      const applySnapshot = (s: Snapshot) => {
        setSnap(s);
        setConnection({ state: s.device.connection_state });
        connected = s.device.connection_state === "online" || s.device.connection_state === "degraded";
        setValues(s.state.values);
        setMeters(s.state.meters);
        setLease(s.lease);
        setAlarms(s.alarms);
        setPresets(s.presets);
        setApprovals(s.approvals);
        setFeed((f) => mergeFeed(s.audit.map((a) => auditToFeed(a, s.user)), f));
        version.current = s.state.version;
        setLive(true);
      };
      on("snapshot", applySnapshot);
      on("connection_changed", (e: Extract<ControlEvent, { type: "connection_changed" }>) => {
        setConnection({ state: e.state, detail: e.detail });
        const up = e.state === "online" || e.state === "degraded";
        if (up && !connected) {
          // Back after an outage: reload everything (a restarted device
          // manager starts its state version over).
          fetch(`/api/radios/${encodeURIComponent(deviceId)}`)
            .then((r) => (r.ok ? (r.json() as Promise<Snapshot>) : null))
            .then((s) => s && !cancelled && applySnapshot(s))
            .catch(() => {});
        }
        connected = up;
      });
      on("state_changed", (e: Extract<ControlEvent, { type: "state_changed" }>) => {
        version.current = Math.max(version.current, e.version);
        setValues((v) => ({ ...v, ...e.changes }));
        const note = describeExternal(e);
        if (note) {
          setFeed((f) => [{ id: `${e.time}-${e.source}`, time: e.time, ...note }, ...f].slice(0, 100));
          if (e.source === "safety" || e.source === "rollback") toast("warn", note.summary);
        }
      });
      on("telemetry", (e: Extract<ControlEvent, { type: "telemetry" }>) => setMeters(e.meters));
      on("alarm", (e: Extract<ControlEvent, { type: "alarm" }>) => {
        setAlarms((a) => (e.active ? [...a.filter((x) => x.code !== e.code), { code: e.code, severity: e.severity, message: e.message }] : a.filter((x) => x.code !== e.code)));
        if (e.active) toast("error", e.message);
      });
      on("control_changed", (e: Extract<ControlEvent, { type: "control_changed" }>) => setLease(e.lease));
      on("audit", (e: Extract<ControlEvent, { type: "audit" }>) => setFeed((f) => mergeFeed([auditToFeed(e.entry, initial.user)], f)));
      on("presets", (e: Extract<ControlEvent, { type: "presets" }>) => setPresets(e.presets));
      on("approval", (e: Extract<ControlEvent, { type: "approval" }>) => {
        const a = e.approval;
        setApprovals((list) => (a.status === "pending" ? [a, ...list.filter((x) => x.id !== a.id)] : list.filter((x) => x.id !== a.id)));
        const mine = a.requested_by === initial.user.id;
        if (a.status === "pending" && !mine) toast("info", `${a.requested_by_name} asks to change ${changeLabels(a.changes)}.`);
        if (mine && a.status === "applied") toast("ok", `${a.decided_by_name ?? "A licensed operator"} approved your change.`);
        if (mine && a.status === "rejected") toast("warn", `${a.decided_by_name ?? "A licensed operator"} rejected your request${a.note ? `: ${a.note}` : "."}`);
        if (mine && a.status === "failed") toast("error", "Your approved change could not be applied.");
        if (mine && a.status === "expired") toast("warn", "Your request expired before anyone decided it.");
      });
      es.onerror = () => {
        setLive(false);
        // A dropped stream retries by itself; a lost session does not.
        fetch("/api/auth/me").then((r) => r.status === 401 && toSignIn(), () => {});
      };
    })();
    return () => {
      cancelled = true;
      es?.close();
    };
  }, [deviceId, toast, initial.user]);

  // ------------------------------------------------------------ write path

  const ask = useCallback(
    (req: Omit<ConfirmRequest, "resolve">) =>
      new Promise<boolean>((resolve) => {
        setConfirmReq({
          ...req,
          resolve: (ok) => {
            setConfirmReq(null);
            resolve(ok);
          },
        });
      }),
    [],
  );

  const clearOverlay = useCallback((changes: Values) => {
    setOverlay((o) => {
      const next = { ...o };
      for (const [k, v] of Object.entries(changes)) if (next[k] === v) delete next[k];
      return next;
    });
  }, []);

  const post = useCallback(async (path: string, body: Record<string, unknown>) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 401) toSignIn();
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error ?? `Request failed (${r.status})`);
    return data;
  }, []);

  const send = useCallback(
    async (item: Item): Promise<ChangesetResult | null> => {
      const base = `/api/radios/${encodeURIComponent(deviceId)}`;
      const path = item.path === "changesets" ? `${base}/changesets` : `${base}/${item.path}`;
      let confirm = item.confirm;
      // Take in later queued values for the same settings, so one dialog covers them.
      const absorb = () => {
        let took = false;
        while (item.path === "changesets" && queue.current[0]?.path === "changesets" && !("ptt" in item.changes)) {
          const next = queue.current[0];
          if (!Object.keys(next.changes).every((k) => k in item.changes) || next.confirm !== item.confirm) break;
          queue.current.shift();
          Object.assign(item.changes, next.changes);
          item.waiters.push(...next.waiters);
          took = true;
        }
        return took;
      };
      absorb();
      for (let attempt = 0; attempt < 3; attempt++) {
        const res: { result: ChangesetResult; confirmation_required?: boolean; approval_required?: boolean } = await post(path, {
          ...(item.body ?? {}),
          ...(item.path === "changesets" ? { changes: item.changes } : {}),
          expected_version: version.current,
          confirm,
        });
        const r = res.result;
        if (r.new_version) version.current = Math.max(version.current, r.new_version);
        if (res.confirmation_required) {
          const txKeys = r.diff.filter((d) => d.risk === "tx" || d.risk === "system").map((d) => d.key);
          if (absorb()) {
            attempt--; // the value moved on while we waited: show the newest
            continue;
          }
          if (res.approval_required) {
            const ok = await ask({
              title: "Ask a licensed operator?",
              detail: "Transmit settings need a licensed operator. This sends the change to them; it is applied when one approves it.",
              diff: [...r.diff].sort((a, b) => RISK_ORDER[b.risk] - RISK_ORDER[a.risk]),
              keys: [...txKeys, "*"],
              confirmLabel: "Send for approval",
            });
            if (!ok) return null;
            confirm = true;
            continue;
          }
          const ok = await ask({
            title: item.body?.preset_name ? `Recall “${item.body.preset_name}”?` : "Change transmit settings?",
            detail: "These settings change how or where the radio transmits.",
            diff: [...r.diff].sort((a, b) => RISK_ORDER[b.risk] - RISK_ORDER[a.risk]),
            keys: item.inline && txKeys.length === 1 && Object.keys(item.changes).length === 1 ? txKeys : [...txKeys, "*"],
            confirmLabel: "Apply",
          });
          if (!ok) return null;
          confirm = true;
          continue;
        }
        if (r.status === "applied") setValues((v) => ({ ...v, ...Object.fromEntries(r.diff.map((d) => [d.key, d.after])) }));
        const onlyConflict = r.status === "rejected" && r.violations.length > 0 && r.violations.every((v) => v.code === "VERSION_CONFLICT");
        if (onlyConflict && item.mergeable && attempt === 0) {
          // Someone else changed the radio; our change is absolute (set X to Y), so try once more on the new version.
          const s = await fetch(base).then((x) => x.json());
          version.current = s.state.version;
          setValues(s.state.values);
          continue;
        }
        if (r.status === "pending_approval") toast("info", "Sent for approval. You will see here when a licensed operator decides.");
        if (r.status === "rejected") toast("error", violationText(r.violations));
        if (r.status === "rolled_back") toast("warn", "The radio did not accept the change, so it was undone.");
        return r;
      }
      return null;
    },
    [ask, deviceId, post, toast],
  );

  const pump = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      while (queue.current.length) {
        const item = queue.current.shift()!;
        let result: ChangesetResult | null = null;
        try {
          result = await send(item);
        } catch (e) {
          toast("error", (e as Error).message);
        }
        clearOverlay(item.changes);
        item.waiters.forEach((w) => w(result));
      }
    } finally {
      busy.current = false;
    }
  }, [clearOverlay, send, toast]);

  /**
   * Change settings. Receive-side changes made in quick succession (tuning,
   * sliders) are merged into one changeset.
   */
  const set = useCallback(
    (changes: Values, opts: { confirm?: boolean; inline?: boolean } = {}) =>
      new Promise<ChangesetResult | null>((resolve) => {
        const mergeable = !opts.confirm && Object.keys(changes).every((k) => PARAMS.get(k)?.risk === "rx");
        setOverlay((o) => ({ ...o, ...changes }));
        const last = queue.current.at(-1);
        const sameKeys = (a: Values, b: Values) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => k in b);
        // A later value for the same setting (a slider moved again) replaces one still waiting to be sent.
        const supersedes = !!last && last.path === "changesets" && !("ptt" in changes) && last.confirm === !!opts.confirm && sameKeys(last.changes, changes);
        if ((mergeable && last?.mergeable && last.path === "changesets") || supersedes) {
          Object.assign(last.changes, changes);
          last.waiters.push(resolve);
        } else {
          queue.current.push({ changes: { ...changes }, mergeable, confirm: !!opts.confirm, inline: opts.inline, path: "changesets", waiters: [resolve] });
        }
        void pump();
      }),
    [pump],
  );

  const recall = useCallback(
    (preset: Preset) =>
      new Promise<ChangesetResult | null>((resolve) => {
        queue.current.push({
          changes: {},
          mergeable: false,
          confirm: false,
          path: `presets/${encodeURIComponent(preset.id)}/recall`,
          body: { preset_name: preset.name },
          waiters: [
            (r) => {
              if (r?.status === "applied") toast("ok", `Recalled ${preset.name}`);
              resolve(r);
            },
          ],
        });
        void pump();
      }),
    [pump, toast],
  );

  const action = useCallback(
    async (name: string, opts: { confirm?: boolean; args?: Record<string, unknown> } = {}): Promise<ActionResult | null> => {
      const a = MODEL.catalog.actions.find((x) => x.name === name);
      const path = `/api/radios/${encodeURIComponent(deviceId)}/actions`;
      try {
        let res = await post(path, { action: name, args: opts.args, confirm: opts.confirm });
        if (res.confirmation_required) {
          const ok = await ask({
            title: `${a?.label ?? name}?`,
            detail: a?.description,
            diff: [],
            keys: [name, "*"],
            confirmLabel: a?.label ?? "Confirm",
          });
          if (!ok) return null;
          res = await post(path, { action: name, args: opts.args, confirm: true });
        }
        if (!res.result.ok) toast("error", violationText(res.result.violations));
        return res.result;
      } catch (e) {
        toast("error", (e as Error).message);
        return null;
      }
    },
    [ask, deviceId, post, toast],
  );

  const takeControl = useCallback(async () => {
    try {
      const r = await post(`/api/radios/${encodeURIComponent(deviceId)}/control`, { force: true });
      if (!r.granted) toast("error", "Could not take control.");
      else setLease(r.lease);
    } catch (e) {
      toast("error", (e as Error).message);
    }
  }, [deviceId, post, toast]);

  const releaseControl = useCallback(async () => {
    await fetch(`/api/radios/${encodeURIComponent(deviceId)}/control`, { method: "DELETE" });
  }, [deviceId]);

  const savePreset = useCallback(
    async (name: string, groups: PresetGroup[]) => {
      try {
        const p = await post(`/api/radios/${encodeURIComponent(deviceId)}/presets`, { name, groups });
        toast("ok", `Saved preset ${p.name}`);
        return true;
      } catch (e) {
        toast("error", (e as Error).message);
        return false;
      }
    },
    [deviceId, post, toast],
  );

  const decide = useCallback(
    async (a: Approval, decision: "approve" | "reject", note?: string) => {
      if (decision === "approve") {
        const ok = await ask({
          title: `Approve ${a.requested_by_name}'s change?`,
          detail: "You take control of the radio and the change is applied now, in your name as approver.",
          diff: a.diff,
          keys: ["*"],
          confirmLabel: "Approve and apply",
        });
        if (!ok) return;
      }
      try {
        const done: Approval = await post(`/api/radios/${encodeURIComponent(deviceId)}/approvals/${encodeURIComponent(a.id)}`, { decision, note });
        if (done.status === "applied") toast("ok", "Approved and applied.");
        else if (done.status === "failed") toast("error", done.result ? violationText(done.result.violations) : "The change could not be applied.");
        else toast("info", "Request rejected.");
      } catch (e) {
        toast("error", (e as Error).message);
      }
    },
    [ask, deviceId, post, toast],
  );

  const withdraw = useCallback(
    async (a: Approval) => {
      const r = await fetch(`/api/radios/${encodeURIComponent(deviceId)}/approvals/${encodeURIComponent(a.id)}`, { method: "DELETE" });
      if (!r.ok) toast("error", (await r.json().catch(() => ({}))).error ?? "Could not withdraw the request.");
    },
    [deviceId, toast],
  );

  const deletePreset = useCallback(
    async (p: Preset) => {
      const ok = await ask({ title: `Delete “${p.name}”?`, diff: [], keys: ["*"], confirmLabel: "Delete" });
      if (!ok) return;
      const r = await fetch(`/api/radios/${encodeURIComponent(deviceId)}/presets/${encodeURIComponent(p.id)}`, { method: "DELETE" });
      if (!r.ok) toast("error", (await r.json().catch(() => ({}))).error ?? "Could not delete the preset.");
    },
    [ask, deviceId, toast],
  );

  // Nothing can be changed while the radio cannot be reached.
  const reachable = connection.state === "online" || connection.state === "degraded";
  const shown = useMemo<Values>(() => ({ ...values, ...overlay, ...(reachable ? {} : { "radio.powered": false }) }), [values, overlay, reachable]);
  const othersHaveControl = !!lease && !!holderId && lease.holder_id !== holderId;
  const readOnly = user.role === "viewer" || othersHaveControl;

  return {
    device: snap.device,
    caps: snap.capabilities,
    values: shown,
    meters,
    lease,
    alarms,
    presets,
    approvals,
    canApprove: snap.can_approve,
    feed,
    user,
    live,
    connection,
    holderId,
    hasControl: !!lease && lease.holder_id === holderId,
    othersHaveControl,
    readOnly,
    toasts,
    dismissToast,
    confirmReq,
    set,
    recall,
    action,
    takeControl,
    releaseControl,
    savePreset,
    deletePreset,
    decide,
    withdraw,
    toast,
  };
}

export type RadioApi = ReturnType<typeof useRadio>;

export function violationText(v: Violation[]): string {
  if (!v.length) return "The change was refused.";
  return v.map((x) => x.message).join(" ");
}

function auditToFeed(a: AuditEntry, me: User): FeedEntry {
  const who = a.actor.type === "user" ? (a.actor.id === me.id ? "You" : (a.actor_name ?? a.actor.id)) : a.actor.type === "ai_agent" ? "Assistant" : a.actor.id;
  const parts = a.violations.length
    ? [violationText(a.violations)]
    : a.diff?.length
      ? [a.diff.map((d) => `${PARAMS.get(d.key)?.label ?? d.key} ${fmt(d.key, d.before)} → ${fmt(d.key, d.after)}`).join(" · ")]
      : [];
  if (a.approved_by) parts.push(`Approved by ${a.approved_by === me.id ? "you" : (a.approved_by_name ?? a.approved_by)}`);
  if (a.kind === "approval" && a.reason) parts.push(a.reason);
  return { id: a.id, time: a.time, who, summary: a.summary, status: a.status, detail: parts.join(" · ") || undefined };
}

/** "TX power and Frequency" */
export function changeLabels(changes: Values): string {
  const labels = Object.keys(changes).map((k) => PARAMS.get(k)?.label ?? k);
  return labels.length <= 1 ? (labels[0] ?? "settings") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

function mergeFeed(incoming: FeedEntry[], existing: FeedEntry[]): FeedEntry[] {
  const ids = new Set(existing.map((e) => e.id));
  return [...incoming.filter((e) => !ids.has(e.id)), ...existing].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 100);
}

function describeExternal(e: Extract<ControlEvent, { type: "state_changed" }>): Omit<FeedEntry, "id" | "time"> | null {
  const keys = Object.keys(e.changes).filter((k) => !k.startsWith("status."));
  if (!keys.length) return null;
  const text = keys.map((k) => `${PARAMS.get(k)?.label ?? k} → ${fmt(k, e.changes[k])}`).join(" · ");
  switch (e.source) {
    case "radio_panel":
      return { who: "Front panel", summary: text, status: "radio" };
    case "safety":
      return {
        who: "Safety",
        summary: e.actor?.id === "tx-timeout" ? "Transmit timeout: PTT released" : e.actor?.id === "lease-expired" ? "Control expired: PTT released" : `Safety: ${text}`,
        status: "safety",
      };
    case "rollback":
      return { who: "Device manager", summary: `Rolled back: ${text}`, status: "rolled_back" };
    case "poll":
      return { who: "Radio", summary: text, status: "radio" };
    default:
      return null;
  }
}

function fmt(key: string, v: unknown) {
  return formatValue(PARAMS.get(key), v as never);
}
