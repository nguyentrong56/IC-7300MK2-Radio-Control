// The device manager as the Control API sees it: one method per RPC in
// proto/radio/v1/radio.proto (RadioService).
//
// MockDeviceManager (in memory) and RemoteDeviceManager (the Go device
// manager over ConnectRPC) both implement it, so nothing above this file
// knows which one it talks to. runtime.ts picks one.

import type {
  ActionResult,
  Actor,
  Capabilities,
  Changeset,
  ChangesetResult,
  ControlLease,
  Device,
  RadioEvent,
  RadioState,
} from "@/lib/types";

export interface ExecuteActionRequest {
  device_id: string;
  action: string;
  args?: Record<string, unknown>;
  actor: Actor;
  control_token?: string;
  reason?: string;
}

export interface AcquireControlRequest {
  device_id: string;
  actor: Actor;
  holder_id: string;
  ttl_seconds?: number;
  force?: boolean;
}

export interface AcquireControlResponse {
  granted: boolean;
  control_token?: string;
  lease: ControlLease | null;
}

export interface DeviceManager {
  listDevices(): Promise<Device[]>;
  getDevice(deviceId: string): Promise<Device>;
  getCapabilities(deviceId: string): Promise<Capabilities>;
  getState(deviceId: string): Promise<RadioState>;
  getLease(deviceId: string): Promise<ControlLease | null>;
  /** Dry run: every check, nothing written. */
  validateChangeset(cs: Changeset, controlToken?: string): Promise<ChangesetResult>;
  /** Check, write as one batch, read back and verify, roll back on failure. */
  applyChangeset(cs: Changeset, controlToken?: string): Promise<ChangesetResult>;
  executeAction(req: ExecuteActionRequest): Promise<ActionResult>;
  acquireControl(req: AcquireControlRequest): Promise<AcquireControlResponse>;
  releaseControl(deviceId: string, controlToken: string): Promise<void>;
  /** Server stream. Returns a function that ends the subscription. */
  subscribe(deviceIds: string[], wantMeters: boolean, onEvent: (e: RadioEvent) => void): () => void;
}

export class DeviceManagerError extends Error {
  readonly name = "DeviceManagerError";
  constructor(
    public code: "NOT_FOUND" | "INVALID_ARGUMENT" | "UNAVAILABLE",
    message: string,
  ) {
    super(message);
  }

  /**
   * Matches by name, not instanceof: Next.js bundles each route separately,
   * so an error thrown by the shared runtime comes from another copy of this class.
   */
  static is(e: unknown): e is DeviceManagerError {
    return e instanceof Error && e.name === "DeviceManagerError";
  }
}
