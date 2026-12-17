package driver_test

// Runs the snmp-generic C driver against radio B, the SNMP emulator: every
// param, meter, alarm and action in the profile, errors, communities,
// front-panel changes seen by polling, and link loss.

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/driver"
	"radiocontrol/devicemanager/internal/testenv"
	"radiocontrol/emulators/snmp"
)

func openSNMP(t *testing.T, conn func(map[string]any)) *rig {
	t.Helper()
	d, err := driver.Load(testenv.SNMPDriver(t))
	if err != nil {
		t.Fatal(err)
	}
	if d.ID != "snmp-generic" {
		t.Fatalf("driver id %q", d.ID)
	}
	prof, err := config.LoadProfile(testenv.SNMPProfilePath())
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, th: driver.NewThread(), snmp: testenv.StartSNMPEmulator(t)}
	c := r.snmp.Connection()
	if conn != nil {
		conn(c)
	}
	cfg, err := config.DriverConfig(prof, c)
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

func (r *rig) describe() capsDoc {
	r.t.Helper()
	var js string
	var err error
	r.th.Do(func() { js, err = r.inst.Describe() })
	if err != nil {
		r.t.Fatal(err)
	}
	var caps capsDoc
	if err := json.Unmarshal([]byte(js), &caps); err != nil {
		r.t.Fatalf("describe returned invalid JSON: %v\n%s", err, js)
	}
	return caps
}

func TestSNMPDescribe(t *testing.T) {
	r := openSNMP(t, nil)
	caps := r.describe()
	if caps.Identity.DriverID != "snmp-generic" || caps.Identity.ProfileID != "example-hf-snmp-1" || caps.Identity.Vendor != "Example" {
		t.Fatalf("identity %+v", caps.Identity)
	}
	prof, _ := config.LoadProfile(testenv.SNMPProfilePath())
	if n := len(prof.Doc["params"].(map[string]any)); len(caps.Params) != n {
		t.Errorf("%d params described, profile has %d", len(caps.Params), n)
	}
	check := func(key, field string, want any) {
		t.Helper()
		got, _ := json.Marshal(caps.Params[key][field])
		w, _ := json.Marshal(want)
		if string(got) != string(w) {
			t.Errorf("%s.%s = %s, want %s", key, field, got, w)
		}
	}
	check("mode", "values", []string{"LSB", "USB", "CW", "AM", "FM", "FSK"})
	check("rx.agc", "values", []string{"OFF", "FAST", "SLOW"})
	check("mode", "access", "rw")
	check("status.transmitting", "access", "ro")
	check("tx.power_w", "max", 125)
	check("rx.bandwidth_hz", "step", 100)
	if len(caps.TXRanges) != 9 || len(caps.Meters) != 7 || len(caps.Actions) != 2 || caps.Memory != nil {
		t.Errorf("ranges %d, meters %d, actions %d, memory %v", len(caps.TXRanges), len(caps.Meters), len(caps.Actions), caps.Memory)
	}
	for _, l := range r.logs {
		if strings.Contains(l, "identifies as") {
			t.Errorf("identity check failed: %s", l)
		}
	}
}

func TestSNMPReadEverything(t *testing.T) {
	r := openSNMP(t, nil)
	caps := r.describe()
	var keys []string
	for k := range caps.Params {
		keys = append(keys, k)
	}
	keys = append(keys, caps.Meters...)
	got := r.get(keys...)
	if len(got) != len(keys) {
		t.Fatalf("read %d of %d keys", len(got), len(keys))
	}
	want := map[string]driver.Value{
		"rx.freq_hz":     {Type: driver.Int, Int: 14_200_000},
		"mode":           {Type: driver.Enum, Str: "USB"},
		"rx.agc":         {Type: driver.Enum, Str: "SLOW"},
		"rx.preamp":      {Type: driver.Enum, Str: "OFF"},
		"split.enabled":  {Type: driver.Bool, Bool: false},
		"tx.power_w":     {Type: driver.Real, Real: 100},
		"rx.af_gain_pct": {Type: driver.Real, Real: 40},
		"rx.atten_db":    {Type: driver.Int, Int: 0},
		"ptt":            {Type: driver.Bool, Bool: false},
	}
	for k, v := range want {
		if !got[k].Equal(v) {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
	if vd := got["meter.vd_v"].Real; vd < 13 || vd > 14 {
		t.Errorf("supply %v", vd)
	}
	if swr := got["meter.swr"].Real; swr != 1 {
		t.Errorf("idle SWR %v", swr)
	}
}

func TestSNMPWriteAndReadBack(t *testing.T) {
	r := openSNMP(t, nil)
	r.mustSet(I("rx.freq_hz", 7_074_000), E("mode", "LSB"), R("tx.power_w", 37.5), R("rx.squelch_pct", 20),
		E("rx.agc", "FAST"), E("rx.preamp", "AMP1"), I("rx.atten_db", 12), B("rx.nb.enabled", true),
		I("rx.bandwidth_hz", 1800), I("tx.freq_hz", 7_080_000), B("split.enabled", true), B("atu.enabled", true))
	s := r.snmp.Radio.State()
	if s.RXFreqHz != 7_074_000 || s.Mode != "LSB" || s.PowerW != 37.5 || s.Squelch != 20 || s.AGC != "FAST" ||
		!s.Preamp || s.AttenDB != 12 || !s.NB || s.BandwidthHz != 1800 || !s.Split || s.TXFreqHz != 7_080_000 || !s.Tuner {
		t.Fatalf("radio state %+v", s)
	}
	got := r.get("tx.power_w", "rx.preamp", "mode")
	if got["tx.power_w"].Real != 37.5 || got["rx.preamp"].Str != "AMP1" || got["mode"].Str != "LSB" {
		t.Fatalf("read back %v", got)
	}
}

func TestSNMPErrors(t *testing.T) {
	r := openSNMP(t, nil)
	cases := []struct {
		kv   driver.KeyValue
		want driver.Status
	}{
		{I("rx.freq_hz", 40_000_000), driver.Range},          // the radio says wrongValue
		{E("mode", "RTTY"), driver.Range},                    // not in this radio's codes
		{R("rx.freq_hz", 7e6), driver.WrongType},             // int key given a real
		{B("status.transmitting", true), driver.ReadOnly},    // read-only in the profile
		{I("memory.channel", 3), driver.Unsupported},         // radio B has no memories
		{R("tx.power_w", 500), driver.Range},
	}
	for _, c := range cases {
		n, err := r.set(c.kv)
		if driver.StatusOf(err) != c.want || n != 0 {
			t.Errorf("%s: got %v (applied %d), want %v", c.kv.Key, err, n, c.want)
		}
	}
	// A batch stops at the first failure and says how much was applied.
	n, err := r.set(I("rx.freq_hz", 3_600_000), R("tx.power_w", 50), E("mode", "RTTY"), R("rx.af_gain_pct", 10))
	if n != 2 || driver.StatusOf(err) != driver.Range {
		t.Fatalf("batch: applied %d, %v", n, err)
	}
	if s := r.snmp.Radio.State(); s.RXFreqHz != 3_600_000 || s.PowerW != 50 || s.AFGain != 40 {
		t.Fatalf("batch left %+v", s)
	}
	// The radio refuses PTT outside its transmit bands: inconsistentValue.
	r.mustSet(I("rx.freq_hz", 15_000_000))
	if _, err := r.set(B("ptt", true)); driver.StatusOf(err) != driver.Rejected {
		t.Fatalf("PTT at 15 MHz: %v", err)
	}
	if _, err := r.action("radio.power_on", ""); driver.StatusOf(err) != driver.Unsupported {
		t.Fatalf("power_on: %v", err)
	}
}

func TestSNMPReadOnlyWithoutWriteCommunity(t *testing.T) {
	r := openSNMP(t, func(c map[string]any) { delete(c, "write_community") })
	caps := r.describe()
	for k, p := range caps.Params {
		if p["access"] != "ro" {
			t.Errorf("%s is %v without a write community", k, p["access"])
		}
	}
	if len(caps.Actions) != 0 {
		t.Errorf("actions without a write community: %v", caps.Actions)
	}
	if _, err := r.set(R("rx.af_gain_pct", 10)); driver.StatusOf(err) != driver.ReadOnly {
		t.Fatalf("set: %v", err)
	}
	if got := r.get("rx.freq_hz"); got["rx.freq_hz"].Int != 14_200_000 {
		t.Fatalf("read: %v", got)
	}
}

func TestSNMPWrongCommunityIsOffline(t *testing.T) {
	r := openSNMP(t, func(c map[string]any) { c["read_community"] = "guess"; c["write_community"] = "guess" })
	e := r.pollUntil(5*time.Second, false, func(e driver.Event) bool {
		return e.Kind == driver.EventLink && e.Values[0].Value.Str == "OFFLINE"
	})
	_ = e
	if r.snmp.Agent.Counters().InBadCommunity == 0 {
		t.Fatal("the agent saw no bad community")
	}
}

func TestSNMPTransmitTuneAndMeters(t *testing.T) {
	r := openSNMP(t, nil)
	r.mustSet(I("rx.freq_hz", 7_150_000))
	if _, err := r.action("atu.tune", ""); err != nil {
		t.Fatalf("tune: %v", err)
	}
	if s := r.snmp.Radio.State(); s.TunerState != "idle" || !s.Tuner {
		t.Fatalf("after tuning %+v", s)
	}
	r.mustSet(R("tx.power_w", 50), B("ptt", true))
	e := r.pollUntil(3*time.Second, true, func(e driver.Event) bool { return e.Kind == driver.EventTelemetry })
	m := map[string]float64{}
	for _, kv := range e.Values {
		m[kv.Key] = kv.Value.Real
	}
	if math.Abs(m["meter.po_w"]-50) > 0.5 || math.Abs(m["meter.swr"]-1.1) > 0.01 || m["meter.ref_w"] <= 0 || m["meter.pa_temp_c"] <= 0 {
		t.Fatalf("meters while keyed: %v", m)
	}
	r.mustSet(B("ptt", false))
	// A failing tuner is reported as a refusal.
	f := r.snmp.Radio.Faults()
	f.TuneFails = true
	r.snmp.Radio.SetFaults(f)
	if _, err := r.action("atu.tune", ""); driver.StatusOf(err) != driver.Rejected {
		t.Fatalf("failing tune: %v", err)
	}
	if _, err := r.action("vfo.swap", ""); err != nil {
		t.Fatal(err)
	}
}

func TestSNMPFrontPanelAndAlarms(t *testing.T) {
	r := openSNMP(t, nil)
	r.poll(300, false) // first readings: no change events
	r.takeEvents()
	mode, hz := "CW", uint64(10_110_000)
	if err := r.snmp.Radio.Panel(snmp.PanelChange{Mode: &mode, RXFreqHz: &hz}); err != nil {
		t.Fatal(err)
	}
	e := r.pollUntil(3*time.Second, false, func(e driver.Event) bool { return e.Kind == driver.EventState })
	got := map[string]driver.Value{}
	for _, kv := range e.Values {
		got[kv.Key] = kv.Value
	}
	if got["mode"].Str != "CW" || got["rx.freq_hz"].Int != 10_110_000 {
		t.Fatalf("state event %v", e.Values)
	}
	r.snmp.Radio.SetFaults(snmp.Faults{PATempC: 90})
	a := r.pollUntil(3*time.Second, false, func(e driver.Event) bool { return e.Kind == driver.EventAlarm })
	if a.Values[0].Key != "alarm.PA_OVER_TEMP" || !a.Values[0].Value.Bool {
		t.Fatalf("alarm %v", a.Values)
	}
	r.snmp.Radio.SetFaults(snmp.Faults{})
	a = r.pollUntil(3*time.Second, false, func(e driver.Event) bool { return e.Kind == driver.EventAlarm })
	if a.Values[0].Value.Bool {
		t.Fatal("alarm not cleared")
	}
}

func TestSNMPLinkLossAndRecovery(t *testing.T) {
	r := openSNMP(t, nil)
	r.pollUntil(2*time.Second, false, func(e driver.Event) bool { return e.Kind == driver.EventLink && e.Values[0].Value.Str == "ONLINE" })
	r.snmp.Radio.SetFaults(snmp.Faults{Offline: true})
	r.pollUntil(6*time.Second, false, func(e driver.Event) bool { return e.Kind == driver.EventLink && e.Values[0].Value.Str == "OFFLINE" })
	if _, err := r.set(R("rx.af_gain_pct", 10)); driver.StatusOf(err) != driver.Timeout {
		t.Fatalf("set while offline: %v", err)
	}
	r.snmp.Radio.SetFaults(snmp.Faults{})
	r.pollUntil(6*time.Second, false, func(e driver.Event) bool { return e.Kind == driver.EventLink && e.Values[0].Value.Str == "ONLINE" })
	// Lossy link: retries hide a 30 % loss most of the time.
	r.snmp.Radio.SetFaults(snmp.Faults{DropRate: 0.3})
	ok := 0
	for i := 0; i < 20; i++ {
		if _, err := r.set(R("rx.af_gain_pct", float64(i))); err == nil {
			ok++
		}
	}
	if ok < 15 {
		t.Fatalf("only %d of 20 writes got through a 30%% lossy link", ok)
	}
}

func TestSNMPBadConfig(t *testing.T) {
	d, err := driver.Load(testenv.SNMPDriver(t))
	if err != nil {
		t.Fatal(err)
	}
	prof, _ := config.LoadProfile(testenv.SNMPProfilePath())
	bad := []map[string]any{
		{"transport": "tcp", "host": "127.0.0.1", "port": 161, "read_community": "x"},
		{"transport": "udp", "port": 161, "read_community": "x"},
		{"transport": "udp", "host": "127.0.0.1", "port": 70000, "read_community": "x"},
		{"transport": "udp", "host": "127.0.0.1", "port": 161},
		{"transport": "udp", "host": "127.0.0.1", "port": 161, "read_community": strings.Repeat("x", 200)},
	}
	th := driver.NewThread()
	defer th.Stop()
	for i, c := range bad {
		cfg, _ := config.DriverConfig(prof, c)
		var inst *driver.Instance
		th.Do(func() { inst, err = d.Open(cfg, driver.Handlers{}) })
		if err == nil {
			th.Do(inst.Close)
			t.Errorf("config %d accepted: %v", i, c)
		}
	}
	// A profile for another driver is refused.
	icom, _ := config.LoadProfile(testenv.ProfilePath())
	cfg, _ := config.DriverConfig(icom, map[string]any{"transport": "udp", "host": "127.0.0.1", "read_community": "x"})
	th.Do(func() { _, err = d.Open(cfg, driver.Handlers{}) })
	if err == nil {
		t.Error("icom profile accepted")
	}
}
