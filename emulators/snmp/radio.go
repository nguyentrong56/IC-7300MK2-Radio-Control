// Package snmp emulates "radio B": a fictional HF transceiver managed over
// SNMPv2c. No amateur HF radio speaks SNMP; this one exists to prove that a
// radio on a completely different protocol is added with a profile, using
// the generic snmp-generic driver, and nothing else.
//
// Its MIB lives under the enterprise number 32473, which RFC 5612 reserves
// for documentation and examples, so it can never collide with a real
// product. The MIB is described in MIB.md next to this file.
package snmp

import (
	"math"
	"math/rand"
	"sync"
	"time"
)

// Modes, as the MIB numbers them.
const (
	ModeLSB = 1
	ModeUSB = 2
	ModeCW  = 3
	ModeAM  = 4
	ModeFM  = 5
	ModeFSK = 6
)

var modeNames = map[int]string{ModeLSB: "LSB", ModeUSB: "USB", ModeCW: "CW", ModeAM: "AM", ModeFM: "FM", ModeFSK: "FSK"}

// AGC settings.
const (
	AGCOff  = 1
	AGCFast = 2
	AGCSlow = 3
)

// Tuner states.
const (
	TunerIdle   = 1
	TunerTuning = 2
	TunerFailed = 3
)

// Range is a frequency range in hertz.
type Range struct {
	Min, Max uint64
	Label    string
}

// Coverage: general coverage receive 1.6-30 MHz; transmit on the HF
// amateur bands (a commercial radio would list its licensed channels).
var (
	RXRange  = Range{1_600_000, 30_000_000, ""}
	TXRanges = []Range{
		{1_800_000, 2_000_000, "160 m"},
		{3_500_000, 4_000_000, "80 m"},
		{7_000_000, 7_300_000, "40 m"},
		{10_100_000, 10_150_000, "30 m"},
		{14_000_000, 14_350_000, "20 m"},
		{18_068_000, 18_168_000, "17 m"},
		{21_000_000, 21_450_000, "15 m"},
		{24_890_000, 24_990_000, "12 m"},
		{28_000_000, 29_700_000, "10 m"},
	}
)

func inTX(hz uint64) bool {
	for _, r := range TXRanges {
		if hz >= r.Min && hz <= r.Max {
			return true
		}
	}
	return false
}

// Limits of the settings.
const (
	MinPowerDW     = 10   // 1.0 W, in tenths
	MaxPowerDW     = 1250 // 125.0 W
	MinBandwidthHz = 300
	MaxBandwidthHz = 3000
	PAOverTempC    = 80.0
	TXTimeout      = 3 * time.Minute // the radio's own transmit time-out
)

// Settings is everything an operator can change. SET requests work on a
// copy and only replace the radio's settings when every value is valid,
// so a SET is all or nothing, as RFC 3416 requires.
type Settings struct {
	RXHz, TXHz  uint64
	Split       bool
	Mode        int
	BandwidthHz int
	AFGain      int // percent
	RFGain      int
	Squelch     int
	AGC         int
	Preamp      bool
	AttenDB     int // 0 or 12
	NB, NR      bool
	PowerDW     int // tenths of a watt
	MicGain     int
	Tuner       bool
	PTT         bool
	// Commands: writing 1 starts them; they read back as 0.
	TuneCmd, SwapCmd int
}

func defaults() Settings {
	return Settings{
		RXHz: 14_200_000, TXHz: 14_200_000, Mode: ModeUSB, BandwidthHz: 2400,
		AFGain: 40, RFGain: 100, Squelch: 0, AGC: AGCSlow, PowerDW: 1000, MicGain: 50,
	}
}

// Faults make the radio or its link misbehave. Zero values mean no fault.
type Faults struct {
	// Offline: the agent ignores every request (cable pulled, radio off).
	Offline bool `json:"offline"`
	// DropRate: fraction of requests that get no answer.
	DropRate float64 `json:"drop_rate"`
	// GenErrRate: fraction of SET requests answered genErr and not executed.
	GenErrRate float64 `json:"gen_err_rate"`
	// DelayMs and JitterMs: extra reply latency.
	DelayMs  int `json:"delay_ms"`
	JitterMs int `json:"jitter_ms"`
	// SWR > 0 forces the antenna SWR.
	SWR float64 `json:"swr"`
	// SupplyV > 0 forces the supply voltage.
	SupplyV float64 `json:"supply_v"`
	// PATempC > 0 forces the power amplifier temperature.
	PATempC float64 `json:"pa_temp_c"`
	// TuneFails makes the next tune attempts fail.
	TuneFails bool `json:"tune_fails"`
}

// Config sets up a radio.
type Config struct {
	Seed         int64
	TuneDuration time.Duration // default 2 s
	// Now replaces the clock in tests.
	Now func() time.Time
}

// Radio is the emulated radio: settings, physics and faults.
type Radio struct {
	mu     sync.Mutex
	cfg    Config
	rng    *rand.Rand
	s      Settings
	faults Faults
	booted time.Time

	last       time.Time // physics integrated up to here
	paTempC    float64
	keyedAt    time.Time // zero when not keyed
	tunedHz    uint64    // tuner matched for this frequency (0: never tuned)
	tuneUntil  time.Time
	tuneState  int
	timedOut   bool // the transmit time-out unkeyed the radio
	changes    uint64
	onChange   []func()
}

// NewRadio makes a radio in its power-on state.
func NewRadio(cfg Config) *Radio {
	if cfg.TuneDuration == 0 {
		cfg.TuneDuration = 2 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	r := &Radio{cfg: cfg, rng: rand.New(rand.NewSource(cfg.Seed))}
	r.reset()
	return r
}

func (r *Radio) reset() {
	now := r.cfg.Now()
	r.s = defaults()
	r.faults = Faults{}
	r.booted, r.last = now, now
	r.paTempC = 30
	r.keyedAt = time.Time{}
	r.tunedHz, r.tuneUntil, r.tuneState, r.timedOut = 0, time.Time{}, TunerIdle, false
}

// Reset returns the radio to its power-on state with no faults.
func (r *Radio) Reset() {
	r.mu.Lock()
	r.reset()
	r.mu.Unlock()
	r.notify()
}

// OnChange registers a function called after any setting changes.
func (r *Radio) OnChange(f func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.onChange = append(r.onChange, f)
}

func (r *Radio) notify() {
	r.mu.Lock()
	fs := append([]func(){}, r.onChange...)
	r.mu.Unlock()
	for _, f := range fs {
		f()
	}
}

// Faults returns the current faults.
func (r *Radio) Faults() Faults {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.faults
}

// SetFaults replaces the faults.
func (r *Radio) SetFaults(f Faults) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.faults = f
}

// Uptime is the time since power-on.
func (r *Radio) Uptime() time.Duration {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cfg.Now().Sub(r.booted)
}

// txHz is where the radio transmits.
func (s *Settings) txHz() uint64 {
	if s.Split {
		return s.TXHz
	}
	return s.RXHz
}

// advance integrates the physics up to now. Call with mu held.
func (r *Radio) advance() {
	now := r.cfg.Now()
	dt := now.Sub(r.last).Seconds()
	if dt < 0 {
		dt = 0
	}
	r.last = now
	if r.tuneState == TunerTuning && !now.Before(r.tuneUntil) {
		if r.faults.TuneFails {
			r.tuneState = TunerFailed
		} else {
			r.tuneState = TunerIdle
			r.tunedHz = r.s.txHz()
		}
	}
	if r.s.PTT && !r.keyedAt.IsZero() && now.Sub(r.keyedAt) >= TXTimeout {
		r.s.PTT, r.keyedAt, r.timedOut = false, time.Time{}, true
		r.changes++
	}
	// The PA heats toward a temperature set by the power it delivers and
	// cools toward ambient, with a 40 s time constant.
	target := 30.0
	if r.transmitting() {
		target += 0.55 * r.forwardW()
	}
	k := 1 - math.Exp(-dt/40)
	r.paTempC += (target - r.paTempC) * k
}

func (r *Radio) transmitting() bool {
	return r.s.PTT || r.tuneState == TunerTuning
}

// swr of the antenna system at the transmit frequency.
func (r *Radio) swr() float64 {
	if r.faults.SWR > 0 {
		return r.faults.SWR
	}
	hz := float64(r.s.txHz())
	if r.s.Tuner && r.tunedHz != 0 && math.Abs(hz-float64(r.tunedHz)) < 50_000 {
		return 1.1
	}
	// A dipole resonant at 14.15 MHz: the SWR climbs away from it.
	off := math.Abs(hz-14_150_000) / 14_150_000
	return math.Min(9.9, 1.2+off*40)
}

func (r *Radio) forwardW() float64 {
	switch {
	case r.tuneState == TunerTuning:
		return 10
	case !r.s.PTT:
		return 0
	}
	w := float64(r.s.PowerDW) / 10
	if r.s.Mode == ModeAM {
		w = math.Min(w, 30) // carrier power is limited in AM
	}
	// The PA folds back power into a bad match.
	if s := r.swr(); s > 2.5 {
		w *= 2.5 / s
	}
	return w
}

// Meters is what the radio measures.
type Meters struct {
	SignalDBm  float64 `json:"signal_dbm"`
	ForwardW   float64 `json:"forward_w"`
	ReflectedW float64 `json:"reflected_w"`
	SWR        float64 `json:"swr"`
	SupplyV    float64 `json:"supply_v"`
	CurrentA   float64 `json:"current_a"`
	PATempC    float64 `json:"pa_temp_c"`
}

func (r *Radio) meters() Meters {
	m := Meters{SWR: 1, PATempC: r.paTempC}
	if r.faults.PATempC > 0 {
		m.PATempC = r.faults.PATempC
	}
	if r.transmitting() {
		m.ForwardW = r.forwardW()
		m.SWR = r.swr()
		g := (m.SWR - 1) / (m.SWR + 1)
		m.ReflectedW = m.ForwardW * g * g
		m.SignalDBm = -127
	} else {
		// Band noise plus a little wobble; the RF gain and attenuator lower it.
		base := -100.0
		if r.s.RXHz < 10_000_000 {
			base = -90
		}
		m.SignalDBm = base + 6*r.rng.NormFloat64() - float64(r.s.AttenDB) - float64(100-r.s.RFGain)*0.3
		if r.s.Preamp {
			m.SignalDBm += 10
		}
	}
	m.CurrentA = 1.2 + m.ForwardW/(13.8*0.55)
	m.SupplyV = 13.8 - 0.04*m.CurrentA
	if r.faults.SupplyV > 0 {
		m.SupplyV = r.faults.SupplyV
	}
	return m
}

func (r *Radio) squelchOpen(m Meters) bool {
	if r.transmitting() {
		return false
	}
	threshold := -127 + float64(r.s.Squelch)*0.8
	return r.s.Squelch == 0 || m.SignalDBm > threshold
}

func (r *Radio) paOverTemp(m Meters) bool { return m.PATempC >= PAOverTempC }

// commit installs new settings that passed validation, with their side
// effects. Call with mu held.
func (r *Radio) commit(n Settings) {
	old := r.s
	now := r.cfg.Now()
	if n.SwapCmd == 1 {
		n.RXHz, n.TXHz = n.TXHz, n.RXHz
		n.SwapCmd = 0
	}
	if n.TuneCmd == 1 {
		n.TuneCmd = 0
		r.tuneState, r.tuneUntil = TunerTuning, now.Add(r.cfg.TuneDuration)
		n.Tuner = true
	}
	if n.PTT && !old.PTT {
		r.keyedAt, r.timedOut = now, false
	}
	if !n.PTT {
		r.keyedAt = time.Time{}
	}
	r.s = n
	if n != old {
		r.changes++
	}
}

// Update changes settings as an operator at the front panel would. If f
// or the radio refuses the change, nothing changes.
func (r *Radio) Update(f func(s *Settings) error) error {
	r.mu.Lock()
	r.advance()
	n := r.s
	err := f(&n)
	if err == nil {
		err = validate(&r.s, &n, r.tuneState)
	}
	if err == nil {
		r.commit(n)
	}
	r.mu.Unlock()
	if err == nil {
		r.notify()
	}
	return err
}
