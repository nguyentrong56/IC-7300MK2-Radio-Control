// One Control API and device manager per server process. Kept on globalThis
// so Next.js hot reloads in development do not start a second radio.

import model from "@/generated/model.json";
import type { Model, Role } from "@/lib/types";
import { ControlApi, type LocalUser } from "./control-api";
import type { DeviceManager } from "./device-manager";
import { MockDeviceManager } from "./mock/mock-device-manager";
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

export function runtime(): Runtime {
  if (!g.__radioRuntime) {
    // DEVICE_MANAGER=mock is the only option until Milestone 3 adds the ConnectRPC client.
    const mock = new MockDeviceManager(model as unknown as Model, { deviceId: DEFAULT_DEVICE_ID, autoTick: true });
    g.__radioRuntime = { dm: mock, mock, api: new ControlApi(mock, model as unknown as Model, localUser(), SEED_PRESETS) };
  }
  return g.__radioRuntime;
}
