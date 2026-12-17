package civ

import (
	"bytes"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func newTestRadio() (*Radio, *fakeClock) {
	clk := &fakeClock{t: time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)}
	return NewRadio(Config{Seed: 7, Now: clk.Now, TuneDuration: 2 * time.Second}), clk
}

func cmd(t *testing.T, r *Radio, want []byte, p ...byte) Result {
	t.Helper()
	res := r.Handle(p)
	if want != nil && !bytes.Equal(res.Reply, want) {
		t.Fatalf("% X -> % X, want % X", p, res.Reply, want)
	}
	return res
}

func meterRaw(t *testing.T, r *Radio, sub byte) int {
	t.Helper()
	res := r.Handle([]byte{0x15, sub})
	if len(res.Reply) != 4 {
		t.Fatalf("meter %02X reply % X", sub, res.Reply)
	}
	v, ok := DecodeLevel(res.Reply[2:])
	if !ok {
		t.Fatalf("meter %02X reply % X not BCD", sub, res.Reply)
	}
	return v
}

func TestFrequencyAndMode(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_200_000)...), 0x03)
	if res := cmd(t, r, ok, append([]byte{0x05}, EncodeFreq(7_074_000)...)...); !res.Changed {
		t.Error("frequency change not announced")
	}
	cmd(t, r, append([]byte{0x03}, EncodeFreq(7_074_000)...), 0x03)
	cmd(t, r, ng, append([]byte{0x05}, EncodeFreq(80_000_000)...)...) // above RX coverage
	cmd(t, r, ng, 0x05, 0x00, 0x40)                                   // short
	cmd(t, r, ok, 0x06, byte(LSB), 0x02)
	cmd(t, r, []byte{0x04, 0x00, 0x02}, 0x04)
	cmd(t, r, ng, 0x06, 0x06) // mode 06 does not exist on this radio
	cmd(t, r, ng, 0x06, 0x01, 0x04)
	// 00 / 01 are the no-reply (transceive) forms.
	if res := r.Handle(append([]byte{0x00}, EncodeFreq(3_573_000)...)); res.Reply != nil || !res.Changed {
		t.Errorf("00 -> %+v", res)
	}
	cmd(t, r, append([]byte{0x03}, EncodeFreq(3_573_000)...), 0x03)
}

func TestDataModeAndSelectedVFO(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, []byte{0x1A, 0x06, 0x00, 0x00}, 0x1A, 0x06)
	cmd(t, r, ok, 0x1A, 0x06, 0x01, 0x01)
	cmd(t, r, []byte{0x1A, 0x06, 0x01, 0x01}, 0x1A, 0x06)
	cmd(t, r, ng, 0x1A, 0x06, 0x01) // needs the filter byte too
	cmd(t, r, []byte{0x26, 0x00, 0x01, 0x01, 0x01}, 0x26, 0x00)
	cmd(t, r, ok, 0x06, byte(CW))
	cmd(t, r, ng, 0x1A, 0x06, 0x01, 0x01) // no data mode on CW
	cmd(t, r, []byte{0x26, 0x00, 0x03, 0x00, 0x01}, 0x26, 0x00)
	// Unselected VFO (B) frequency
	cmd(t, r, append([]byte{0x25, 0x01}, EncodeFreq(14_074_000)...), 0x25, 0x01)
	cmd(t, r, ok, append([]byte{0x25, 0x01}, EncodeFreq(14_080_000)...)...)
	cmd(t, r, ok, 0x07, 0x01)
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_080_000)...), 0x03)
}

func TestVFOAndMemory(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, ok, 0x07, 0xB0) // swap: A is now 14.074
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_074_000)...), 0x03)
	cmd(t, r, ok, 0x07, 0xA0) // B = A
	cmd(t, r, append([]byte{0x25, 0x01}, EncodeFreq(14_074_000)...), 0x25, 0x01)
	cmd(t, r, ng, 0x07, 0xD0)       // no sub receiver
	cmd(t, r, ok, 0x08, 0x00, 0x02) // selects channel 2, still in VFO mode
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_074_000)...), 0x03)
	cmd(t, r, ok, 0x08) // memory mode: channel 2
	cmd(t, r, append([]byte{0x03}, EncodeFreq(7_074_000)...), 0x03)
	cmd(t, r, ok, 0x08, 0x00, 0x03) // in memory mode, selecting switches channel
	cmd(t, r, []byte{0x04, byte(LSB), 0x02}, 0x04)
	cmd(t, r, ng, 0x08, 0x01, 0x00) // channel 100 does not exist
	cmd(t, r, ng, 0x08, 0x00, 0x00)
	cmd(t, r, ok, 0x07) // back to VFO
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_074_000)...), 0x03)
	// Write blank channel 42 from the VFO, then recall it.
	cmd(t, r, ok, 0x08, 0x00, 0x42)
	cmd(t, r, ok, 0x09)
	cmd(t, r, ok, append([]byte{0x05}, EncodeFreq(14_100_000)...)...)
	cmd(t, r, ok, 0x08)
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_074_000)...), 0x03)
}

func TestLevelsFunctionsRIT(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, []byte{0x14, 0x0A, 0x01, 0x28}, 0x14, 0x0A)
	cmd(t, r, ok, 0x14, 0x0A, 0x02, 0x55)
	cmd(t, r, ng, 0x14, 0x0A, 0x02, 0x56)
	cmd(t, r, ng, 0x14, 0x7F)
	cmd(t, r, ok, 0x16, 0x12, 0x03)
	cmd(t, r, ng, 0x16, 0x12, 0x00) // AGC 0 is not valid
	cmd(t, r, ng, 0x16, 0x02, 0x03) // no AMP3
	cmd(t, r, ok, 0x11, 0x20)
	cmd(t, r, ng, 0x11, 0x10)
	cmd(t, r, []byte{0x11, 0x20}, 0x11)
	// RIT -1234 Hz: 2 BCD bytes least significant first, then the sign.
	cmd(t, r, ok, 0x21, 0x00, 0x34, 0x12, 0x01)
	cmd(t, r, []byte{0x21, 0x00, 0x34, 0x12, 0x01}, 0x21, 0x00)
	cmd(t, r, ok, 0x21, 0x02, 0x01)
	if s := r.State(); s.RITOffsetHz != -1234 || !s.XITOn || s.TXFreqHz != 14_200_000-1234 {
		t.Errorf("state %+v", s)
	}
	cmd(t, r, []byte{0x19, 0x00, 0xB6}, 0x19, 0x00)
	cmd(t, r, ng, 0x99)
}

func TestTransmitAndMeters(t *testing.T) {
	r, clk := newTestRadio()
	// 14.200 USB, 100 % power, CW so the output is steady.
	cmd(t, r, ok, 0x06, byte(CW))
	cmd(t, r, ok, 0x14, 0x0A, 0x02, 0x55)
	cmd(t, r, ok, 0x1C, 0x00, 0x01)
	cmd(t, r, []byte{0x1C, 0x00, 0x01}, 0x1C, 0x00)
	if po := meterRaw(t, r, 0x11); po < 205 || po > 215 {
		t.Errorf("Po raw %d at 100 W, want about 213", po)
	}
	if swr := meterRaw(t, r, 0x12); swr > 48 {
		t.Errorf("SWR raw %d mid-band, want below 1.5 (48)", swr)
	}
	// Moving off the TX bands while keyed is refused.
	cmd(t, r, ng, append([]byte{0x05}, EncodeFreq(15_000_000)...)...)
	cmd(t, r, ok, 0x1C, 0x00, 0x00)
	if po := meterRaw(t, r, 0x11); po != 0 {
		t.Errorf("Po raw %d on receive", po)
	}
	// AM is limited to 25 W.
	cmd(t, r, ok, 0x06, byte(AM))
	cmd(t, r, ok, 0x1C, 0x00, 0x01)
	if w := r.State().Meters.PoW; w > 25 {
		t.Errorf("AM power %.0f W", w)
	}
	cmd(t, r, ok, 0x1C, 0x00, 0x00)
	// No transmit outside the bands.
	cmd(t, r, ok, append([]byte{0x05}, EncodeFreq(15_000_000)...)...)
	cmd(t, r, ng, 0x1C, 0x00, 0x01)
	// Split: TX goes to VFO B, so it is checked instead.
	cmd(t, r, ok, 0x0F, 0x01)
	cmd(t, r, ok, 0x1C, 0x00, 0x01)
	cmd(t, r, ok, 0x1C, 0x00, 0x00)

	// Tune on 160 m: high SWR until the tuner has run.
	cmd(t, r, ok, 0x0F, 0x00)
	cmd(t, r, ok, append([]byte{0x05}, EncodeFreq(1_990_000)...)...)
	cmd(t, r, ok, 0x06, byte(CW))
	cmd(t, r, ok, 0x1C, 0x00, 0x01)
	if swr := r.State().Meters.SWR; swr < 3 {
		t.Errorf("SWR %.2f at the 160 m band edge before tuning", swr)
	}
	cmd(t, r, ng, 0x1C, 0x01, 0x02) // cannot tune while keyed
	cmd(t, r, ok, 0x1C, 0x00, 0x00)
	cmd(t, r, ok, 0x1C, 0x01, 0x02)
	cmd(t, r, []byte{0x1C, 0x01, 0x02}, 0x1C, 0x01)
	cmd(t, r, []byte{0x1C, 0x00, 0x01}, 0x1C, 0x00) // tuning transmits a carrier
	clk.Advance(2100 * time.Millisecond)
	cmd(t, r, []byte{0x1C, 0x01, 0x01}, 0x1C, 0x01)
	cmd(t, r, ok, 0x1C, 0x00, 0x01)
	if swr := r.State().Meters.SWR; swr > 1.3 {
		t.Errorf("SWR %.2f after tuning", swr)
	}
	// Forced fault
	r.SetFaults(Faults{SWR: 9.9, SupplyV: 11})
	if raw := meterRaw(t, r, 0x12); raw != 255 {
		t.Errorf("SWR raw %d with a 9.9 fault", raw)
	}
	if v := r.State().Meters.VdV; v != 11 {
		t.Errorf("Vd %.1f", v)
	}
}

func TestSignalMeter(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, ok, append([]byte{0x05}, EncodeFreq(7_185_000)...)...) // a strong voice station
	cmd(t, r, ok, 0x06, byte(LSB))
	strong := meterRaw(t, r, 0x02)
	cmd(t, r, ok, append([]byte{0x05}, EncodeFreq(28_500_000)...)...) // quiet
	quiet := meterRaw(t, r, 0x02)
	if strong < 120 || quiet > 60 || strong <= quiet {
		t.Errorf("S-meter raw strong %d quiet %d", strong, quiet)
	}
	cmd(t, r, ok, 0x14, 0x03, 0x02, 0x55) // squelch fully closed
	cmd(t, r, []byte{0x15, 0x01, 0x00}, 0x15, 0x01)
}

func TestPower(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, ok, 0x18, 0x00)
	if res := r.Handle([]byte{0x03}); res.Reply != nil {
		t.Errorf("answered % X while off", res.Reply)
	}
	cmd(t, r, ok, 0x18, 0x01)
	cmd(t, r, append([]byte{0x03}, EncodeFreq(14_200_000)...), 0x03)
}

func TestFilterWidth(t *testing.T) {
	r, _ := newTestRadio()
	cmd(t, r, []byte{0x1A, 0x03, 0x28}, 0x1A, 0x03) // FIL2: index 28 = 2400 Hz
	if bw := r.State().BandwidthHz; bw != 2400 {
		t.Errorf("bandwidth %d", bw)
	}
	cmd(t, r, ok, 0x1A, 0x03, 0x05)
	if bw := r.State().BandwidthHz; bw != 300 {
		t.Errorf("bandwidth %d", bw)
	}
	cmd(t, r, ng, 0x1A, 0x03, 0x41)
	cmd(t, r, ok, 0x06, byte(FM))
	cmd(t, r, ng, 0x1A, 0x03)
}

func TestPanel(t *testing.T) {
	r, _ := newTestRadio()
	f := uint64(21_074_000)
	mode := "rtty"
	changed, err := r.Panel(PanelChange{FreqHz: &f, Mode: &mode})
	if err != nil || !changed {
		t.Fatalf("Panel: %v %v", changed, err)
	}
	cmd(t, r, []byte{0x04, 0x04, 0x02}, 0x04)
	bad := uint64(90_000_000)
	if _, err := r.Panel(PanelChange{FreqHz: &bad}); err == nil {
		t.Error("accepted 90 MHz")
	}
	ptt := true
	off := uint64(15_000_000)
	if _, err := r.Panel(PanelChange{FreqHz: &off, PTT: &ptt}); err == nil {
		t.Error("keyed outside the bands")
	}
}
