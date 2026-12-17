// The recorder: keeps the radio's history in Postgres. It listens to the
// device manager like any client and writes every state change (with who
// or what made it), alarms going on and off, and a telemetry sample every
// SAMPLE_MS. Old history is pruned after HISTORY_DAYS.
//
// It runs inside the web server process for now; it only needs the
// DeviceManager interface and the store, so it can move to its own worker.

import type { Alarm, RadioEvent } from "@/lib/types";
import type { DeviceManager } from "./device-manager";
import type { Store } from "./db/store";

export const SAMPLE_MS = 5000;

export interface RecorderOptions {
  sampleMs?: number;
  historyDays?: number;
  log?: (msg: string) => void;
}

export class Recorder {
  private stops: (() => void)[] = [];
  private timers: ReturnType<typeof setInterval>[] = [];
  private latest = new Map<string, Record<string, number>>();
  private dirty = new Set<string>();
  // Writes for one device happen in order (an alarm's raise before its clear).
  private chains = new Map<string, Promise<void>>();
  private stopped = false;
  private readonly sampleMs: number;
  private readonly historyDays: number;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly dm: DeviceManager,
    private readonly store: Store,
    opts: RecorderOptions = {},
  ) {
    this.sampleMs = opts.sampleMs ?? SAMPLE_MS;
    this.historyDays = opts.historyDays ?? 30;
    this.log = opts.log ?? ((m) => console.error(`recorder: ${m}`));
  }

  /** Starts recording every device; keeps retrying while the device manager is unreachable. */
  start() {
    const attempt = async () => {
      if (this.stopped) return;
      try {
        const devices = await this.dm.listDevices();
        this.watch(devices.map((d) => d.id));
      } catch {
        setTimeout(attempt, 5000).unref?.();
      }
    };
    void attempt();
    this.timers.push(setInterval(() => void this.flush(), this.sampleMs));
    const prune = () => this.store.prune(new Date(Date.now() - this.historyDays * 86400_000)).catch((e) => this.log(`prune: ${e.message}`));
    this.timers.push(setInterval(prune, 3600_000));
    void prune();
    for (const t of this.timers) t.unref?.();
  }

  watch(deviceIds: string[]) {
    if (!deviceIds.length || this.stopped) return;
    this.stops.push(this.dm.subscribe(deviceIds, true, (e) => this.onEvent(e)));
    // After the stream's first events, close alarms left open from before a restart.
    const t = setTimeout(() => {
      if (!("getAlarms" in this.dm)) return;
      const getAlarms = (this.dm as unknown as { getAlarms(id?: string): Alarm[] }).getAlarms.bind(this.dm);
      for (const id of deviceIds) this.queue(id, () => this.store.clearAlarmsExcept(id, getAlarms(id).map((a) => a.code)));
    }, 3000);
    t.unref?.();
  }

  stop() {
    this.stopped = true;
    for (const s of this.stops) s();
    for (const t of this.timers) clearInterval(t);
  }

  /** Writes pending samples now (tests, shutdown). */
  async flush() {
    const now = new Date();
    for (const id of [...this.dirty]) {
      this.dirty.delete(id);
      const meters = { ...this.latest.get(id) };
      this.queue(id, () => this.store.addTelemetry(id, now, meters));
    }
    await Promise.all(this.chains.values());
  }

  private onEvent(e: RadioEvent) {
    const id = e.device_id;
    switch (e.type) {
      case "telemetry":
        this.latest.set(id, { ...this.latest.get(id), ...e.meters });
        this.dirty.add(id);
        break;
      case "state_changed":
        this.queue(id, () =>
          this.store.addStateChange(id, {
            time: e.time,
            version: e.version,
            source: e.source,
            ...(e.actor ? { actor: e.actor } : {}),
            ...(e.changeset_id ? { changeset_id: e.changeset_id } : {}),
            changes: e.changes,
          }),
        );
        break;
      case "alarm":
        this.queue(id, () => (e.active ? this.store.raiseAlarm(id, e, new Date(e.time)) : this.store.clearAlarm(id, e.code, new Date(e.time))));
        break;
    }
  }

  private queue(id: string, write: () => Promise<unknown>) {
    const next = (this.chains.get(id) ?? Promise.resolve())
      .then(write)
      .then(
        () => {},
        (err: Error) => this.log(`${id}: ${err.message}`),
      );
    this.chains.set(id, next);
  }
}
