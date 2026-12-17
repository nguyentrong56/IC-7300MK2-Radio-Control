package conformance

import (
	"bytes"
	"fmt"
	"math"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"radiocontrol/emulators/civ"
)

// Target selection:
//
//	(default)                         an emulator in this process
//	CIV_TARGET=host:port              CI-V over TCP: a running emulator, or a
//	                                  real radio behind a serial-to-TCP bridge
//	CIV_ALLOW_TX=1                    with CIV_TARGET: also key the transmitter
//	                                  (use a dummy load!)
//	CIV_ALLOW_POWER=1                 with CIV_TARGET: also switch the radio off and on
//
// Without CIV_TARGET every test runs.

type target struct {
	c          *civ.Client
	emu        *civ.Server // nil for an external radio
	allowTX    bool
	allowPower bool
}

func profilePath() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "..", "drivers", "profiles", "icom", "ic7300mk2.yaml")
}

func setup(t *testing.T) (*Profile, *target) {
	t.Helper()
	p, err := Load(profilePath())
	if err != nil {
		t.Fatal(err)
	}
	addr := byte(p.Civ.DefaultAddress)
	if hostport := os.Getenv("CIV_TARGET"); hostport != "" {
		conn, err := net.DialTimeout("tcp", hostport, 3*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		c := civ.NewClient(conn, addr)
		c.Timeout = 1 * time.Second
		return p, &target{c: c, allowTX: os.Getenv("CIV_ALLOW_TX") == "1", allowPower: os.Getenv("CIV_ALLOW_POWER") == "1"}
	}
	radio := civ.NewRadio(civ.Config{Address: addr, Seed: 3, TuneDuration: 300 * time.Millisecond})
	srv := civ.NewServer(radio, 3)
	a, b := net.Pipe()
	go func() { _ = srv.Serve("conformance", b) }()
	t.Cleanup(func() { a.Close(); b.Close() })
	return p, &target{c: civ.NewClient(a, addr), emu: srv, allowTX: true, allowPower: true}
}

// baseline puts the radio in a known state: VFO A, 14.200 MHz USB FIL2, receive, no split.
func (tg *target) baseline(t *testing.T) {
	t.Helper()
	if tg.emu != nil {
		tg.emu.Radio().Reset()
		return
	}
	for _, cmd := range [][]byte{
		{0x1C, 0x00, 0x00},
		{0x07, 0x00},
		{0x0F, 0x00},
		append([]byte{0x05}, EncodeFreq(14_200_000)...),
		{0x06, 0x01, 0x02},
	} {
		if err := tg.c.Set(cmd...); err != nil {
			t.Fatalf("baseline % X: %v", cmd, err)
		}
	}
}

func (tg *target) needTX(t *testing.T) {
	if !tg.allowTX {
		t.Skip("transmits: set CIV_ALLOW_TX=1 (with a dummy load) to run")
	}
}

func TestIdentify(t *testing.T) {
	p, tg := setup(t)
	data, err := tg.c.Read(Bytes(p.Civ.Identify.Cmd)...)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) != 1 || int(data[0]) != p.Civ.DefaultAddress {
		t.Fatalf("identify answered % X, profile expects %02X", data, p.Civ.DefaultAddress)
	}
}

func TestParams(t *testing.T) {
	p, tg := setup(t)
	for _, key := range sortedKeys(p.Params) {
		param := p.Params[key]
		t.Run(key, func(t *testing.T) {
			tg.baseline(t)
			if param.Write == "" {
				// Read-only status: the reply must decode with the encoding.
				data, err := tg.c.Read(Bytes(param.Read)...)
				if err != nil {
					t.Fatalf("read %s: %v", param.Read, err)
				}
				if param.Encode == "onoff" && (len(data) != 1 || data[0] > 1) {
					t.Fatalf("read %s answered % X, not onoff", param.Read, data)
				}
				return
			}
			if key == "ptt" {
				tg.needTX(t)
			}
			values, err := TestValues(key, param)
			if err != nil {
				t.Fatal(err)
			}
			for _, v := range values {
				write := writeFrame(t, tg, param, v)
				if err := tg.c.Set(write...); err != nil {
					t.Fatalf("write % X: %v", write, err)
				}
				for _, after := range param.AfterWrite {
					if err := tg.c.Set(Bytes(after)...); err != nil {
						t.Fatalf("after write % X: %s: %v", write, after, err)
					}
				}
				if param.Read == "" || param.Readback == "track" {
					continue
				}
				data, err := tg.c.Read(Bytes(param.Read)...)
				if err != nil {
					t.Fatalf("read %s after writing % X: %v", param.Read, write, err)
				}
				if got := readPart(param, data); !bytes.Equal(got, v) {
					t.Fatalf("wrote % X, read back % X (reply data % X)", write, got, data)
				}
			}
			if key == "ptt" {
				_ = tg.c.Set(0x1C, 0x00, 0x00)
			}
		})
	}
}

// writeFrame builds the write command for one value.
func writeFrame(t *testing.T, tg *target, p Param, v []byte) []byte {
	cmd := Bytes(p.Write)
	if p.Encode == "mode_filter" {
		// The write sends both mode and filter; keep the part we are not testing.
		cur, err := tg.c.Read(Bytes(p.Read)...)
		if err != nil || len(cur) < 2 {
			t.Fatalf("read %s: % X %v", p.Read, cur, err)
		}
		if p.Part == "filter" {
			return append(cmd, cur[0], v[0])
		}
		return append(cmd, v[0], cur[1])
	}
	return append(cmd, v...)
}

// readPart picks the bytes a read returns for the value just written.
func readPart(p Param, data []byte) []byte {
	if p.Encode == "mode_filter" && len(data) >= 2 {
		if p.Part == "filter" {
			return data[1:2]
		}
		return data[0:1]
	}
	return data
}

func TestActions(t *testing.T) {
	p, tg := setup(t)
	for _, key := range sortedKeys(p.Actions) {
		a := p.Actions[key]
		t.Run(key, func(t *testing.T) {
			tg.baseline(t)
			switch key {
			case "atu.tune":
				tg.needTX(t)
			case "radio.power_on", "radio.power_off":
				if !tg.allowPower {
					t.Skip("switches the radio: set CIV_ALLOW_POWER=1 to run")
				}
			}
			if len(a.Sequence) > 0 {
				for _, step := range a.Sequence {
					cmd := Bytes(step.Cmd)
					if step.Arg == "channel" {
						if step.Encode != "bcd2" {
							t.Fatalf("unknown encoding %q", step.Encode)
						}
						cmd = append(cmd, EncodeBCD(42, 2)...)
					}
					if err := tg.c.Set(cmd...); err != nil {
						t.Fatalf("step % X: %v", cmd, err)
					}
				}
				if key == "memory.write" {
					checkMemory(t, tg, 42, 14_200_000)
				}
				return
			}
			if key == "radio.power_on" {
				if err := tg.c.Set(0x18, 0x00); err != nil {
					t.Fatalf("power off first: %v", err)
				}
				time.Sleep(50 * time.Millisecond)
			}
			cmd := append(Bytes(a.Cmd), Bytes(a.Data)...)
			if err := sendAction(tg, cmd, a.PreambleFECount); err != nil {
				t.Fatalf("% X: %v", cmd, err)
			}
			if a.BusyUntil != nil {
				waitUntilNot(t, tg, a)
			}
			if key == "radio.power_off" {
				// Leave the radio on for the other tests.
				_ = sendAction(tg, []byte{0x18, 0x01}, 150)
			}
		})
	}
}

func sendAction(tg *target, cmd []byte, preamble int) error {
	if preamble == 0 {
		return tg.c.Set(cmd...)
	}
	// A sleeping radio needs a long run of FE to wake its CI-V port first.
	// The client sends the frame; prefix it by writing FE bytes ourselves.
	return tg.c.SetWithPreamble(preamble, cmd...)
}

func waitUntilNot(t *testing.T, tg *target, a Action) {
	t.Helper()
	deadline := time.Now().Add(time.Duration(a.TimeoutMs) * time.Millisecond)
	busy := Bytes(a.BusyUntil.Not)
	for time.Now().Before(deadline) {
		data, err := tg.c.Read(Bytes(a.BusyUntil.Read)...)
		if err != nil {
			t.Fatalf("poll %s: %v", a.BusyUntil.Read, err)
		}
		if !bytes.Equal(data, busy) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("still busy (%s = %s) after %d ms", a.BusyUntil.Read, a.BusyUntil.Not, a.TimeoutMs)
}

// checkMemory recalls a channel and checks its frequency (emulator only:
// it changes what the radio is tuned to).
func checkMemory(t *testing.T, tg *target, ch int, want uint64) {
	t.Helper()
	if tg.emu == nil {
		return
	}
	if err := tg.c.Set(0x08); err != nil {
		t.Fatal(err)
	}
	data, err := tg.c.Read(0x03)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, EncodeFreq(want)) {
		t.Fatalf("memory %d holds % X, want %d Hz", ch, data, want)
	}
	_ = tg.c.Set(0x07)
}

func TestMeters(t *testing.T) {
	p, tg := setup(t)
	for _, key := range sortedKeys(p.Meters) {
		m := p.Meters[key]
		t.Run(key, func(t *testing.T) {
			tg.baseline(t)
			raw := readMeter(t, tg, m)
			if raw < 0 || raw > 255 {
				t.Fatalf("raw %d", raw)
			}
		})
	}
}

func readMeter(t *testing.T, tg *target, m Meter) int {
	t.Helper()
	data, err := tg.c.Read(Bytes(m.Cmd)...)
	if err != nil {
		t.Fatalf("read %s: %v", m.Cmd, err)
	}
	if len(data) != 2 {
		t.Fatalf("read %s answered % X, want 2 BCD bytes", m.Cmd, data)
	}
	v := 0
	for _, b := range data {
		hi, lo := int(b>>4), int(b&0x0F)
		if hi > 9 || lo > 9 {
			t.Fatalf("read %s answered % X, not BCD", m.Cmd, data)
		}
		v = v*100 + hi*10 + lo
	}
	return v
}

// TestMeterCalibration keys the emulator and checks that the profile's
// calibration turns its raw readings back into the physical values it
// simulates. Emulator only: it needs the true values.
func TestMeterCalibration(t *testing.T) {
	p, tg := setup(t)
	if tg.emu == nil {
		t.Skip("needs the emulator's true values")
	}
	radio := tg.emu.Radio()
	tg.baseline(t)
	// Steady carrier: CW, 100 %, a forced SWR and supply voltage so readings are exact.
	for _, cmd := range [][]byte{{0x06, 0x03}, {0x14, 0x0A, 0x02, 0x55}, {0x1C, 0x00, 0x01}} {
		if err := tg.c.Set(cmd...); err != nil {
			t.Fatal(err)
		}
	}
	radio.SetFaults(civ.Faults{SWR: 2.0, SupplyV: 12.5})
	defer radio.SetFaults(civ.Faults{})
	truth := radio.State().Meters
	want := map[string]float64{
		"meter.po_w":    truth.PoW,
		"meter.swr":     truth.SWR,
		"meter.vd_v":    truth.VdV,
		"meter.id_a":    truth.IdA,
		"meter.alc_pct": truth.ALCPct,
	}
	for key, w := range want {
		m, ok := p.Meters[key]
		if !ok {
			continue
		}
		got := m.Value(readMeter(t, tg, m))
		if math.Abs(got-w) > m.Resolution()+1e-9 {
			t.Errorf("%s: profile reads %.2f, emulator simulates %.2f", key, got, w)
		}
	}
	_ = tg.c.Set(0x1C, 0x00, 0x00)

	// Receive: S-meter on a strong signal, within the simulated fading.
	if m, ok := p.Meters["meter.signal_dbm"]; ok {
		_ = tg.c.Set(append([]byte{0x05}, EncodeFreq(7_185_000)...)...)
		_ = tg.c.Set(0x06, 0x00, 0x02)
		got := m.Value(readMeter(t, tg, m))
		w := radio.State().Meters.SignalDBm
		if math.Abs(got-w) > 8 {
			t.Errorf("meter.signal_dbm: profile reads %.1f dBm, emulator simulates about %.1f", got, w)
		}
	}
}

func TestRanges(t *testing.T) {
	p, tg := setup(t)
	for _, r := range p.Capabilities.RXRanges {
		t.Run(fmt.Sprintf("rx %d-%d", r.MinHz, r.MaxHz), func(t *testing.T) {
			tg.baseline(t)
			for _, c := range []struct {
				hz uint64
				ok bool
			}{{r.MinHz, true}, {r.MaxHz, true}, {r.MinHz - 1, false}, {r.MaxHz + 1, false}} {
				err := tg.c.Set(append([]byte{0x05}, EncodeFreq(c.hz)...)...)
				if (err == nil) != c.ok {
					t.Errorf("tune %d Hz: %v (profile says allowed=%v)", c.hz, err, c.ok)
				}
			}
		})
	}
	inTX := func(hz uint64) bool {
		for _, r := range p.Capabilities.TXRanges {
			if hz >= r.MinHz && hz <= r.MaxHz {
				return true
			}
		}
		return false
	}
	for _, r := range p.Capabilities.TXRanges {
		t.Run("tx "+r.Label, func(t *testing.T) {
			tg.needTX(t)
			tg.baseline(t)
			for _, hz := range []uint64{r.MinHz, r.MaxHz, r.MinHz - 1000, r.MaxHz + 1000} {
				if err := tg.c.Set(append([]byte{0x05}, EncodeFreq(hz)...)...); err != nil {
					t.Fatalf("tune %d: %v", hz, err)
				}
				err := tg.c.Set(0x1C, 0x00, 0x01)
				_ = tg.c.Set(0x1C, 0x00, 0x00)
				if want := inTX(hz); (err == nil) != want {
					t.Errorf("transmit on %d Hz: %v (profile says allowed=%v)", hz, err, want)
				}
			}
		})
	}
}

func TestTransceive(t *testing.T) {
	p, tg := setup(t)
	if tg.emu == nil {
		t.Skip("needs the emulator's front panel")
	}
	if !p.Civ.Transceive {
		t.Skip("profile does not expect transceive")
	}
	tg.baseline(t)
	// Talk first, so the port is attached before the radio announces.
	if _, err := tg.c.Read(0x03); err != nil {
		t.Fatal(err)
	}
	f := uint64(21_074_000)
	if changed, err := tg.emu.Radio().Panel(civ.PanelChange{FreqHz: &f}); err != nil || !changed {
		t.Fatal(err)
	}
	tg.emu.Announce(nil)
	select {
	case fr := <-tg.c.Announced:
		if fr.Payload[0] != 0x00 || !bytes.Equal(fr.Payload[1:], EncodeFreq(f)) {
			t.Fatalf("announcement %v", fr)
		}
	case <-time.After(time.Second):
		t.Fatal("no transceive announcement")
	}
}
