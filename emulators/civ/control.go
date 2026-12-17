package civ

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
)

// Faults makes the radio or its link misbehave, for testing how the driver
// and device manager cope. Zero values mean no fault.
type Faults struct {
	// Offline: the radio stops answering and ignores commands (cable pulled, link lost).
	Offline bool `json:"offline"`
	// DropRate: fraction of replies lost.
	DropRate float64 `json:"drop_rate"`
	// NGRate: fraction of commands refused with FA and not executed.
	NGRate float64 `json:"ng_rate"`
	// CorruptRate: fraction of replies with one byte damaged.
	CorruptRate float64 `json:"corrupt_rate"`
	// GarbageRate: fraction of replies preceded by line noise.
	GarbageRate float64 `json:"garbage_rate"`
	// CollisionRate: fraction of replies replaced by a bus collision (jam code FC).
	CollisionRate float64 `json:"collision_rate"`
	// DelayMs and JitterMs: extra reply latency.
	DelayMs  int `json:"delay_ms"`
	JitterMs int `json:"jitter_ms"`
	// SWR > 0 forces the antenna SWR (for example 9.9 for a broken feed line).
	SWR float64 `json:"swr"`
	// SupplyV > 0 forces the supply voltage (for example 11.0 for a weak supply).
	SupplyV float64 `json:"supply_v"`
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

// VFOView is a VFO in the state report.
type VFOView struct {
	FreqHz uint64 `json:"freq_hz"`
	Mode   string `json:"mode"`
	Filter int    `json:"filter"`
	Data   bool   `json:"data"`
}

// StateView is what GET /state returns: the radio as a person would read it.
type StateView struct {
	Address       string         `json:"address"`
	Powered       bool           `json:"powered"`
	VFO           string         `json:"vfo"`
	MemoryMode    bool           `json:"memory_mode"`
	MemoryChannel int            `json:"memory_channel"`
	Operating     VFOView        `json:"operating"`
	VFOA          VFOView        `json:"vfo_a"`
	VFOB          VFOView        `json:"vfo_b"`
	BandwidthHz   int            `json:"bandwidth_hz"`
	Split         bool           `json:"split"`
	TXFreqHz      uint64         `json:"tx_freq_hz"`
	RITOn         bool           `json:"rit_on"`
	XITOn         bool           `json:"xit_on"`
	RITOffsetHz   int            `json:"rit_offset_hz"`
	AttenDB       int            `json:"atten_db"`
	Levels        map[string]int `json:"levels"`
	Functions     map[string]int `json:"functions"`
	PTT           bool           `json:"ptt"`
	Transmitting  bool           `json:"transmitting"`
	Tuner         bool           `json:"tuner"`
	Tuning        bool           `json:"tuning"`
	Meters        Meters         `json:"meters"`
	Faults        Faults         `json:"faults"`
}

var levelNames = map[byte]string{
	0x01: "af", 0x02: "rf_gain", 0x03: "squelch", 0x06: "nr", 0x07: "pbt_inner", 0x08: "pbt_outer",
	0x09: "cw_pitch", 0x0A: "rf_power", 0x0B: "mic_gain", 0x0C: "key_speed", 0x0D: "notch",
	0x0E: "comp", 0x0F: "break_in_delay", 0x12: "nb", 0x15: "monitor", 0x16: "vox_gain",
	0x17: "anti_vox", 0x19: "brightness",
}

var funcNames = map[byte]string{
	0x02: "preamp", 0x12: "agc", 0x22: "nb", 0x40: "nr", 0x41: "auto_notch", 0x42: "tone",
	0x43: "tsql", 0x44: "comp", 0x45: "monitor", 0x46: "vox", 0x47: "break_in", 0x48: "manual_notch",
	0x4F: "twin_peak", 0x50: "dial_lock", 0x56: "dsp_shape", 0x57: "notch_width", 0x58: "ssb_tx_bw",
}

func view(v VFO) VFOView {
	return VFOView{FreqHz: v.Freq, Mode: v.Mode.String(), Filter: int(v.Filter), Data: v.Data}
}

// State reports the radio's state and meters.
func (r *Radio) State() StateView {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.advance()
	s := StateView{
		Address:       fmt.Sprintf("0x%02X", r.cfg.Address),
		Powered:       r.powered,
		VFO:           []string{"A", "B"}[r.active],
		MemoryMode:    r.memMode,
		MemoryChannel: r.memCh,
		Operating:     view(*r.cur()),
		VFOA:          view(r.vfo[0]),
		VFOB:          view(r.vfo[1]),
		BandwidthHz:   r.bandwidthHz(),
		Split:         r.split,
		TXFreqHz:      r.txFreq(),
		RITOn:         r.ritOn,
		XITOn:         r.xitOn,
		RITOffsetHz:   r.ritHz,
		AttenDB:       int(r.atten>>4) * 10,
		Levels:        map[string]int{},
		Functions:     map[string]int{},
		PTT:           r.ptt,
		Transmitting:  r.transmitting(),
		Tuner:         r.tuner,
		Tuning:        r.tuning,
		Meters:        r.meters(),
		Faults:        r.faults,
	}
	for k, v := range r.levels {
		s.Levels[levelNames[k]] = v
	}
	for k, v := range r.funcs {
		s.Functions[funcNames[k]] = int(v)
	}
	return s
}

// Operating returns the operating frequency, mode and filter (for transceive announcements).
func (r *Radio) Operating() (uint64, Mode, byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	v := r.cur()
	return v.Freq, v.Mode, v.Filter
}

// PanelChange is someone using the radio's front panel. Fields left out are not touched.
type PanelChange struct {
	FreqHz     *uint64  `json:"freq_hz"`
	Mode       *string  `json:"mode"`
	Filter     *int     `json:"filter"`
	Data       *bool    `json:"data"`
	VFO        *string  `json:"vfo"`
	Split      *bool    `json:"split"`
	PTT        *bool    `json:"ptt"`
	Tuner      *bool    `json:"tuner"`
	Power      *bool    `json:"power"`
	RFPowerPct *float64 `json:"rf_power_pct"`
	AFPct      *float64 `json:"af_pct"`
}

// Panel applies front-panel changes. It reports whether the operating
// frequency or mode changed (the radio then announces it over CI-V).
func (r *Radio) Panel(c PanelChange) (changed bool, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.advance()
	if c.Power != nil {
		r.powered = *c.Power
		if !r.powered {
			r.ptt, r.tuning = false, false
		}
	}
	if !r.powered {
		if c.Power == nil {
			return false, errors.New("the radio is off")
		}
		return false, nil
	}
	if c.VFO != nil {
		switch *c.VFO {
		case "A", "a":
			r.active, r.memMode, changed = 0, false, true
		case "B", "b":
			r.active, r.memMode, changed = 1, false, true
		default:
			return changed, fmt.Errorf("vfo must be A or B")
		}
	}
	if c.FreqHz != nil {
		if !r.rxOK(*c.FreqHz) {
			return changed, fmt.Errorf("%d Hz is outside 30 kHz to 74.8 MHz", *c.FreqHz)
		}
		r.cur().Freq, changed = *c.FreqHz, true
	}
	if c.Mode != nil {
		m, known := ModeByName(*c.Mode)
		if !known {
			return changed, fmt.Errorf("unknown mode %q", *c.Mode)
		}
		r.setMode(m, 0)
		changed = true
	}
	if c.Filter != nil {
		if *c.Filter < 1 || *c.Filter > 3 {
			return changed, errors.New("filter must be 1, 2 or 3")
		}
		r.cur().Filter, changed = byte(*c.Filter), true
	}
	if c.Data != nil {
		if *c.Data && !dataCapable(r.cur().Mode) {
			return changed, errors.New("data mode needs LSB, USB, AM or FM")
		}
		r.cur().Data, changed = *c.Data, true
	}
	if c.Split != nil {
		r.split = *c.Split
	}
	if c.Tuner != nil {
		r.tuner = *c.Tuner
	}
	if c.RFPowerPct != nil {
		r.levels[0x0A] = pctToLevel(*c.RFPowerPct)
	}
	if c.AFPct != nil {
		r.levels[0x01] = pctToLevel(*c.AFPct)
	}
	if c.PTT != nil {
		if *c.PTT && !txOK(r.txFreq()) {
			return changed, errors.New("TX inhibited: outside the radio's TX bands")
		}
		r.ptt = *c.PTT
	}
	return changed, nil
}

func pctToLevel(p float64) int {
	v := int(p/100*255 + 0.5)
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return v
}

// Handler is the emulator's control API, for tests and for people:
//
//	GET    /healthz
//	GET    /state            radio state and meters
//	POST   /panel            front-panel changes (PanelChange)
//	GET    /faults           current faults
//	PUT    /faults           replace faults (Faults)
//	DELETE /faults           clear faults
//	POST   /reset            power-on state, no faults
//	GET    /frames?n=50      recent CI-V traffic
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintln(w, "ok") })
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, s.radio.State()) })
	mux.HandleFunc("POST /panel", func(w http.ResponseWriter, req *http.Request) {
		var c PanelChange
		if err := json.NewDecoder(req.Body).Decode(&c); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		changed, err := s.radio.Panel(c)
		if changed {
			s.Announce(nil)
		}
		if err != nil {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, s.radio.State())
	})
	mux.HandleFunc("GET /faults", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, s.radio.Faults()) })
	mux.HandleFunc("PUT /faults", func(w http.ResponseWriter, req *http.Request) {
		var f Faults
		if err := json.NewDecoder(req.Body).Decode(&f); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		s.radio.SetFaults(f)
		writeJSON(w, http.StatusOK, f)
	})
	mux.HandleFunc("DELETE /faults", func(w http.ResponseWriter, _ *http.Request) {
		s.radio.SetFaults(Faults{})
		writeJSON(w, http.StatusOK, Faults{})
	})
	mux.HandleFunc("POST /reset", func(w http.ResponseWriter, _ *http.Request) {
		s.radio.Reset()
		writeJSON(w, http.StatusOK, s.radio.State())
	})
	mux.HandleFunc("GET /frames", func(w http.ResponseWriter, req *http.Request) {
		n, _ := strconv.Atoi(req.URL.Query().Get("n"))
		writeJSON(w, http.StatusOK, s.Log.Recent(n))
	})
	return mux
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}
