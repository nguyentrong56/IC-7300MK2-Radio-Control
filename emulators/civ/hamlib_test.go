//go:build linux

package civ

// Checks the emulator against Hamlib's rigctl, which is used with real
// IC-7300 radios: if rigctl can drive the emulator, the emulator speaks
// CI-V the way the radio does (at least as far as Hamlib knows it).
//
// Needs rigctl (Debian: libhamlib-utils). Skipped without it, unless
// HAMLIB_REQUIRED=1 (set in the Linux test container), where it fails.

import (
	"context"

	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestHamlibRigctl(t *testing.T) {
	rigctl, err := exec.LookPath("rigctl")
	if err != nil {
		if os.Getenv("HAMLIB_REQUIRED") == "1" {
			t.Fatal("rigctl not found and HAMLIB_REQUIRED=1")
		}
		t.Skip("rigctl not installed (Debian: libhamlib-utils)")
	}
	radio := NewRadio(Config{Address: 0xB6, Seed: 5, TuneDuration: 300 * time.Millisecond})
	srv := NewServer(radio, 5)
	port := filepath.Join(t.TempDir(), "ic7300")
	ready := make(chan struct{})
	go func() { _ = srv.ServePTY(port, func(string) { close(ready) }) }()
	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("virtual serial port not ready")
	}
	out, _ := exec.Command(rigctl, "--version").Output()
	t.Logf("%s", strings.TrimSpace(string(out)))

	// IC-7300 is Hamlib model 3073; its default CI-V address is the original
	// IC-7300's 0x94, so give the MK2's.
	run := func(t *testing.T, args ...string) []string {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		full := append([]string{"-m", "3073", "-r", port, "-s", "115200", "-c", "0xB6"}, args...)
		cmd := exec.CommandContext(ctx, rigctl, full...)
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		if err != nil || strings.Contains(strings.ToLower(stdout.String()+stderr.String()), "error") {
			frames := srv.Log.Recent(20)
			var trace []string
			for _, f := range frames {
				trace = append(trace, f.Dir+" "+f.Hex)
			}
			t.Fatalf("rigctl %s: %v\nstdout:\n%s\nstderr:\n%s\nlast frames:\n%s", strings.Join(args, " "), err, stdout.String(), stderr.String(), strings.Join(trace, "\n"))
		}
		var lines []string
		for _, l := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
			if l = strings.TrimSpace(l); l != "" {
				lines = append(lines, l)
			}
		}
		return lines
	}
	expect := func(t *testing.T, got []string, want ...string) {
		t.Helper()
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Fatalf("rigctl printed %q, want %q", got, want)
		}
	}
	number := func(t *testing.T, s string) float64 {
		t.Helper()
		v, err := strconv.ParseFloat(s, 64)
		if err != nil {
			t.Fatalf("%q is not a number", s)
		}
		return v
	}

	cases := []struct {
		name string
		test func(t *testing.T)
	}{
		{"read frequency and mode", func(t *testing.T) {
			expect(t, run(t, "f", "m"), "14200000", "USB", "2400")
		}},
		{"set frequency", func(t *testing.T) {
			expect(t, run(t, "F", "7074000", "f"), "7074000")
			if f := radio.State().Operating.FreqHz; f != 7_074_000 {
				t.Errorf("emulator on %d Hz", f)
			}
		}},
		{"set mode", func(t *testing.T) {
			expect(t, run(t, "M", "CW", "500", "m"), "CW", "500")
			s := radio.State()
			if s.Operating.Mode != "CW" || s.BandwidthHz != 500 {
				t.Errorf("emulator %+v, %d Hz", s.Operating, s.BandwidthHz)
			}
		}},
		{"set data mode", func(t *testing.T) {
			expect(t, run(t, "M", "PKTUSB", "0", "m"), "PKTUSB", "2400")
			if op := radio.State().Operating; op.Mode != "USB" || !op.Data {
				t.Errorf("emulator %+v", op)
			}
		}},
		{"RIT offset and switch", func(t *testing.T) {
			expect(t, run(t, "J", "-500", "j", "U", "RIT", "1", "u", "RIT"), "-500", "1")
			if s := radio.State(); s.RITOffsetHz != -500 || !s.RITOn {
				t.Errorf("emulator RIT %d on=%v", s.RITOffsetHz, s.RITOn)
			}
		}},
		{"RF power", func(t *testing.T) {
			lines := run(t, "L", "RFPOWER", "0.25", "l", "RFPOWER")
			if v := number(t, lines[0]); v < 0.24 || v > 0.26 {
				t.Errorf("RFPOWER %v", v)
			}
			if lv := radio.State().Levels["rf_power"]; lv < 63 || lv > 65 {
				t.Errorf("emulator level %d", lv)
			}
		}},
		{"preamp, attenuator, noise blanker", func(t *testing.T) {
			expect(t, run(t, "L", "PREAMP", "2", "l", "PREAMP", "L", "ATT", "20", "l", "ATT", "U", "NB", "1", "u", "NB"), "2", "20", "1")
			s := radio.State()
			if s.Functions["preamp"] != 2 || s.AttenDB != 20 || s.Functions["nb"] != 1 {
				t.Errorf("emulator preamp %d att %d nb %d", s.Functions["preamp"], s.AttenDB, s.Functions["nb"])
			}
		}},
		{"split", func(t *testing.T) {
			run(t, "S", "1", "VFOB", "I", "14080000")
			s := radio.State()
			if !s.Split || s.VFOB.FreqHz != 14_080_000 || s.TXFreqHz != 14_080_000 {
				t.Errorf("emulator split=%v B=%d tx=%d", s.Split, s.VFOB.FreqHz, s.TXFreqHz)
			}
			expect(t, run(t, "i"), "14080000")
		}},
		{"transmit and TX meters", func(t *testing.T) {
			lines := run(t, "M", "CW", "500", "L", "RFPOWER", "1", "T", "1", "t", "l", "RFPOWER_METER_WATTS", "l", "SWR", "T", "0", "t")
			if len(lines) != 4 || lines[0] != "1" || lines[3] != "0" {
				t.Fatalf("rigctl printed %q", lines)
			}
			if w := number(t, lines[1]); w < 90 || w > 101 {
				t.Errorf("Hamlib reads %v W at 100 %% CW", w)
			}
			if swr := number(t, lines[2]); swr < 1 || swr > 1.6 {
				t.Errorf("Hamlib reads SWR %v mid-band", swr)
			}
			if radio.State().Transmitting {
				t.Error("still transmitting")
			}
		}},
		{"refuses to transmit outside the bands", func(t *testing.T) {
			run(t, "F", "15000000")
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			out, _ := exec.CommandContext(ctx, rigctl, "-m", "3073", "-r", port, "-s", "115200", "-c", "0xB6", "T", "1").CombinedOutput()
			if radio.State().Transmitting {
				t.Fatalf("transmitting on 15 MHz (rigctl: %s)", out)
			}
		}},
		{"signal strength", func(t *testing.T) {
			lines := run(t, "F", "7185000", "M", "LSB", "0", "l", "STRENGTH")
			// Hamlib reports dB relative to S9; the station is well above S9.
			if v := number(t, lines[len(lines)-1]); v < 0 || v > 60 {
				t.Errorf("STRENGTH %v dB over S9", v)
			}
		}},
		{"antenna tuner", func(t *testing.T) {
			run(t, "F", "1990000", "U", "TUNER", "1", "G", "TUNE")
			s := radio.State()
			if !s.Tuner || !s.Tuning {
				t.Errorf("emulator tuner=%v tuning=%v", s.Tuner, s.Tuning)
			}
			time.Sleep(400 * time.Millisecond)
			if s := radio.State(); s.Tuning {
				t.Error("tuner did not finish")
			}
		}},
		{"VFO swap", func(t *testing.T) {
			run(t, "G", "XCHG")
			s := radio.State()
			if s.VFOA.FreqHz != 14_074_000 || s.VFOB.FreqHz != 14_200_000 {
				t.Errorf("emulator A=%d B=%d", s.VFOA.FreqHz, s.VFOB.FreqHz)
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			radio.Reset()
			start := time.Now()
			c.test(t)
			t.Logf("%.1fs", time.Since(start).Seconds())
		})
	}
}
