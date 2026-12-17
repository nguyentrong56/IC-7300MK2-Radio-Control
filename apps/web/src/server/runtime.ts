// One Control API and device manager per server process. Kept on globalThis
// so Next.js hot reloads in development do not start a second radio.

import model from "@/generated/model.json";
import type { Model, Role } from "@/lib/types";
import { ControlApi, type LocalUser } from "./control-api";
import type { DeviceManager } from "./device-manager";
import { MockDeviceManager } from "./mock/mock-device-manager";
import { RemoteDeviceManager } from "./remote-device-manager";
import { SEED_PRESETS } from "./seed-presets";

export const DEFAULT_DEVICE_ID = "hf-1";

interface Runtime {
  dm: DeviceManager;
  mock: MockDeviceManager | null;
  api: ControlApi;
}

const g = globalThis as unknown as { __radioRuntime?: Runtime };

/**
 * Until Milestone 4 adds accounts, the app runs as one local user. Set
 * LOCAL_USER_ROLE=admin to allow system actions (power, write memory), or
 * viewer to try a read-only session.
 */
function localUser(): LocalUser {
  const role = (process.env.LOCAL_USER_ROLE ?? "operator") as Role;
  return {
    id: process.env.LOCAL_USER_ID ?? "op1",
    name: process.env.LOCAL_USER_NAME ?? "Operator",
    role: ["viewer", "operator", "admin"].includes(role) ? role : "operator",
    licensed: process.env.LOCAL_USER_LICENSED !== "false",
  };
}

/**
 * DEVICE_MANAGER_URL (for example http://127.0.0.1:50051) connects to the
 * Go device manager and through it to a radio or the emulator. Without it
 * the app runs on the in-memory mock radio.
 */
export function runtime(): Runtime {
  if (!g.__radioRuntime) {
    const url = process.env.DEVICE_MANAGER_URL?.trim();
    let dm: DeviceManager;
    let mock: MockDeviceManager | null = null;
    if (url) {
      dm = new RemoteDeviceManager({ baseUrl: url });
    } else {
      mock = new MockDeviceManager(model as unknown as Model, { deviceId: DEFAULT_DEVICE_ID, autoTick: true });
      dm = mock;
    }
    g.__radioRuntime = { dm, mock, api: new ControlApi(dm, model as unknown as Model, localUser(), SEED_PRESETS) };
  }
  return g.__radioRuntime;
}
