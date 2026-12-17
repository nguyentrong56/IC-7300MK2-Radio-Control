// One Control API, device manager, database and recorder per server
// process. Kept on globalThis so Next.js hot reloads in development do not
// start a second radio or open the database twice.

import { join } from "node:path";
import model from "@/generated/model.json";
import type { Model } from "@/lib/types";
import { Accounts } from "./accounts";
import { Auth } from "./auth";
import { ControlApi } from "./control-api";
import { openDb, type Db } from "./db/db";
import { Store } from "./db/store";
import type { DeviceManager } from "./device-manager";
import { MockDeviceManager } from "./mock/mock-device-manager";
import { Recorder } from "./recorder";
import { RemoteDeviceManager } from "./remote-device-manager";
import { SEED_PRESETS } from "./seed-presets";

export const DEFAULT_DEVICE_ID = "hf-1";

export interface Runtime {
  db: Db;
  store: Store;
  dm: DeviceManager;
  mock: MockDeviceManager | null;
  api: ControlApi;
  auth: Auth;
  accounts: Accounts;
  recorder: Recorder;
}

const g = globalThis as unknown as { __radioRuntime?: Promise<Runtime> };

/**
 * DEVICE_MANAGER_URL (for example http://127.0.0.1:50051) connects to the
 * Go device manager and through it to a radio or the emulator. Without it
 * the app runs on the in-memory mock radio.
 *
 * DATABASE_URL (postgres://...) is the database. Without it the app keeps
 * its data in PGlite under PGLITE_DIR (default .data/pglite).
 */
export function runtime(): Promise<Runtime> {
  g.__radioRuntime ??= start().catch((e) => {
    g.__radioRuntime = undefined; // try again on the next request
    throw e;
  });
  return g.__radioRuntime;
}

async function start(): Promise<Runtime> {
  const db = await openDb({
    DATABASE_URL: process.env.DATABASE_URL?.trim() || undefined,
    PGLITE_DIR: process.env.PGLITE_DIR?.trim() || join(process.cwd(), ".data", "pglite"),
  });
  const store = new Store(db);
  await store.seedPresets(SEED_PRESETS);
  await store.deleteExpiredSessions();

  const url = process.env.DEVICE_MANAGER_URL?.trim();
  let dm: DeviceManager;
  let mock: MockDeviceManager | null = null;
  if (url) {
    dm = new RemoteDeviceManager({ baseUrl: url });
  } else {
    mock = new MockDeviceManager(model as unknown as Model, { deviceId: DEFAULT_DEVICE_ID, autoTick: true });
    dm = mock;
  }
  const recorder = new Recorder(dm, store, { historyDays: Number(process.env.HISTORY_DAYS) || 30 });
  recorder.start();
  return { db, store, dm, mock, api: new ControlApi(dm, model as unknown as Model, store), auth: new Auth(store), accounts: new Accounts(store), recorder };
}
