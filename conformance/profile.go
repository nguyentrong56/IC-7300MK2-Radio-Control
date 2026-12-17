// Package conformance checks a CI-V driver profile against a radio: the
// emulator by default, or a real radio through a serial-to-TCP bridge.
//
// It reads the profile the way the icom-civ driver will, sends each command
// with the profile's encoding and checks the radio's answer. A failure means
// the profile, the emulator or the radio disagree: find out which against
// Icom's CI-V Reference Guide, or with Hamlib, before fixing either.
package conformance

import (
	"encoding/hex"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// Profile is the part of a driver profile (drivers/profiles/...) that the suite uses.
type Profile struct {
	ProfileID string `yaml:"profile_id"`
	Civ       struct {
		DefaultAddress    int  `yaml:"default_address"`
		ControllerAddress int  `yaml:"controller_address"`
		Transceive        bool `yaml:"transceive"`
		Identify          struct {
			Cmd string `yaml:"cmd"`
		} `yaml:"identify"`
	} `yaml:"civ"`
	Params       map[string]Param  `yaml:"params"`
	Actions      map[string]Action `yaml:"actions"`
	Meters       map[string]Meter  `yaml:"meters"`
	Capabilities struct {
		RXRanges       []Range `yaml:"rx_ranges_hz"`
		TXRanges       []Range `yaml:"tx_ranges_hz"`
		MemoryChannels struct {
			First int `yaml:"first"`
			Last  int `yaml:"last"`
		} `yaml:"memory_channels"`
	} `yaml:"capabilities"`
}

// Param maps a catalog key to CI-V read and write commands.
type Param struct {
	Read     string         `yaml:"read"`
	Write    string         `yaml:"write"`
	Encode   string         `yaml:"encode"`
	Codes    map[string]int `yaml:"codes"`
	Scale    []float64      `yaml:"scale"`
	Readback string         `yaml:"readback"`
	Part     string         `yaml:"part"`
	// Commands sent after a successful write.
	AfterWrite []string `yaml:"after_write"`
	Verify     bool     `yaml:"verify"`
}

// Action is a command with no value to read back.
type Action struct {
	Cmd             string `yaml:"cmd"`
	Data            string `yaml:"data"`
	PreambleFECount int    `yaml:"preamble_fe_count"`
	BusyUntil       *struct {
		Read string `yaml:"read"`
		Not  string `yaml:"not"`
	} `yaml:"busy_until"`
	TimeoutMs int `yaml:"timeout_ms"`
	Sequence  []struct {
		Cmd    string `yaml:"cmd"`
		Arg    string `yaml:"arg"`
		Encode string `yaml:"encode"`
	} `yaml:"sequence"`
	Verify bool `yaml:"verify"`
}

// Meter is a 15 xx reading with its calibration.
type Meter struct {
	Cmd         string       `yaml:"cmd"`
	Calibration [][2]float64 `yaml:"calibration"`
	Verify      bool         `yaml:"verify"`
}

// Range is a frequency range.
type Range struct {
	MinHz uint64 `yaml:"min_hz"`
	MaxHz uint64 `yaml:"max_hz"`
	Label string `yaml:"label"`
}

// Load reads a profile file.
func Load(path string) (*Profile, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var p Profile
	if err := yaml.Unmarshal(b, &p); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &p, nil
}

// Bytes parses a profile command string such as "1C 01".
func Bytes(s string) []byte {
	b, err := hex.DecodeString(strings.ReplaceAll(s, " ", ""))
	if err != nil {
		panic(fmt.Sprintf("bad command %q in profile: %v", s, err))
	}
	return b
}

// Value is the physical value of a meter reading, by the profile's calibration.
func (m Meter) Value(raw int) float64 {
	pts := m.Calibration
	r := float64(raw)
	if r <= pts[0][0] {
		return pts[0][1]
	}
	for i := 1; i < len(pts); i++ {
		a, b := pts[i-1], pts[i]
		if r <= b[0] {
			return a[1] + (r-a[0])/(b[0]-a[0])*(b[1]-a[1])
		}
	}
	return pts[len(pts)-1][1]
}

// Resolution is the largest change in value between two adjacent raw readings.
func (m Meter) Resolution() float64 {
	worst := 0.0
	for i := 1; i < len(m.Calibration); i++ {
		a, b := m.Calibration[i-1], m.Calibration[i]
		worst = math.Max(worst, math.Abs((b[1]-a[1])/(b[0]-a[0])))
	}
	return worst
}

// ---------------------------------------------------------------- encodings
// These follow the comments at the top of the profile. The icom-civ driver
// implements the same list in C (Milestone 3).

func bcdByte(n int) byte { return byte((n/10)<<4 | n%10) }

// EncodeBCD writes n as nbytes of BCD, most significant byte first.
func EncodeBCD(n, nbytes int) []byte {
	out := make([]byte, nbytes)
	for i := nbytes - 1; i >= 0; i-- {
		out[i] = bcdByte(n % 100)
		n /= 100
	}
	return out
}

// EncodeFreq writes a 5-byte BCD frequency, least significant byte first.
func EncodeFreq(hz uint64) []byte {
	out := make([]byte, 5)
	for i := range out {
		out[i] = bcdByte(int(hz % 100))
		hz /= 100
	}
	return out
}

// EncodeRITOffset follows the profile's rit_offset: 2 BCD bytes, least
// significant first, then the sign (00 +, 01 -).
func EncodeRITOffset(hz int) []byte {
	sign := byte(0)
	if hz < 0 {
		sign, hz = 1, -hz
	}
	return []byte{bcdByte(hz % 100), bcdByte(hz / 100 % 100), sign}
}

// TestValues returns two or more encoded values to write for a param,
// each different from the one before.
func TestValues(key string, p Param) ([][]byte, error) {
	switch p.Encode {
	case "freq_bcd5":
		return [][]byte{EncodeFreq(7_074_000), EncodeFreq(14_250_000)}, nil
	case "onoff":
		return [][]byte{{0x01}, {0x00}}, nil
	case "data_filter":
		return [][]byte{{0x01, 0x01}, {0x01, 0x03}, {0x00, 0x00}}, nil
	case "level_0_255":
		return [][]byte{EncodeBCD(0, 2), EncodeBCD(128, 2), EncodeBCD(255, 2)}, nil
	case "rit_offset":
		return [][]byte{EncodeRITOffset(-1234), EncodeRITOffset(250)}, nil
	case "bcd2":
		return [][]byte{EncodeBCD(2, 2), EncodeBCD(1, 2)}, nil
	case "filter_width_index":
		// Index into the radio's width table, one BCD byte. The profile does not
		// yet say how an index maps to hertz.
		return [][]byte{{0x10}, {0x28}}, nil
	case "code", "mode_filter":
		if len(p.Codes) == 0 {
			return nil, fmt.Errorf("%s: encoding %s needs codes", key, p.Encode)
		}
		var out [][]byte
		for _, name := range sortedKeys(p.Codes) {
			out = append(out, []byte{byte(p.Codes[name])})
		}
		return out, nil
	}
	return nil, fmt.Errorf("%s: unknown encoding %q", key, p.Encode)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
