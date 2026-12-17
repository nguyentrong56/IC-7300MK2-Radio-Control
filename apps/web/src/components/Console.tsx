"use client";

import { useEffect, useState } from "react";
import type { Snapshot } from "@/server/control-api";
import { FrequencyDisplay } from "./FrequencyDisplay";
import { BandBar, MetersPanel, ModePanel, ReceivePanel, SystemPanel, TransmitPanel, VfoPanel, useBandMemory } from "./Panels";
import { ActivityPanel, ApprovalsPanel, CommandPalette, ConfirmDialog, PresetsPanel, Toasts } from "./Side";
import { RadioSwitcher, type RadioSummary } from "./RadioSwitcher";
import { UserMenu } from "./UserMenu";
import { useRadio, type RadioApi } from "./useRadio";

export function Console({ initial, radios = [] }: { initial: Snapshot; radios?: RadioSummary[] }) {
  const api = useRadio(initial);
  const memory = useBandMemory(api);
  const [palette, setPalette] = useState(false);
  const tx = api.values["status.transmitting"] === true;
  const powered = api.values["radio.powered"] !== false;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    document.title = tx ? "● ON AIR · Radio Control" : "Radio Control";
  }, [tx]);

  return (
    <div className={`app ${tx ? "transmitting" : ""}`}>
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ◉
          </span>
          <div>
            <b>{api.device.name}</b>
            <span className="muted small">
              {" "}
              {api.device.vendor} {api.device.model}
              {api.device.driver_id === "mock" && <span className="pill" title="Running against an in-memory mock of the device manager">mock</span>}
            </span>
          </div>
          <RadioSwitcher radios={radios} current={api.device.id} />
        </div>
        <div className="status">
          {tx && <span className="on-air" role="status">ON AIR</span>}
          <ConnectionBadge api={api} powered={powered} />
          <ControlBadge api={api} />
          <UserMenu user={api.user} />
          <button type="button" className="btn ghost small" onClick={() => setPalette(true)} title="Command palette (⌘K or /)">
            ⌘K
          </button>
        </div>
      </header>

      {api.alarms.length > 0 && (
        <div className="alarms" role="alert">
          {api.alarms.map((a) => (
            <div key={a.code} className={`alarm ${a.severity}`}>
              <b>{a.code.replace(/_/g, " ")}</b> {a.message}
            </div>
          ))}
        </div>
      )}
      {api.othersHaveControl && (
        <div className="banner">
          Another session has control of this radio, so this one is read-only.
          <button type="button" className="btn small" onClick={api.takeControl}>
            Take control
          </button>
        </div>
      )}

      <main className="grid">
        <div className="col">
          <FrequencyDisplay api={api} />
          <BandBar api={api} memory={memory} />
          <MetersPanel api={api} />
        </div>
        <div className="col">
          <ModePanel api={api} />
          <ReceivePanel api={api} />
        </div>
        <div className="col">
          <TransmitPanel api={api} />
          <VfoPanel api={api} />
        </div>
        <div className="col">
          <ApprovalsPanel api={api} />
          <PresetsPanel api={api} />
          <ActivityPanel api={api} />
          <SystemPanel api={api} />
        </div>
      </main>

      <CommandPalette api={api} open={palette} onClose={() => setPalette(false)} bandMemory={memory} />
      {api.confirmReq && (api.confirmReq.keys.length !== 1 || api.confirmReq.keys[0] === "*") && <ConfirmDialog req={api.confirmReq} />}
      <Toasts toasts={api.toasts} dismiss={api.dismissToast} />
    </div>
  );
}

function ControlBadge({ api }: { api: ReturnType<typeof useRadio> }) {
  if (api.hasControl)
    return (
      <span className="pill ok" title="Your changes go to the radio. Control is released after 5 minutes without changes.">
        You have control
        <button type="button" className="link" onClick={api.releaseControl}>
          release
        </button>
      </span>
    );
  if (api.othersHaveControl) return <span className="pill warn">Controlled elsewhere</span>;
  return (
    <span className="pill" title="Nobody has control. Your first change takes it.">
      Control free
    </span>
  );
}

function ConnectionBadge({ api, powered }: { api: RadioApi; powered: boolean }) {
  const { state, detail } = api.connection;
  let label = "Online";
  let title = "Connected to the radio";
  let ok = true;
  if (!api.live) [label, title, ok] = ["Reconnecting…", "Reconnecting to the Control API", false];
  else if (state === "offline" && detail && !detail.includes("switched off")) [label, title, ok] = ["Offline", detail, false];
  else if (state === "connecting") [label, title, ok] = ["Connecting…", "Reaching the radio", false];
  else if (state === "disabled") [label, title, ok] = ["Disabled", "This radio is disabled in the device manager", false];
  else if (!powered) [label, title, ok] = ["Radio off", "The radio is switched off", false];
  else if (state === "degraded") [label, title, ok] = ["Slow link", detail ?? "The radio is slow to answer", true];
  return (
    <span className={`conn ${ok ? "ok" : "bad"}`} title={title}>
      {label}
    </span>
  );
}
