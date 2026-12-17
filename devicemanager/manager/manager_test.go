package manager_test

// The safety kernel end to end: manager -> icom-civ C driver -> emulator.
// These follow the mock device manager's tests
// (apps/web/src/server/mock/mock-device-manager.test.ts), so the real
// device manager keeps the promises the UI was built against.

import (
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"radiocontrol/devicemanager/driver"
	"radiocontrol/devicemanager/internal/testenv"
	"radiocontrol/devicemanager/manager"
	"radiocontrol/emulators/civ"
)

const dev = "hf-1"

type harness struct {
	t     *testing.T
	m     *manager.Manager
	emu   *testenv.Emulator
	token string
	actor manager.Actor

	mu     sync.Mutex
	events []manager.Event
}

func setup(t *testing.T, tweak func(*manager.DeviceConfig)) *harness {
	t.Helper()
	cat, err := manager.LoadCatalog(filepath.Join(testenv.Root(), "packages", "radio-model", "catalog.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	plan, err := manager.LoadBandplan(filepath.Join(testenv.Root(), "packages", "radio-model", "bandplans", "example-us-extra.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, emu: testenv.StartEmulator(t), actor: manager.Actor{Type: "user", ID: "op1"}}
	h.m = manager.New(cat, manager.Options{Logf: t.Logf})
	t.Cleanup(h.m.Close)
	cfg := manager.DeviceConfig{
		ID: dev, Name: "HF station", Enabled: true,
		DriverPath:  testenv.IcomDriver(t),
		ProfilePath: testenv.ProfilePath(),
		Connection:  h.emu.Connection(),
		Safety:      manager.SafetyLimits{TXAllowed: plan, MaxTXPowerW: 100, MaxCommandsPerSecond: 20, SWRAlarm: 3},
	}
	if tweak != nil {
		tweak(&cfg)
	}
	ch, cancel := h.m.Subscribe(nil, true)
	t.Cleanup(cancel)
	go func() {
		for e := range ch {
			h.mu.Lock()
			h.events = append(h.events, e)
			h.mu.Unlock()
		}
	}()
	if err := h.m.Configure(cfg); err != nil {
		t.Fatal(err)
	}
	h.waitFor(5*time.Second, "online", func() bool {
		s, _ := h.m.State(dev)
		return s.ConnectionState == manager.ConnOnline && s.Params["rx.freq_hz"].Int != 0
	})
	res, err := h.m.Acquire(manager.AcquireRequest{DeviceID: dev, Actor: h.actor, HolderID: "web-test"})
	if err != nil || !res.Granted {
		t.Fatalf("acquire: %+v %v", res, err)
	}
	h.token = res.Token
	return h
}

func (h *harness) waitFor(d time.Duration, what string, ok func() bool) {
	h.t.Helper()
	deadline := time.Now().Add(d)
	for !ok() {
		if time.Now().After(deadline) {
			h.t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (h *harness) state() manager.State {
	s, err := h.m.State(dev)
	if err != nil {
		h.t.Fatal(err)
	}
	return s
}

func (h *harness) apply(changes manager.Values) manager.Result {
	h.t.Helper()
	res, err := h.m.Apply(manager.Changeset{DeviceID: dev, ExpectedVersion: h.state().Version, Changes: changes, Actor: h.actor, ControlToken: h.token})
	if err != nil {
		h.t.Fatal(err)
	}
	return res
}

func (h *harness) mustApply(changes manager.Values) manager.Result {
	h.t.Helper()
	res := h.apply(changes)
	if res.Status != manager.StatusApplied {
		h.t.Fatalf("apply %v: %s %+v %+v", changes, res.Status, res.Violations, res.Verification)
	}
	return res
}

func (h *harness) action(name, args string) manager.ActionResult {
	h.t.Helper()
	res, err := h.m.Action(manager.ActionRequest{DeviceID: dev, Action: name, ArgsJSON: args, Actor: h.actor, ControlToken: h.token})
	if err != nil {
		h.t.Fatal(err)
	}
	return res
}

func (h *harness) eventsOf(kind string) []manager.Event {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []manager.Event
	for _, e := range h.events {
		if e.Kind == kind {
			out = append(out, e)
		}
	}
	return out
}

func codes(vs []manager.Violation) string {
	var c []string
	for _, v := range vs {
		c = append(c, v.Code)
	}
	return strings.Join(c, ",")
}

func I(v int64) manager.Value   { return manager.Value{Type: driver.Int, Int: v} }
func R(v float64) manager.Value { return manager.Value{Type: driver.Real, Real: v} }
func B(v bool) manager.Value    { return manager.Value{Type: driver.Bool, Bool: v} }
func E(v string) manager.Value  { return manager.Value{Type: driver.Enum, Str: v} }

// ------------------------------------------------------------ safety kernel

func TestApplyVerifiesAndBumpsVersion(t *testing.T) {
	h := setup(t, nil)
	v0 := h.state().Version
	res := h.mustApply(manager.Values{"rx.freq_hz": I(7_074_000), "mode": E("LSB"), "rx.af_gain_pct": R(60)})
	if res.NewVersion <= v0 {
		t.Errorf("version %d -> %d", v0, res.NewVersion)
	}
	for _, c := range res.Verification {
		if !c.Passed {
			t.Errorf("check %+v", c)
		}
	}
	if len(res.Diff) != 3 {
		t.Errorf("diff %+v", res.Diff)
	}
	if s := h.emu.Radio.State(); s.Operating.FreqHz != 7_074_000 || s.Operating.Mode != "LSB" || s.Levels["af"] != 153 {
		t.Errorf("radio %+v af=%d", s.Operating, s.Levels["af"])
	}
	h.waitFor(time.Second, "state event", func() bool {
		for _, e := range h.eventsOf(manager.EventStateChanged) {
			if e.Source == manager.SourceClient && e.ChangesetID == res.ChangesetID {
				return true
			}
		}
		return false
	})
}

func TestValidateIsADryRun(t *testing.T) {
	h := setup(t, nil)
	s := h.state()
	res, err := h.m.Validate(manager.Changeset{DeviceID: dev, ExpectedVersion: s.Version, Changes: manager.Values{"rx.freq_hz": I(7_074_000)}, Actor: h.actor, ControlToken: h.token})
	if err != nil || res.Status != manager.StatusValidated || len(res.Diff) != 1 {
		t.Fatalf("%+v %v", res, err)
	}
	if h.emu.Radio.State().Operating.FreqHz != 14_200_000 {
		t.Error("validate changed the radio")
	}
}

func TestStaleVersion(t *testing.T) {
	h := setup(t, nil)
	s := h.state()
	res, _ := h.m.Apply(manager.Changeset{DeviceID: dev, ExpectedVersion: s.Version - 1, Changes: manager.Values{"rx.freq_hz": I(7_074_000)}, ControlToken: h.token})
	if res.Status != manager.StatusRejected || codes(res.Violations) != manager.VVersionConflict {
		t.Fatalf("%+v", res)
	}
}

func TestChecksAgainstCapabilities(t *testing.T) {
	h := setup(t, nil)
	res := h.apply(manager.Values{
		"no.such":         I(1),
		"radio.powered":   B(false),
		"rx.freq_hz":      E("fast"),
		"mode":            E("PSK"),
		"rx.af_gain_pct":  R(101),
		"rx.bandwidth_hz": I(2450),
		"tx.power_w":      R(100.5),
	})
	got := codes(res.Violations)
	for _, want := range []string{"UNKNOWN_KEY", "WRONG_TYPE", "INVALID_VALUE", "OUT_OF_RANGE"} {
		if !strings.Contains(got, want) {
			t.Errorf("violations %s lack %s", got, want)
		}
	}
	// radio.powered is in the catalog but not in this profile.
	if !strings.Contains(got, "UNSUPPORTED") && !strings.Contains(got, "READ_ONLY") {
		t.Errorf("radio.powered: %s", got)
	}
}

func TestAMPowerLimit(t *testing.T) {
	h := setup(t, nil)
	h.mustApply(manager.Values{"mode": E("AM")})
	res := h.apply(manager.Values{"tx.power_w": R(50)})
	if codes(res.Violations) != "OUT_OF_RANGE" || !strings.Contains(res.Violations[0].Message, "in AM") {
		t.Fatalf("%+v", res.Violations)
	}
	h.mustApply(manager.Values{"mode": E("USB"), "tx.power_w": R(80)})
	res = h.mustApply(manager.Values{"mode": E("AM")})
	found := false
	for _, d := range res.Diff {
		found = found || (d.Key == "tx.power_w" && d.After.Real == 25)
	}
	if !found {
		t.Errorf("switching to AM should lower power to 25 W: %+v", res.Diff)
	}
	if p := h.state().Params["tx.power_w"].Real; p != 25 {
		t.Errorf("power %v", p)
	}
}

func TestBandPlan(t *testing.T) {
	h := setup(t, func(c *manager.DeviceConfig) {
		// Only 20 m: the radio itself could transmit on 40 m.
		c.Safety.TXAllowed = []manager.FreqRange{{MinHz: 14_000_000, MaxHz: 14_350_000, Label: "20 m"}}
	})
	h.mustApply(manager.Values{"rx.freq_hz": I(7_100_000)}) // listening is fine
	res := h.apply(manager.Values{"ptt": B(true)})
	if codes(res.Violations) != manager.VBandPlan || !strings.Contains(res.Violations[0].Message, "20 m") {
		t.Fatalf("%+v", res.Violations)
	}
	if h.emu.Radio.State().PTT {
		t.Fatal("keyed outside the band plan")
	}
	// Split TX outside the plan.
	res = h.apply(manager.Values{"rx.freq_hz": I(14_074_000), "split.enabled": B(true), "tx.freq_hz": I(7_100_000)})
	if codes(res.Violations) != manager.VBandPlan {
		t.Errorf("split: %+v", res.Violations)
	}
	// Tuning out of the band while transmitting.
	h.mustApply(manager.Values{"rx.freq_hz": I(14_074_000), "mode": E("CW"), "ptt": B(true)})
	res = h.apply(manager.Values{"rx.freq_hz": I(7_074_000)})
	if codes(res.Violations) != manager.VBandPlan {
		t.Errorf("tune while keyed: %+v", res.Violations)
	}
	h.mustApply(manager.Values{"ptt": B(false)})
	// Tuning the antenna transmits too.
	h.mustApply(manager.Values{"rx.freq_hz": I(7_074_000)})
	if a := h.action("atu.tune", ""); a.OK || codes(a.Violations) != manager.VBandPlan {
		t.Errorf("tune: %+v", a)
	}
}

func TestControlLease(t *testing.T) {
	h := setup(t, nil)
	res, _ := h.m.Apply(manager.Changeset{DeviceID: dev, ExpectedVersion: h.state().Version, Changes: manager.Values{"rx.freq_hz": I(7_074_000)}})
	if codes(res.Violations) != manager.VNoControl {
		t.Fatalf("no token: %+v", res.Violations)
	}
	other, _ := h.m.Acquire(manager.AcquireRequest{DeviceID: dev, Actor: manager.Actor{Type: "user", ID: "op2"}, HolderID: "web-other"})
	if other.Granted || other.Lease.HolderID != "web-test" {
		t.Fatalf("second holder: %+v", other)
	}
	again, _ := h.m.Acquire(manager.AcquireRequest{DeviceID: dev, Actor: h.actor, HolderID: "web-test"})
	if !again.Granted || again.Token != h.token {
		t.Fatalf("renew: %+v", again)
	}
	forced, _ := h.m.Acquire(manager.AcquireRequest{DeviceID: dev, Actor: manager.Actor{Type: "user", ID: "admin"}, HolderID: "web-admin", Force: true})
	if !forced.Granted {
		t.Fatal("force")
	}
	res = h.apply(manager.Values{"rx.freq_hz": I(7_074_000)})
	if codes(res.Violations) != manager.VNoControl || !strings.Contains(res.Violations[0].Message, "admin") {
		t.Errorf("after force: %+v", res.Violations)
	}
}

func TestLeaseExpiryUnkeys(t *testing.T) {
	h := setup(t, nil)
	res, _ := h.m.Acquire(manager.AcquireRequest{DeviceID: dev, Actor: h.actor, HolderID: "web-test", TTLSeconds: 1})
	h.token = res.Token
	h.mustApply(manager.Values{"mode": E("CW"), "ptt": B(true)})
	h.waitFor(3*time.Second, "unkey", func() bool { return !h.emu.Radio.State().PTT })
	h.waitFor(time.Second, "safety event", func() bool {
		for _, e := range h.eventsOf(manager.EventStateChanged) {
			if e.Source == manager.SourceSafety && e.Actor != nil && e.Actor.ID == "lease-expired" {
				return true
			}
		}
		return false
	})
	if l, _ := h.m.Lease(dev); l != nil {
		t.Errorf("lease %+v", l)
	}
}

func TestRateLimit(t *testing.T) {
	h := setup(t, func(c *manager.DeviceConfig) { c.Safety.MaxCommandsPerSecond = 3 })
	limited := false
	for i := 0; i < 6; i++ {
		res := h.apply(manager.Values{"rx.af_gain_pct": R(float64(10 + i))})
		limited = limited || strings.Contains(codes(res.Violations), manager.VRateLimited)
	}
	if !limited {
		t.Error("never rate limited")
	}
}

func TestTXTimeout(t *testing.T) {
	h := setup(t, func(c *manager.DeviceConfig) { c.Safety.TXTimeout = 500 * time.Millisecond })
	h.mustApply(manager.Values{"mode": E("CW"), "ptt": B(true)})
	h.waitFor(3*time.Second, "TX timeout", func() bool { return !h.emu.Radio.State().PTT && !h.state().Params["ptt"].Bool })
}

func TestStatusDoesNotMoveVersion(t *testing.T) {
	h := setup(t, nil)
	v := h.state().Version
	// Status keys and meters keep being polled; none of that moves the version.
	time.Sleep(800 * time.Millisecond)
	if nv := h.state().Version; nv != v {
		t.Errorf("version moved %d -> %d with no setting changed", v, nv)
	}
}

func TestFrontPanel(t *testing.T) {
	h := setup(t, nil)
	v := h.state().Version
	f := uint64(21_074_000)
	if _, err := h.emu.Radio.Panel(civ.PanelChange{FreqHz: &f}); err != nil {
		t.Fatal(err)
	}
	h.emu.Server.Announce(nil)
	h.waitFor(2*time.Second, "panel change", func() bool { return h.state().Params["rx.freq_hz"].Int == 21_074_000 })
	if h.state().Version <= v {
		t.Error("version did not move")
	}
	found := false
	for _, e := range h.eventsOf(manager.EventStateChanged) {
		found = found || (e.Source == manager.SourceRadioPanel && e.Changes["rx.freq_hz"].Int == 21_074_000)
	}
	if !found {
		t.Error("no radio_panel event")
	}
}

func TestRollbackWhenTheRadioDisagrees(t *testing.T) {
	h := setup(t, nil)
	// Keying into a bad antenna fails verification: the change is rolled back.
	h.emu.Radio.SetFaults(civ.Faults{SWR: 5})
	res := h.apply(manager.Values{"mode": E("CW"), "ptt": B(true)})
	if res.Status != manager.StatusRolledBack {
		t.Fatalf("status %s %+v", res.Status, res.Verification)
	}
	last := res.Verification[len(res.Verification)-1]
	if last.Check != "rollback" || !last.Passed {
		t.Errorf("checks %+v", res.Verification)
	}
	if h.emu.Radio.State().PTT || h.state().Params["ptt"].Bool {
		t.Error("still keyed after rollback")
	}
	if h.state().Params["mode"].Str != "USB" {
		t.Errorf("mode %s after rollback", h.state().Params["mode"].Str)
	}
}

func TestFailedWriteRestoresEarlierWrites(t *testing.T) {
	h := setup(t, nil)
	// The emulator refuses the width table index for FM; write frequency first.
	h.mustApply(manager.Values{"mode": E("FM")})
	res := h.apply(manager.Values{"rx.freq_hz": I(7_074_000), "rx.bandwidth_hz": I(3000)})
	if res.Status != manager.StatusFailed {
		t.Fatalf("status %s %+v", res.Status, res.Verification)
	}
	if h.emu.Radio.State().Operating.FreqHz != 14_200_000 {
		t.Errorf("frequency not restored: %d", h.emu.Radio.State().Operating.FreqHz)
	}
	if len(res.Violations) == 0 {
		t.Error("no explanation")
	}
}

// ------------------------------------------------------------ radio

func TestTuneThenLowSWR(t *testing.T) {
	h := setup(t, nil)
	h.mustApply(manager.Values{"rx.freq_hz": I(1_990_000), "mode": E("CW")})
	res := h.apply(manager.Values{"ptt": B(true)})
	if res.Status != manager.StatusRolledBack {
		t.Fatalf("160 m edge without the tuner should fail the SWR check: %s", res.Status)
	}
	if a := h.action("atu.tune", ""); !a.OK {
		t.Fatalf("tune: %+v", a)
	}
	h.waitFor(3*time.Second, "tuner", func() bool {
		s := h.state()
		return s.Params["atu.enabled"].Bool && !s.Params["status.transmitting"].Bool
	})
	h.mustApply(manager.Values{"ptt": B(true)})
	h.waitFor(2*time.Second, "TX meters", func() bool { return h.state().Meters["meter.po_w"] > 10 })
	if swr := h.state().Meters["meter.swr"]; swr > 1.5 {
		t.Errorf("SWR %.2f after tuning", swr)
	}
	h.mustApply(manager.Values{"ptt": B(false)})
}

func TestVFOs(t *testing.T) {
	h := setup(t, nil)
	h.mustApply(manager.Values{"vfo.active": E("B")})
	if s := h.state(); s.Params["rx.freq_hz"].Int != 14_074_000 || s.Params["tx.freq_hz"].Int != 14_200_000 {
		t.Errorf("after B: rx %d tx %d", s.Params["rx.freq_hz"].Int, s.Params["tx.freq_hz"].Int)
	}
	if a := h.action("vfo.swap", ""); !a.OK {
		t.Fatal(a)
	}
	if s := h.state(); s.Params["rx.freq_hz"].Int != 14_200_000 {
		t.Errorf("after swap: %d", s.Params["rx.freq_hz"].Int)
	}
	if a := h.action("vfo.equalize", ""); !a.OK {
		t.Fatal(a)
	}
	if s := h.state(); s.Params["tx.freq_hz"].Int != s.Params["rx.freq_hz"].Int {
		t.Errorf("after equalize: %d %d", s.Params["rx.freq_hz"].Int, s.Params["tx.freq_hz"].Int)
	}
}

func TestMemories(t *testing.T) {
	h := setup(t, nil)
	h.mustApply(manager.Values{"memory.channel": I(3)})
	if s := h.state(); s.Params["rx.freq_hz"].Int != 7_185_000 || s.Params["mode"].Str != "LSB" {
		t.Errorf("memory 3: %d %s", s.Params["rx.freq_hz"].Int, s.Params["mode"].Str)
	}
	if a := h.action("memory.write", `{"channel": 100}`); a.OK || codes(a.Violations) != manager.VOutOfRange {
		t.Errorf("channel 100: %+v", a)
	}
	if a := h.action("memory.write", `{"channel": 42}`); !a.OK {
		t.Errorf("write 42: %+v", a)
	}
}

func TestMetersAndCapabilities(t *testing.T) {
	h := setup(t, nil)
	h.mustApply(manager.Values{"rx.freq_hz": I(7_185_000), "mode": E("LSB")})
	h.waitFor(2*time.Second, "S-meter", func() bool { return h.state().Meters["meter.signal_dbm"] > -80 })
	caps, err := h.m.Capabilities(dev)
	if err != nil || !strings.Contains(caps, `"profile_id":"icom-ic7300mk2"`) {
		t.Fatalf("caps %v %.80s", err, caps)
	}
	for k := range h.state().Meters {
		if !strings.Contains(caps, `"`+k+`"`) {
			t.Errorf("meter %s is not in the capabilities", k)
		}
	}
}

func TestPowerAndLinkLoss(t *testing.T) {
	h := setup(t, nil)
	if a := h.action("radio.power_off", ""); !a.OK {
		t.Fatal(a)
	}
	h.waitFor(time.Second, "off", func() bool { return !h.state().Params["radio.powered"].Bool })
	res := h.apply(manager.Values{"rx.freq_hz": I(7_074_000)})
	if !strings.Contains(codes(res.Violations), manager.VNotConnected) {
		t.Errorf("while off: %+v", res.Violations)
	}
	if a := h.action("vfo.swap", ""); a.OK {
		t.Error("swap while off")
	}
	if alarms, _ := h.m.Alarms(dev); len(alarms) != 0 {
		t.Errorf("switching off on purpose raised %+v", alarms)
	}
	if a := h.action("radio.power_on", ""); !a.OK {
		t.Fatal(a)
	}
	h.waitFor(5*time.Second, "back on", func() bool { return h.state().ConnectionState == manager.ConnOnline })

	// Pull the cable: LINK_LOST.
	h.emu.Radio.SetFaults(civ.Faults{Offline: true})
	h.waitFor(5*time.Second, "LINK_LOST", func() bool {
		a, _ := h.m.Alarms(dev)
		return len(a) == 1 && a[0].Code == "LINK_LOST" && a[0].Severity == "critical"
	})
	h.emu.Radio.SetFaults(civ.Faults{})
	h.waitFor(5*time.Second, "recovery", func() bool { a, _ := h.m.Alarms(dev); return len(a) == 0 })
}

func TestLowVoltageAlarm(t *testing.T) {
	h := setup(t, nil)
	h.emu.Radio.SetFaults(civ.Faults{SupplyV: 10.8})
	h.waitFor(8*time.Second, "LOW_SUPPLY_VOLTAGE", func() bool {
		a, _ := h.m.Alarms(dev)
		return len(a) == 1 && a[0].Code == "LOW_SUPPLY_VOLTAGE"
	})
}

func TestUnknownDevice(t *testing.T) {
	h := setup(t, nil)
	if _, err := h.m.State("nope"); err == nil {
		t.Error("no error")
	}
	if len(h.m.List()) != 1 || h.m.List()[0].Model != "IC-7300MK2" {
		t.Errorf("%+v", h.m.List())
	}
}
