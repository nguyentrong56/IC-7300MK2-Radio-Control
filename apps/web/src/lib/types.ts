// TypeScript mirror of the v1 contracts:
//   packages/radio-model/schema/*.json  (catalog, capabilities, changesets)
//   proto/radio/v1/radio.proto          (devices, safety limits, leases, events)
// Field names follow the JSON schemas (snake_case) so documents pass through
// the Control API unchanged.

export type Risk = "read" | "rx" | "tx" | "system";
export type Value = number | boolean | string;
export type Values = Record<string, Value>;

export interface CatalogParam {
  key: string;
  label: string;
  description: string;
  group: string;
  type: "int" | "real" | "bool" | "enum" | "string";
  unit?: string;
  values?: string[];
  min?: number;
  max?: number;
  access: "ro" | "rw";
  risk: Risk;
  poll: string;
}

export interface CatalogMeter {
  key: string;
  label: string;
  description: string;
  unit: string;
  risk: Risk;
  poll: string;
}

export interface CatalogAction {
  name: string;
  label: string;
  description: string;
  risk: Risk;
  transmits: boolean;
}

export interface CatalogAlarm {
  code: string;
  description: string;
  severity: "minor" | "major" | "critical";
}

export interface Catalog {
  catalog_version: number;
  params: CatalogParam[];
  meters: CatalogMeter[];
  actions: CatalogAction[];
  alarms: CatalogAlarm[];
}

export interface Range {
  min_hz: number;
  max_hz: number;
  label?: string;
  max_power_w?: number;
}

export interface ParamCap {
  access: "ro" | "rw";
  min?: number;
  max?: number;
  step?: number;
  values?: string[];
  per_mode?: Record<string, { min?: number; max?: number }>;
}

export interface Capabilities {
  catalog_version: number;
  identity: { vendor: string; model: string; driver_id: string; driver_version: string; profile_id: string };
  rx_ranges_hz: Range[];
  tx_ranges_hz: Range[];
  params: Record<string, ParamCap>;
  meters: string[];
  actions: string[];
  memory_channels?: { first: number; last: number };
}

export interface Bandplan {
  bandplan_id: string;
  region: string;
  license_class: string;
  verified: boolean;
  bands: Range[];
  channels?: { label: string; center_hz: number; width_hz: number; max_power_w?: number }[];
}

export interface SafetyLimits {
  tx_allowed: Range[];
  max_tx_power_w: number;
  max_commands_per_second: number;
  swr_alarm: number;
}

export type Role = "viewer" | "operator" | "admin";

export interface Policy {
  tiers: Record<
    Risk,
    {
      user_roles: Role[];
      requires_control_lease?: boolean;
      requires_licensed_operator?: boolean;
      user_confirmation?: boolean;
      ai_agent: string;
      approver_roles?: Role[];
      unlicensed?: "require_approval" | "deny";
    }
  >;
  ai: { enabled: boolean; never: string[] };
  approvals: { ttl_seconds: number; never: string[] };
  control_lease: { default_ttl_seconds: number; max_ttl_seconds: number; idle_release_seconds: number };
  rate_limits: { changesets_per_minute_per_user: number; actions_per_minute_per_user: number };
}

export interface Model {
  catalog: Catalog;
  capabilities: Capabilities;
  /** Capabilities of every driver profile, by profile_id (for the mock radios). */
  profiles?: Record<string, Capabilities>;
  bandplan: Bandplan;
  safety_limits: SafetyLimits;
  policy: Policy;
}

// ------------------------------------------------------------- changesets

export type ActorType = "user" | "ai_agent" | "script" | "system";

export interface Actor {
  type: ActorType;
  id: string;
  on_behalf_of?: string;
  run_id?: string;
}

export interface Changeset {
  radio_id: string;
  expected_version: number;
  changes: Values;
  reason?: string;
  actor: Actor;
  preset_id?: string;
}

export type ViolationCode =
  | "UNKNOWN_KEY"
  | "UNSUPPORTED"
  | "READ_ONLY"
  | "WRONG_TYPE"
  | "OUT_OF_RANGE"
  | "INVALID_VALUE"
  | "BAND_PLAN"
  | "POWER_LIMIT"
  | "VERSION_CONFLICT"
  | "NO_CONTROL"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "NOT_CONNECTED";

export interface Violation {
  key?: string;
  code: ViolationCode;
  message: string;
}

export interface DiffEntry {
  key: string;
  before?: Value;
  after: Value;
  risk: Risk;
}

export type ChangesetStatus = "validated" | "rejected" | "pending_approval" | "applied" | "failed" | "rolled_back";

export interface VerificationCheck {
  check: string;
  passed: boolean;
  detail?: string;
}

export interface ChangesetResult {
  changeset_id?: string;
  status: ChangesetStatus;
  diff: DiffEntry[];
  violations: Violation[];
  required_approval?: boolean;
  new_version?: number;
  verification?: VerificationCheck[];
}

// ------------------------------------------------- devices, leases, events

export type ConnectionState = "connecting" | "online" | "degraded" | "offline" | "disabled";

export interface Device {
  id: string;
  name: string;
  driver_id: string;
  profile_id: string;
  vendor: string;
  model: string;
  enabled: boolean;
  connection_state: ConnectionState;
  safety_limits: SafetyLimits;
}

export interface RadioState {
  version: number;
  values: Values;
  meters: Record<string, number>;
}

export interface ControlLease {
  device_id: string;
  holder_id: string;
  holder: Actor;
  expires_at: string;
}

export interface ActionResult {
  ok: boolean;
  violations: Violation[];
  result?: Record<string, unknown>;
  verification?: VerificationCheck[];
}

export type ChangeSource = "client" | "radio_panel" | "poll" | "rollback" | "safety";

export type RadioEvent =
  | {
      type: "state_changed";
      device_id: string;
      time: string;
      version: number;
      changes: Values;
      source: ChangeSource;
      actor?: Actor;
      changeset_id?: string;
    }
  | { type: "telemetry"; device_id: string; time: string; meters: Record<string, number> }
  | {
      type: "alarm";
      device_id: string;
      time: string;
      code: string;
      severity: "minor" | "major" | "critical";
      active: boolean;
      message: string;
    }
  | { type: "connection_changed"; device_id: string; time: string; state: ConnectionState; detail?: string }
  | { type: "control_changed"; device_id: string; time: string; lease: ControlLease | null };

export interface Alarm {
  code: string;
  severity: "minor" | "major" | "critical";
  message: string;
}
