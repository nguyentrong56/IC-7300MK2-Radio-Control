package civ

import (
	"math"
	"math/rand"
	"strings"
	"sync"
	"time"
)

// Mode is an Icom CI-V operating mode code.
type Mode byte

// Modes the IC-7300MK2 has.
const (
	LSB   Mode = 0x00
	USB   Mode = 0x01
	AM    Mode = 0x02
	CW    Mode = 0x03
	RTTY  Mode = 0x04
	FM    Mode = 0x05
	CWR   Mode = 0x07
	RTTYR Mode = 0x08
)

var modeNames = map[Mode]string{LSB: "LSB", USB: "USB", AM: "AM", CW: "CW", RTTY: "RTTY", FM: "FM", CWR: "CW-R", RTTYR: "RTTY-R"}

func (m Mode) String() string {
	if s, ok := modeNames[m]; ok {
		return s
	}
	return "?"
}

// ModeByName finds a mode from its name ("USB", "CW-R", "cw_r").
func ModeByName(name string) (Mode, bool) {
	for m, n := range modeNames {
		if strings.EqualFold(n, name) || strings.EqualFold(n, strings.ReplaceAll(name, "_", "-")) {
			return m, true
		}
	}
	return 0, false
}

// VFO is one frequency/mode memory: a VFO, or a memory channel.
type VFO struct {
	Freq   uint64
	Mode   Mode
	Filter byte // 1..3
	Data   bool // USB-D, LSB-D, ...
}

// Range is a frequency range in hertz.
type Range struct {
	Min, Max uint64
	Label    string
}

// RX coverage and TX bands of the USA version of the radio.
var (
	RXRange  = Range{30_000, 74_800_000, ""}
	TXRanges = []Range{
		{1_800_000, 2_000_000, "160 m"},
		{3_500_000, 4_000_000, "80 m"},
		{5_330_500, 5_406_500, "60 m"},
		{7_000_000, 7_300_000, "40 m"},
		{10_100_000, 10_150_000, "30 m"},
		{14_000_000, 14_350_000, "20 m"},
		{18_068_000, 18_168_000, "17 m"},
		{21_000_000, 21_450_000, "15 m"},
		{24_890_000, 24_990_000, "12 m"},
		{28_000_000, 29_700_000, "10 m"},
		{50_000_000, 54_000_000, "6 m"},
	}
)

// TXBand returns the TX band containing hz, if any.
func TXBand(hz uint64) (Range, bool) {
	for _, r := range TXRanges {
		if hz >= r.Min && hz <= r.Max {
			return r, true
		}
	}
	return Range{}, false
}

// Config sets up a Radio.
type Config struct {
	// Address is the radio's CI-V address (IC-7300MK2 default 0xB6; the original IC-7300 uses 0x94).
	Address byte
	// Seed for the simulated band noise and fading.
	Seed int64
	// Now is the clock; tests replace it.
	Now func() time.Time
	// TuneDuration is how long the antenna tuner takes.
	TuneDuration time.Duration
}

// Radio is the simulated transceiver. All methods are safe for concurrent use.
type Radio struct {
	mu  sync.Mutex
	cfg Config
	rng *rand.Rand

	powered  bool
	vfo      [2]VFO
	active   int // 0 = VFO A, 1 = VFO B
	memMode  bool
	memCh    int
	memWork  VFO // what the radio shows in memory mode
	memories map[int]VFO

	split   bool
	ritHz   int
	ritOn   bool
	xitOn   bool
	levels  map[byte]int  // 14 xx, 0..255
	funcs   map[byte]byte // 16 xx
	atten   byte          // 0x00 or 0x20
	agcTC   int           // 1A 04, 0..13
	step    byte          // 10 xx
	widths  map[widthKey]int
	ptt     bool
	tuner   bool
	tuning  bool
	tuneAt  time.Time
	tunedHz uint64
	tones   map[byte][]byte
	menu    map[uint16][]byte // 1A 05 xx xx

	paTemp   float64
	lastPhys time.Time
	phase    float64
	faults   Faults
}

type widthKey struct {
	class  byte // 0 = SSB/CW/RTTY, 1 = AM
	filter byte
}

// levelDefaults: 14 xx level commands the radio accepts, with power-on values.
var levelDefaults = map[byte]int{
	0x01: 90,  // AF
	0x02: 255, // RF gain
	0x03: 0,   // squelch
	0x06: 102, // NR level
	0x07: 128, // PBT inner
	0x08: 128, // PBT outer
	0x09: 128, // CW pitch
	0x0A: 128, // RF power (50 %)
	0x0B: 128, // mic gain
	0x0C: 102, // key speed
	0x0D: 128, // notch position
	0x0E: 76,  // compressor level
	0x0F: 128, // break-in delay
	0x12: 128, // NB level
	0x15: 128, // monitor gain
	0x16: 128, // VOX gain
	0x17: 128, // anti-VOX gain
	0x19: 128, // LCD brightness
}

// funcMax: 16 xx function commands the radio accepts, with the largest valid value.
var funcMax = map[byte]byte{
	0x02: 2, // preamp: off, AMP1, AMP2
	0x12: 3, // AGC: 1 fast, 2 mid, 3 slow (0 is not valid)
	0x22: 1, // noise blanker
	0x40: 1, // noise reduction
	0x41: 1, // auto notch
	0x42: 1, // repeater tone
	0x43: 1, // tone squelch
	0x44: 1, // speech compressor
	0x45: 1, // monitor
	0x46: 1, // VOX
	0x47: 2, // break-in: off, semi, full
	0x48: 1, // manual notch
	0x4F: 1, // twin peak filter
	0x50: 1, // dial lock
	0x56: 1, // DSP filter shape
	0x57: 2, // manual notch width
	0x58: 2, // SSB TX bandwidth
}

// NewRadio returns a radio in its power-on state.
func NewRadio(cfg Config) *Radio {
	if cfg.Address == 0 {
		cfg.Address = 0xB6
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.TuneDuration == 0 {
		cfg.TuneDuration = 2500 * time.Millisecond
	}
	r := &Radio{cfg: cfg}
	r.reset()
	return r
}

// Address is the radio's CI-V address.
func (r *Radio) Address() byte { return r.cfg.Address }

// Reset restores the power-on state and clears faults.
func (r *Radio) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.reset()
}

func (r *Radio) reset() {
	r.rng = rand.New(rand.NewSource(r.cfg.Seed))
	r.powered = true
	r.vfo = [2]VFO{{14_200_000, USB, 2, false}, {14_074_000, USB, 1, true}}
	r.active = 0
	r.memMode = false
	r.memCh = 1
	r.memories = map[int]VFO{
		1: {14_074_000, USB, 1, true},
		2: {7_074_000, USB, 1, true},
		3: {7_185_000, LSB, 2, false},
		4: {10_000_000, AM, 1, false},
		5: {14_025_000, CW, 1, false},
	}
	r.split, r.ritOn, r.xitOn, r.ritHz = false, false, false, 0
	r.levels = map[byte]int{}
	for k, v := range levelDefaults {
		r.levels[k] = v
	}
	r.funcs = map[byte]byte{0x02: 1, 0x12: 2}
	for k := range funcMax {
		if _, ok := r.funcs[k]; !ok {
			r.funcs[k] = 0
		}
	}
	r.atten, r.agcTC, r.step = 0, 6, 0
	// Filter width indexes: FIL1 3.0 kHz, FIL2 2.4 kHz, FIL3 1.8 kHz (SSB); AM 9/6/3 kHz.
	r.widths = map[widthKey]int{{0, 1}: 34, {0, 2}: 28, {0, 3}: 22, {1, 1}: 44, {1, 2}: 29, {1, 3}: 14}
	r.ptt, r.tuner, r.tuning, r.tunedHz = false, false, false, 0
	r.tones = map[byte][]byte{0x00: {0x00, 0x88, 0x05}, 0x01: {0x00, 0x88, 0x05}}
	r.menu = map[uint16][]byte{}
	r.paTemp = 31
	r.lastPhys = r.cfg.Now()
	r.faults = Faults{}
}

// cur is the frequency/mode the radio is operating on.
func (r *Radio) cur() *VFO {
	if r.memMode {
		return &r.memWork
	}
	return &r.vfo[r.active]
}

func (r *Radio) other() *VFO { return &r.vfo[1-r.active] }

// txFreq is where the radio would transmit: the other VFO when split is on, plus XIT.
func (r *Radio) txFreq() uint64 {
	f := r.cur().Freq
	if r.split {
		f = r.other().Freq
	}
	if r.xitOn {
		f = uint64(int64(f) + int64(r.ritHz))
	}
	return f
}

func (r *Radio) transmitting() bool { return r.ptt || r.tuning }

// advance brings time-dependent state up to date: tuner progress, PA temperature.
func (r *Radio) advance() {
	now := r.cfg.Now()
	if r.tuning && !now.Before(r.tuneAt.Add(r.cfg.TuneDuration)) {
		r.tuning = false
		r.tuner = true
		r.tunedHz = r.txFreq()
	}
	dt := now.Sub(r.lastPhys).Seconds()
	if dt > 0 {
		if r.transmitting() {
			r.paTemp += r.poWatts() * 0.02 * dt
		}
		r.paTemp += (30 - r.paTemp) * (1 - math.Pow(0.95, dt))
		r.phase += dt * 5
		r.lastPhys = now
	}
}
