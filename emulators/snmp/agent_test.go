package snmp

import (
	"errors"
	"net"
	"sync"
	"testing"
	"time"

	"radiocontrol/emulators/snmp/wire"
)

type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *clock) Add(d time.Duration) { c.mu.Lock(); c.now = c.now.Add(d); c.mu.Unlock() }

type env struct {
	radio *Radio
	agent *Agent
	clk   *clock
	addr  string
	rw    *wire.Client
	ro    *wire.Client
}

func start(t *testing.T) *env {
	t.Helper()
	clk := &clock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	r := NewRadio(Config{Seed: 3, TuneDuration: 2 * time.Second, Now: clk.Now})
	a := NewAgent(r, "public", "private", 3)
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = a.Serve(conn) }()
	t.Cleanup(func() { conn.Close() })
	e := &env{radio: r, agent: a, clk: clk, addr: conn.LocalAddr().String()}
	e.rw = e.dial(t, "private")
	e.ro = e.dial(t, "public")
	return e
}

func (e *env) dial(t *testing.T, community string) *wire.Client {
	c, err := wire.Dial(e.addr, community)
	if err != nil {
		t.Fatal(err)
	}
	c.Timeout, c.Retries = 300*time.Millisecond, 0
	t.Cleanup(func() { c.Close() })
	return c
}

func (e *env) get(t *testing.T, o wire.OID) wire.Value {
	t.Helper()
	vbs, err := e.ro.Get(o)
	if err != nil {
		t.Fatalf("get %s: %v", o, err)
	}
	return vbs[0].Value
}

func statusOf(err error) wire.ErrorStatus {
	var se *wire.StatusError
	if errors.As(err, &se) {
		return se.Status
	}
	return -1
}

func TestIdentityAndWalk(t *testing.T) {
	e := start(t)
	if v := e.get(t, SysObjectID); v.Kind != wire.ObjectID || !v.OID.Equal(ProductID) {
		t.Fatalf("sysObjectID = %v", v)
	}
	vbs, err := e.ro.Walk(HFRadio)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, o := range objects {
		if o.oid.HasPrefix(HFRadio) {
			n++
		}
	}
	if len(vbs) != n {
		t.Fatalf("walk found %d objects, the MIB has %d", len(vbs), n)
	}
	if v := e.get(t, cfg(1)); v.Kind != wire.Gauge32 || v.Uint != 14_200_000 {
		t.Fatalf("rx frequency = %v", v)
	}
	// Unknown instance vs unknown object.
	vbs, _ = e.ro.Get(HFRadio.Append(1, 1, 7), HFRadio.Append(9, 9, 0))
	if vbs[0].Value.Kind != wire.NoSuchInstance || vbs[1].Value.Kind != wire.NoSuchObject {
		t.Fatalf("exceptions: %v %v", vbs[0].Value, vbs[1].Value)
	}
}

func TestGetBulk(t *testing.T) {
	e := start(t)
	r, err := e.ro.Do(wire.PDU{Type: wire.GetBulkRequest, NonRepeaters: 1, MaxRepetitions: 5, VarBinds: []wire.VarBind{
		{Name: SysDescr.Append(), Value: wire.NullValue()}, {Name: HFRadio.Append(1), Value: wire.NullValue()},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.VarBinds) != 6 || !r.VarBinds[0].Name.Equal(SysObjectID) || !r.VarBinds[1].Name.Equal(cfg(1)) || !r.VarBinds[5].Name.Equal(cfg(5)) {
		t.Fatalf("bulk: %v", r.VarBinds)
	}
}

func TestSetIsAllOrNothing(t *testing.T) {
	e := start(t)
	err := e.rw.Set(
		wire.VarBind{Name: cfg(1), Value: wire.Gauge(7_100_000)},
		wire.VarBind{Name: cfg(4), Value: wire.Int(99)}, // no such mode
	)
	if statusOf(err) != wire.WrongValue {
		t.Fatalf("want wrongValue, got %v", err)
	}
	var se *wire.StatusError
	if errors.As(err, &se) && se.Index != 2 {
		t.Fatalf("error index %d, want 2", se.Index)
	}
	if v := e.get(t, cfg(1)); v.Uint != 14_200_000 {
		t.Fatalf("frequency changed by a failed SET: %v", v)
	}
	if err := e.rw.Set(wire.VarBind{Name: cfg(1), Value: wire.Gauge(7_100_000)}, wire.VarBind{Name: cfg(4), Value: wire.Int(ModeLSB)}); err != nil {
		t.Fatal(err)
	}
	if s := e.radio.State(); s.RXFreqHz != 7_100_000 || s.Mode != "LSB" {
		t.Fatalf("state %+v", s)
	}
}

func TestSetErrors(t *testing.T) {
	e := start(t)
	cases := []struct {
		name string
		c    *wire.Client
		vb   wire.VarBind
		want wire.ErrorStatus
	}{
		{"read community", e.ro, wire.VarBind{Name: cfg(6), Value: wire.Int(10)}, wire.NoAccess},
		{"wrong type", e.rw, wire.VarBind{Name: cfg(1), Value: wire.Int(7_000_000)}, wire.WrongType},
		{"out of range", e.rw, wire.VarBind{Name: cfg(14), Value: wire.Int(2000)}, wire.WrongValue},
		{"bandwidth step", e.rw, wire.VarBind{Name: cfg(5), Value: wire.Int(2450)}, wire.WrongValue},
		{"read-only", e.rw, wire.VarBind{Name: meter(4), Value: wire.Gauge(100)}, wire.NotWritable},
		{"no instance", e.rw, wire.VarBind{Name: HFRadio.Append(1, 6, 1), Value: wire.Int(1)}, wire.NoCreation},
		{"no object", e.rw, wire.VarBind{Name: HFRadio.Append(7, 0), Value: wire.Int(1)}, wire.NotWritable},
		{"truth value", e.rw, wire.VarBind{Name: cfg(3), Value: wire.Int(0)}, wire.WrongValue},
	}
	for _, c := range cases {
		if got := statusOf(c.c.Set(c.vb)); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
	if e.agent.Counters().InBadCommunityUse != 1 {
		t.Errorf("counters: %+v", e.agent.Counters())
	}
}

func TestBadCommunityGetsNoAnswer(t *testing.T) {
	e := start(t)
	c := e.dial(t, "guess")
	if _, err := c.Get(SysDescr); !errors.Is(err, wire.ErrTimeout) {
		t.Fatalf("want a timeout, got %v", err)
	}
	if e.agent.Counters().InBadCommunity != 1 {
		t.Fatalf("counters: %+v", e.agent.Counters())
	}
}

func TestPTTOnlyInsideTransmitBands(t *testing.T) {
	e := start(t)
	_ = e.rw.Set(wire.VarBind{Name: cfg(1), Value: wire.Gauge(15_000_000)})
	err := e.rw.Set(wire.VarBind{Name: cfg(17), Value: wire.Truth(true)})
	if statusOf(err) != wire.InconsistentValue {
		t.Fatalf("PTT on 15 MHz: %v", err)
	}
	// Split moves the transmitter into the band.
	if err := e.rw.Set(wire.VarBind{Name: cfg(2), Value: wire.Gauge(14_100_000)}, wire.VarBind{Name: cfg(3), Value: wire.Truth(true)},
		wire.VarBind{Name: cfg(17), Value: wire.Truth(true)}); err != nil {
		t.Fatal(err)
	}
	if v := e.get(t, status(1)); v.Int != 1 {
		t.Fatalf("not transmitting: %v", v)
	}
	if v := e.get(t, meter(2)); v.Uint == 0 {
		t.Fatal("no forward power while keyed")
	}
}

func TestTunerAndTXTimeoutAndHeat(t *testing.T) {
	e := start(t)
	_ = e.rw.Set(wire.VarBind{Name: cfg(1), Value: wire.Gauge(7_150_000)})
	if err := e.rw.Set(wire.VarBind{Name: command(1), Value: wire.Int(1)}); err != nil {
		t.Fatal(err)
	}
	if v := e.get(t, status(3)); v.Int != TunerTuning {
		t.Fatalf("tuner state %v", v)
	}
	if err := e.rw.Set(wire.VarBind{Name: cfg(17), Value: wire.Truth(true)}); statusOf(err) != wire.InconsistentValue {
		t.Fatalf("PTT while tuning: %v", err)
	}
	e.clk.Add(3 * time.Second)
	if v := e.get(t, status(3)); v.Int != TunerIdle {
		t.Fatalf("tuner state after tuning %v", v)
	}
	if v := e.get(t, meter(4)); v.Uint != 100 { // not keyed: SWR reads 1.00
		t.Fatalf("idle SWR %v", v)
	}
	_ = e.rw.Set(wire.VarBind{Name: cfg(17), Value: wire.Truth(true)})
	if v := e.get(t, meter(4)); v.Uint != 110 {
		t.Fatalf("tuned SWR %v, want 1.10", v)
	}
	// Two minutes at 100 W heats the PA past its limit.
	for i := 0; i < 24; i++ {
		e.clk.Add(5 * time.Second)
		e.get(t, meter(7))
	}
	if v := e.get(t, status(4)); v.Int != 1 {
		t.Fatalf("PA not over temperature: %v (%.1f C)", v, e.radio.State().Meters.PATempC)
	}
	// The radio's own time-out unkeys it after three minutes.
	e.clk.Add(TXTimeout)
	if v := e.get(t, cfg(17)); v.Int != 2 {
		t.Fatal("still keyed after the transmit time-out")
	}
	if v := e.get(t, status(5)); v.Int != 1 {
		t.Fatal("time-out not reported")
	}
}

func TestFaults(t *testing.T) {
	e := start(t)
	e.radio.SetFaults(Faults{Offline: true})
	if _, err := e.ro.Get(SysDescr); !errors.Is(err, wire.ErrTimeout) {
		t.Fatalf("offline radio answered: %v", err)
	}
	e.radio.SetFaults(Faults{GenErrRate: 1})
	if err := e.rw.Set(wire.VarBind{Name: cfg(6), Value: wire.Int(10)}); statusOf(err) != wire.GenErr {
		t.Fatalf("want genErr, got %v", err)
	}
	e.radio.SetFaults(Faults{SupplyV: 11.0, PATempC: 85})
	if v := e.get(t, meter(5)); v.Uint != 110 {
		t.Fatalf("supply %v", v)
	}
	if v := e.get(t, status(4)); v.Int != 1 {
		t.Fatalf("over temp %v", v)
	}
}

func TestMalformedPacketsAreCountedNotAnswered(t *testing.T) {
	e := start(t)
	if b, _ := e.agent.Handle([]byte{0x30, 0x03, 0x02, 0x01}); b != nil {
		t.Fatal("answered garbage")
	}
	if e.agent.Counters().InASNParseErrs != 1 {
		t.Fatal("not counted")
	}
}

func TestPanel(t *testing.T) {
	e := start(t)
	mode := "CW"
	hz := uint64(10_120_000)
	if err := e.radio.Panel(PanelChange{RXFreqHz: &hz, Mode: &mode}); err != nil {
		t.Fatal(err)
	}
	if v := e.get(t, cfg(4)); v.Int != ModeCW {
		t.Fatalf("mode %v", v)
	}
	bad := uint64(40_000_000)
	if err := e.radio.Panel(PanelChange{RXFreqHz: &bad}); err == nil {
		t.Fatal("accepted 40 MHz")
	}
	ptt := true
	off := uint64(11_000_000)
	if err := e.radio.Panel(PanelChange{RXFreqHz: &off, PTT: &ptt}); err == nil {
		t.Fatal("keyed outside the bands")
	}
	if s := e.radio.State(); s.RXFreqHz != 10_120_000 {
		t.Fatalf("a refused panel change was partly applied: %d", s.RXFreqHz)
	}
}
