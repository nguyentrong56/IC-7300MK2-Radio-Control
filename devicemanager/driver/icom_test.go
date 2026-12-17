package driver_test

// Runs the icom-civ C driver against the IC-7300MK2 emulator: every param
// and action in the profile, errors, transceive, telemetry and link loss.

import (
	"encoding/json"
	"sort"
	"sync"
	"testing"
	"time"

	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/driver"
	"radiocontrol/devicemanager/internal/testenv"
	"radiocontrol/emulators/civ"
)

type rig struct {
	t      *testing.T
	th     *driver.Thread
	inst   *driver.Instance
	emu    *testenv.Emulator
	snmp   *testenv.SNMPEmulator // radio B tests (snmp_test.go)
	mu     sync.Mutex
	events []driver.Event
	logs   []string
}

func open(t *testing.T) *rig {
	t.Helper()
	d, err := driver.Load(testenv.IcomDriver(t))
	if err != nil {
		t.Fatal(err)
	}
	if d.ID != "icom-civ" {
		t.Fatalf("driver id %q", d.ID)
	}
	prof, err := config.LoadProfile(testenv.ProfilePath())
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, th: driver.NewThread(), emu: testenv.StartEmulator(t)}
	cfg, err := config.DriverConfig(prof, r.emu.Connection())
	if err != nil {
		t.Fatal(err)
	}
	r.th.Do(func() {
		r.inst, err = d.Open(cfg, driver.Handlers{
			Event: func(e driver.Event) { r.mu.Lock(); r.events = append(r.events, e); r.mu.Unlock() },
			Log:   func(_ int, m string) { r.mu.Lock(); r.logs = append(r.logs, m); r.mu.Unlock() },
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		r.th.Do(r.inst.Close)
		r.th.Stop()
	})
	return r
}

func (r *rig) get(keys ...string) map[string]driver.Value {
	r.t.Helper()
	var out map[string]driver.Value
	var err error
	r.th.Do(func() { out, err = r.inst.Get(keys) })
	if err != nil {
		r.t.Fatalf("get %v: %v", keys, err)
	}
	return out
}

func (r *rig) set(kvs ...driver.KeyValue) (int, error) {
	var n int
	var err error
	r.th.Do(func() { n, err = r.inst.Set(kvs) })
	return n, err
}

func (r *rig) mustSet(kvs ...driver.KeyValue) {
	r.t.Helper()
	if _, err := r.set(kvs...); err != nil {
		r.t.Fatalf("set %v: %v", kvs, err)
	}
}

func (r *rig) action(name, args string) (string, error) {
	var out string
	var err error
	r.th.Do(func() { out, err = r.inst.Action(name, args) })
	return out, err
}

func (r *rig) poll(ms int, meters bool) {
	r.th.Do(func() { _ = r.inst.Poll(ms, meters) })
}

func (r *rig) takeEvents() []driver.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	ev := r.events
	r.events = nil
	return ev
}

// pollUntil polls until an event matches or the time is up.
func (r *rig) pollUntil(d time.Duration, meters bool, match func(driver.Event) bool) driver.Event {
	r.t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		r.poll(50, meters)
		for _, e := range r.takeEvents() {
			if match(e) {
				return e
			}
		}
	}
	r.t.Fatalf("no matching event within %v", d)
	return driver.Event{}
}

func I(k string, v int64) driver.KeyValue {
	return driver.KeyValue{Key: k, Value: driver.Value{Type: driver.Int, Int: v}}
}
func R(k string, v float64) driver.KeyValue {
	return driver.KeyValue{Key: k, Value: driver.Value{Type: driver.Real, Real: v}}
}
func B(k string, v bool) driver.KeyValue {
	return driver.KeyValue{Key: k, Value: driver.Value{Type: driver.Bool, Bool: v}}
}
func E(k, v string) driver.KeyValue {
	return driver.KeyValue{Key: k, Value: driver.Value{Type: driver.Enum, Str: v}}
}

type capsDoc struct {
	CatalogVersion int `json:"catalog_version"`
	Identity       struct {
		Vendor    string `json:"vendor"`
		Model     string `json:"model"`
		DriverID  string `json:"driver_id"`
		ProfileID string `json:"profile_id"`
	} `json:"identity"`
	RXRanges []map[string]any          `json:"rx_ranges_hz"`
	TXRanges []map[string]any          `json:"tx_ranges_hz"`
	Params   map[string]map[string]any `json:"params"`
	Meters   []string                  `json:"meters"`
	Actions  []string                  `json:"actions"`
	Memory   map[string]int            `json:"memory_channels"`
}

func TestDescribe(t *testing.T) {
	r := open(t)
	var js string
	var err error
	r.th.Do(func() { js, err = r.inst.Describe() })
	if err != nil {
		t.Fatal(err)
	}
	var caps capsDoc
	if err := json.Unmarshal([]byte(js), &caps); err != nil {
		t.Fatalf("describe returned invalid JSON: %v\n%s", err, js)
	}
	prof, _ := config.LoadProfile(testenv.ProfilePath())
	params := prof.Doc["params"].(map[string]any)
	if len(caps.Params) != len(params) {
		t.Errorf("%d params described, profile has %d", len(caps.Params), len(params))
	}
	check := func(key, field string, want any) {
		t.Helper()
		got, _ := json.Marshal(caps.Params[key][field])
		w, _ := json.Marshal(want)
		if string(got) != string(w) {
			t.Errorf("%s.%s = %s, want %s", key, field, got, w)
		}
	}
	check("mode", "values", []string{"LSB", "USB", "AM", "CW", "RTTY", "FM", "CW_R", "RTTY_R"})
	check("mode", "access", "rw")
	check("status.transmitting", "access", "ro")
	check("tx.power_w", "max", 100)
	check("rx.af_gain_pct", "max", 100)
	check("rx.bandwidth_hz", "step", 100)
	check("vfo.active", "values", []string{"A", "B"})
	if caps.Params["rx.atten_db"]["values"] != nil {
		t.Error("rx.atten_db is an int, so it has no values list")
	}
	if len(caps.TXRanges) != 11 || len(caps.Meters) != 7 || len(caps.Actions) != 6 || caps.Memory["last"] != 99 {
		t.Errorf("ranges %d, meters %d, actions %d, memory %v", len(caps.TXRanges), len(caps.Meters), len(caps.Actions), caps.Memory)
	}
}

func readableKeys(t *testing.T) []string {
	prof, _ := config.LoadProfile(testenv.ProfilePath())
	var keys []string
	for k, v := range prof.Doc["params"].(map[string]any) {
		m := v.(map[string]any)
		if _, ok := m["read"]; ok || m["readback"] == "track" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys
}

func TestReadEverything(t *testing.T) {
	r := open(t)
	got := r.get(readableKeys(t)...)
	want := map[string]driver.Value{
		"rx.freq_hz":      {Type: driver.Int, Int: 14_200_000},
		"tx.freq_hz":      {Type: driver.Int, Int: 14_074_000},
		"mode":            {Type: driver.Enum, Str: "USB"},
		"rx.filter":       {Type: driver.Enum, Str: "FIL2"},
		"mode.data":       {Type: driver.Bool, Bool: false},
		"rx.bandwidth_hz": {Type: driver.Int, Int: 2400},
		"rx.af_gain_pct":  {Type: driver.Real, Real: 35},
		"tx.power_w":      {Type: driver.Real, Real: 50},
		"rx.atten_db":     {Type: driver.Int, Int: 0},
		"rx.agc":          {Type: driver.Enum, Str: "MID"},
		"rx.preamp":       {Type: driver.Enum, Str: "AMP1"},
		"vfo.active":      {Type: driver.Enum, Str: "A"},
		"memory.channel":  {Type: driver.Int, Int: 1},
		"rit.offset_hz":   {Type: driver.Int, Int: 0},
		"ptt":             {Type: driver.Bool, Bool: false},
		"split.enabled":   {Type: driver.Bool, Bool: false},
	}
	for k, w := range want {
		if g, ok := got[k]; !ok || !g.Equal(w) {
			t.Errorf("%s = %+v, want %+v", k, g, w)
		}
	}
	m := r.get("meter.signal_dbm", "meter.vd_v", "meter.swr")
	if v := m["meter.vd_v"].Real; v < 13 || v > 14 {
		t.Errorf("Vd %.2f", v)
	}
	// 14.200 has a station at about -70 dBm, plus 10 dB of preamp.
	if v := m["meter.signal_dbm"].Real; v < -75 || v > -50 {
		t.Errorf("S-meter %.1f dBm", v)
	}
}

func TestWriteAndReadBack(t *testing.T) {
	r := open(t)
	cases := []driver.KeyValue{
		I("rx.freq_hz", 7_074_000),
		I("tx.freq_hz", 7_080_000),
		E("mode", "LSB"),
		E("rx.filter", "FIL3"),
		B("mode.data", true),
		B("mode.data", false),
		I("rit.offset_hz", -1234),
		B("rit.enabled", true),
		B("xit.enabled", true),
		B("split.enabled", true),
		R("rx.af_gain_pct", 72),
		R("rx.rf_gain_pct", 13),
		R("rx.squelch_pct", 1),
		R("rx.nr.level_pct", 99),
		R("rx.nb.level_pct", 50),
		E("rx.agc", "SLOW"),
		E("rx.preamp", "AMP2"),
		I("rx.atten_db", 20),
		B("rx.nb.enabled", true),
		B("rx.nr.enabled", true),
		B("rx.notch.auto", true),
		B("rx.notch.manual", true),
		R("tx.power_w", 37),
		R("tx.mic_gain_pct", 64),
		R("tx.comp.level_pct", 8),
		B("tx.comp.enabled", true),
		B("tx.vox.enabled", true),
		B("atu.enabled", true),
		I("rx.bandwidth_hz", 1800),
		I("rx.bandwidth_hz", 300),
	}
	for _, kv := range cases {
		r.mustSet(kv)
		if got := r.get(kv.Key)[kv.Key]; !got.Equal(kv.Value) {
			t.Errorf("wrote %s = %v, read back %v", kv.Key, kv.Value, got)
		}
	}
	// Every integer percentage survives the 0..255 scale.
	for p := 0; p <= 100; p++ {
		r.mustSet(R("rx.af_gain_pct", float64(p)))
		if got := r.get("rx.af_gain_pct")["rx.af_gain_pct"].Real; got != float64(p) {
			t.Fatalf("AF %d%% reads back as %v", p, got)
		}
	}
	// Mode and filter are written separately but kept together.
	r.mustSet(E("mode", "CW"), E("rx.filter", "FIL1"))
	g := r.get("mode", "rx.filter")
	if g["mode"].Str != "CW" || g["rx.filter"].Str != "FIL1" {
		t.Errorf("mode/filter %v", g)
	}
	// The width table follows the mode.
	r.mustSet(E("mode", "AM"), I("rx.bandwidth_hz", 6000))
	if s := r.emu.Radio.State(); s.BandwidthHz != 6000 {
		t.Errorf("emulator bandwidth %d in AM", s.BandwidthHz)
	}
}

func TestVFOAndMemory(t *testing.T) {
	r := open(t)
	r.mustSet(E("vfo.active", "B"))
	if g := r.get("vfo.active", "rx.freq_hz"); g["vfo.active"].Str != "B" || g["rx.freq_hz"].Int != 14_074_000 {
		t.Errorf("after VFO B: %v", g)
	}
	r.mustSet(I("memory.channel", 3)) // 7.185 LSB
	if g := r.get("memory.channel", "rx.freq_hz", "mode"); g["memory.channel"].Int != 3 || g["rx.freq_hz"].Int != 7_185_000 || g["mode"].Str != "LSB" {
		t.Errorf("after memory 3: %v", g)
	}
	if s := r.emu.Radio.State(); s.MemoryMode {
		t.Error("recalling a memory should leave the radio in VFO mode")
	}
	if _, err := r.action("vfo.swap", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := r.action("memory.write", `{"channel": 42}`); err != nil {
		t.Fatal(err)
	}
	if _, err := r.action("memory.write", `{"channel": 100}`); driver.StatusOf(err) != driver.Range {
		t.Errorf("channel 100: %v", err)
	}
	if _, err := r.action("memory.write", `{}`); driver.StatusOf(err) != driver.InvalidArg {
		t.Errorf("no channel: %v", err)
	}
}

func TestErrors(t *testing.T) {
	r := open(t)
	// Transmit outside the radio's TX bands: the radio refuses.
	r.mustSet(I("rx.freq_hz", 15_000_000))
	if _, err := r.set(B("ptt", true)); driver.StatusOf(err) != driver.Rejected {
		t.Errorf("ptt on 15 MHz: %v", err)
	}
	if n, err := r.set(I("rx.freq_hz", 14_100_000), I("rx.bandwidth_hz", 2450), B("rit.enabled", true)); driver.StatusOf(err) != driver.Range || n != 1 {
		t.Errorf("bad width: applied %d, %v", n, err)
	}
	if _, err := r.set(I("no.such.key", 1)); driver.StatusOf(err) != driver.Unsupported {
		t.Errorf("unknown key: %v", err)
	}
	if _, err := r.set(B("status.transmitting", true)); driver.StatusOf(err) != driver.ReadOnly {
		t.Errorf("read-only: %v", err)
	}
	if _, err := r.set(E("rx.freq_hz", "fast")); driver.StatusOf(err) != driver.WrongType {
		t.Errorf("wrong type: %v", err)
	}
	if _, err := r.set(E("mode", "PSK")); driver.StatusOf(err) != driver.Range {
		t.Errorf("mode PSK: %v", err)
	}
	r.mustSet(E("mode", "FM"))
	if _, err := r.set(I("rx.bandwidth_hz", 2400)); driver.StatusOf(err) != driver.Rejected {
		t.Errorf("width in FM: %v", err)
	}
	if _, err := r.action("no.such.action", ""); driver.StatusOf(err) != driver.Unsupported {
		t.Errorf("unknown action: %v", err)
	}
	r.emu.Radio.SetFaults(civ.Faults{NGRate: 1})
	if _, err := r.set(R("rx.af_gain_pct", 10)); driver.StatusOf(err) != driver.Rejected {
		t.Errorf("NG: %v", err)
	}
	r.emu.Radio.SetFaults(civ.Faults{Offline: true})
	start := time.Now()
	var err error
	r.th.Do(func() { _, err = r.inst.Get([]string{"rx.freq_hz"}) })
	if driver.StatusOf(err) != driver.Timeout {
		t.Errorf("offline: %v", err)
	}
	if d := time.Since(start); d > 600*time.Millisecond {
		t.Errorf("timeout took %v (profile says 200 ms)", d)
	}
}

func TestTransmitAndTune(t *testing.T) {
	r := open(t)
	r.mustSet(E("mode", "CW"), R("tx.power_w", 100), B("ptt", true))
	if g := r.get("ptt", "status.transmitting", "meter.po_w", "meter.swr"); !g["ptt"].Bool || !g["status.transmitting"].Bool || g["meter.po_w"].Real < 95 || g["meter.swr"].Real > 1.5 {
		t.Errorf("keyed: %v", g)
	}
	r.mustSet(B("ptt", false))
	r.mustSet(I("rx.freq_hz", 1_990_000))
	if _, err := r.action("atu.tune", ""); err != nil {
		t.Fatal(err)
	}
	if g := r.get("status.transmitting"); !g["status.transmitting"].Bool {
		t.Error("tuning should transmit")
	}
	e := r.pollUntil(2*time.Second, false, func(e driver.Event) bool {
		for _, kv := range e.Values {
			if kv.Key == "status.transmitting" && !kv.Value.Bool {
				return true
			}
		}
		return false
	})
	_ = e
	if !r.emu.Radio.State().Tuner {
		t.Error("tuner should be on after tuning")
	}
}

func TestTransceiveAndTelemetry(t *testing.T) {
	r := open(t)
	r.get(readableKeys(t)...) // baseline: changes are reported relative to this
	f := uint64(21_074_000)
	mode := "CW"
	if _, err := r.emu.Radio.Panel(civ.PanelChange{FreqHz: &f, Mode: &mode}); err != nil {
		t.Fatal(err)
	}
	r.emu.Server.Announce(nil)
	seen := map[string]driver.Value{}
	r.pollUntil(2*time.Second, false, func(e driver.Event) bool {
		if e.Kind == driver.EventState {
			for _, kv := range e.Values {
				seen[kv.Key] = kv.Value
			}
		}
		return seen["rx.freq_hz"].Int == 21_074_000 && seen["mode"].Str == "CW"
	})
	// A change with no announcement is found by polling.
	af := 80.0
	if _, err := r.emu.Radio.Panel(civ.PanelChange{AFPct: &af}); err != nil {
		t.Fatal(err)
	}
	r.pollUntil(4*time.Second, false, func(e driver.Event) bool {
		for _, kv := range e.Values {
			if kv.Key == "rx.af_gain_pct" && kv.Value.Real == 80 {
				return true
			}
		}
		return false
	})
	tel := r.pollUntil(2*time.Second, true, func(e driver.Event) bool { return e.Kind == driver.EventTelemetry })
	keys := map[string]bool{}
	for _, kv := range tel.Values {
		keys[kv.Key] = true
	}
	if !keys["meter.signal_dbm"] || !keys["meter.vd_v"] || len(keys) != 7 {
		t.Errorf("telemetry keys %v", keys)
	}
}

func TestLinkStateAndPower(t *testing.T) {
	r := open(t)
	link := func(state string) func(driver.Event) bool {
		return func(e driver.Event) bool {
			return e.Kind == driver.EventLink && len(e.Values) == 1 && e.Values[0].Value.Str == state
		}
	}
	r.pollUntil(time.Second, false, link("ONLINE"))
	r.emu.Radio.SetFaults(civ.Faults{Offline: true})
	r.pollUntil(5*time.Second, false, link("OFFLINE"))
	r.emu.Radio.SetFaults(civ.Faults{})
	r.pollUntil(5*time.Second, false, link("ONLINE"))

	if _, err := r.action("radio.power_off", ""); err != nil {
		t.Fatal(err)
	}
	r.pollUntil(5*time.Second, false, link("OFFLINE"))
	if _, err := r.action("radio.power_on", ""); err != nil {
		t.Fatal(err)
	}
	r.pollUntil(2*time.Second, false, link("ONLINE"))
	if !r.emu.Radio.State().Powered {
		t.Error("radio should be on")
	}
}

func TestBadConfig(t *testing.T) {
	d, err := driver.Load(testenv.IcomDriver(t))
	if err != nil {
		t.Fatal(err)
	}
	th := driver.NewThread()
	defer th.Stop()
	for _, cfg := range []string{
		`not json`,
		`{"profile": {}, "connection": {"transport": "tcp", "port": 1}}`,
		`{"profile": {"driver": "icom-civ", "civ": {"default_address": 182}}, "connection": {"transport": "carrier-pigeon"}}`,
	} {
		var logs []string
		th.Do(func() {
			_, err = d.Open(cfg, driver.Handlers{Log: func(_ int, m string) { logs = append(logs, m) }})
		})
		if driver.StatusOf(err) != driver.InvalidArg || len(logs) == 0 {
			t.Errorf("%s: %v %v", cfg, err, logs)
		}
	}
	// Radio not there: open succeeds, the link reports OFFLINE.
	prof, _ := config.LoadProfile(testenv.ProfilePath())
	cfg, _ := config.DriverConfig(prof, map[string]any{"transport": "tcp", "host": "127.0.0.1", "port": 1})
	var inst *driver.Instance
	var events []driver.Event
	th.Do(func() {
		inst, err = d.Open(cfg, driver.Handlers{Event: func(e driver.Event) { events = append(events, e) }})
	})
	if err != nil {
		t.Fatal(err)
	}
	th.Do(func() { _ = inst.Poll(10, false) })
	th.Do(inst.Close)
	if len(events) == 0 || events[0].Kind != driver.EventLink || events[0].Values[0].Value.Str != "OFFLINE" {
		t.Errorf("events %v", events)
	}
}
