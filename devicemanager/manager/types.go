// Package manager is the device manager core: it owns each radio's live
// state and is the safety kernel. Every change goes through it: capability
// and range checks, the band plan, power limits, the control lease, rate
// limits, read-back verification and rollback, the TX timeout and alarms.
//
// It mirrors the RPCs in proto/radio/v1/radio.proto with plain Go types;
// package server maps them to ConnectRPC.
package manager

import (
	"time"

	"radiocontrol/devicemanager/driver"
)

// Value is a typed parameter value.
type Value = driver.Value

// Values maps catalog keys to values.
type Values map[string]Value

// Actor is who asked for something.
type Actor struct {
	Type       string `json:"type"` // user, ai_agent, script, system
	ID         string `json:"id"`
	OnBehalfOf string `json:"on_behalf_of,omitempty"`
	RunID      string `json:"run_id,omitempty"`
}

// FreqRange is a frequency range, optionally with a power cap.
type FreqRange struct {
	MinHz     int64   `json:"min_hz" yaml:"min_hz"`
	MaxHz     int64   `json:"max_hz" yaml:"max_hz"`
	MaxPowerW float64 `json:"max_power_w,omitempty" yaml:"max_power_w"`
	Label     string  `json:"label,omitempty" yaml:"label"`
}

// SafetyLimits are the hard limits for one device.
type SafetyLimits struct {
	TXAllowed            []FreqRange `json:"tx_allowed"`
	MaxTXPowerW          float64     `json:"max_tx_power_w"`
	MaxCommandsPerSecond float64     `json:"max_commands_per_second"`
	SWRAlarm             float64     `json:"swr_alarm"`
	// Not in SafetyLimits (proto) yet: the device manager's own settings.
	MinSupplyV float64       `json:"-"`
	TXTimeout  time.Duration `json:"-"`
}

// DeviceConfig describes one radio.
type DeviceConfig struct {
	ID          string
	Name        string
	DriverPath  string
	ProfilePath string
	Connection  map[string]any
	Safety      SafetyLimits
	Enabled     bool
}

// Connection states (proto ConnectionState).
const (
	ConnConnecting = "connecting"
	ConnOnline     = "online"
	ConnDegraded   = "degraded"
	ConnOffline    = "offline"
	ConnDisabled   = "disabled"
)

// DeviceInfo is a device as ListDevices reports it.
type DeviceInfo struct {
	ID              string
	Name            string
	DriverID        string
	ProfileID       string
	ConnectionJSON  string
	Safety          SafetyLimits
	Enabled         bool
	ConnectionState string
	LastSeen        time.Time
	Vendor, Model   string
}

// State is GetState's answer.
type State struct {
	Version         uint64
	Params          Values
	Meters          map[string]float64
	ConnectionState string
	UpdatedAt       time.Time
}

// Changeset is a set of changes to apply together.
type Changeset struct {
	DeviceID        string
	ExpectedVersion uint64
	Changes         Values
	Reason          string
	Actor           Actor
	ControlToken    string
}

// Violation codes (proto ViolationCode, without the prefix).
const (
	VUnknownKey      = "UNKNOWN_KEY"
	VUnsupported     = "UNSUPPORTED"
	VReadOnly        = "READ_ONLY"
	VWrongType       = "WRONG_TYPE"
	VOutOfRange      = "OUT_OF_RANGE"
	VInvalidValue    = "INVALID_VALUE"
	VBandPlan        = "BAND_PLAN"
	VPowerLimit      = "POWER_LIMIT"
	VVersionConflict = "VERSION_CONFLICT"
	VNoControl       = "NO_CONTROL"
	VForbidden       = "FORBIDDEN"
	VRateLimited     = "RATE_LIMITED"
	VNotConnected    = "NOT_CONNECTED"
)

// Violation is one reason a request was refused.
type Violation struct {
	Key     string
	Code    string
	Message string
}

// DiffEntry is one value a changeset changes.
type DiffEntry struct {
	Key    string
	Before *Value
	After  Value
	Risk   string // read, rx, tx, system
}

// Check is one verification step.
type Check struct {
	Check  string
	Passed bool
	Detail string
}

// Changeset statuses (proto ChangesetStatus).
const (
	StatusValidated  = "validated"
	StatusRejected   = "rejected"
	StatusApplied    = "applied"
	StatusFailed     = "failed"
	StatusRolledBack = "rolled_back"
)

// Result is the outcome of validating or applying a changeset.
type Result struct {
	ChangesetID  string
	Status       string
	Diff         []DiffEntry
	Violations   []Violation
	NewVersion   uint64
	Verification []Check
	LatencyMs    uint32
}

// ActionRequest runs a catalog action.
type ActionRequest struct {
	DeviceID     string
	Action       string
	ArgsJSON     string
	Actor        Actor
	ControlToken string
	Reason       string
}

// ActionResult is ExecuteAction's answer.
type ActionResult struct {
	OK           bool
	Violations   []Violation
	ResultJSON   string
	Verification []Check
}

// Lease is the control lease.
type Lease struct {
	DeviceID  string
	HolderID  string
	Holder    Actor
	ExpiresAt time.Time
}

// AcquireRequest asks for the control lease.
type AcquireRequest struct {
	DeviceID   string
	Actor      Actor
	HolderID   string
	TTLSeconds uint32
	Force      bool
}

// AcquireResult is AcquireControl's answer.
type AcquireResult struct {
	Granted bool
	Token   string
	Lease   *Lease
}

// Change sources (proto ChangeSource).
const (
	SourceClient     = "client"
	SourceRadioPanel = "radio_panel"
	SourcePoll       = "poll"
	SourceRollback   = "rollback"
	SourceSafety     = "safety"
)

// Event kinds.
const (
	EventStateChanged      = "state_changed"
	EventTelemetry         = "telemetry"
	EventAlarm             = "alarm"
	EventConnectionChanged = "connection_changed"
	EventControlChanged    = "control_changed"
)

// Event is one item of the Subscribe stream. Fields depend on Kind.
type Event struct {
	DeviceID string
	Time     time.Time
	Kind     string

	// state_changed
	Version     uint64
	Changes     Values
	Source      string
	Actor       *Actor
	ChangesetID string
	// telemetry
	Meters map[string]float64
	// alarm
	Alarm *Alarm
	// connection_changed
	Connection string
	Detail     string
	// control_changed (nil Lease: nobody holds control)
	Lease *Lease
}

// Alarm is an active or cleared alarm.
type Alarm struct {
	Code     string
	Severity string // minor, major, critical
	Active   bool
	Message  string
}

// Error is a request that cannot be served (unknown device and so on).
type Error struct {
	Code    string // not_found, invalid_argument, unavailable
	Message string
}

func (e *Error) Error() string { return e.Message }

func notFound(id string) error {
	return &Error{Code: "not_found", Message: "no device " + id}
}
