// Several mock radios behind one DeviceManager, like a device manager with
// several radios in its config. Each call goes to the radio it names.

import type { Changeset, Device, RadioEvent } from "@/lib/types";
import {
  DeviceManagerError,
  type AcquireControlRequest,
  type DeviceManager,
  type ExecuteActionRequest,
} from "../device-manager";
import type { MockDeviceManager } from "./mock-device-manager";

export class MockFleet implements DeviceManager {
  private readonly byId: Map<string, MockDeviceManager>;

  constructor(readonly radios: MockDeviceManager[]) {
    this.byId = new Map(radios.map((r) => [r.id, r]));
    if (this.byId.size !== radios.length) throw new Error("mock radios need distinct ids");
  }

  /** The mock radio with this id, if there is one. */
  get(id: string): MockDeviceManager | undefined {
    return this.byId.get(id);
  }

  // Every lookup happens inside an async method, so an unknown id is a
  // rejected promise, as from the real device manager, never a throw.
  private radio(id: string): MockDeviceManager {
    const r = this.byId.get(id);
    if (!r) throw new DeviceManagerError("NOT_FOUND", `No device ${id}.`);
    return r;
  }

  stop() {
    for (const r of this.radios) r.stop();
  }

  async listDevices(): Promise<Device[]> {
    return (await Promise.all(this.radios.map((r) => r.listDevices()))).flat();
  }
  async getDevice(id: string) {
    return this.radio(id).getDevice(id);
  }
  async getCapabilities(id: string) {
    return this.radio(id).getCapabilities(id);
  }
  async getState(id: string) {
    return this.radio(id).getState(id);
  }
  async getLease(id: string) {
    return this.radio(id).getLease(id);
  }
  async validateChangeset(cs: Changeset, token?: string) {
    return this.radio(cs.radio_id).validateChangeset(cs, token);
  }
  async applyChangeset(cs: Changeset, token?: string) {
    return this.radio(cs.radio_id).applyChangeset(cs, token);
  }
  async executeAction(req: ExecuteActionRequest) {
    return this.radio(req.device_id).executeAction(req);
  }
  async acquireControl(req: AcquireControlRequest) {
    return this.radio(req.device_id).acquireControl(req);
  }
  async releaseControl(id: string, token: string) {
    return this.radio(id).releaseControl(id, token);
  }
  subscribe(ids: string[], wantMeters: boolean, onEvent: (e: RadioEvent) => void): () => void {
    const targets = ids.length ? ids.map((id) => this.radio(id)) : this.radios;
    const stops = targets.map((r) => r.subscribe(ids.length ? [r.id] : [], wantMeters, onEvent));
    return () => stops.forEach((s) => s());
  }
}
