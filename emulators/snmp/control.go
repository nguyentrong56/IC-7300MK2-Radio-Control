package snmp

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
)

// StateView is what GET /state returns: the radio as a person would read it.
type StateView struct {
	RXFreqHz    uint64   `json:"rx_freq_hz"`
	TXFreqHz    uint64   `json:"tx_freq_hz"`
	Split       bool     `json:"split"`
	Mode        string   `json:"mode"`
	BandwidthHz int      `json:"bandwidth_hz"`
	AFGain      int      `json:"af_gain_pct"`
	RFGain      int      `json:"rf_gain_pct"`
	Squelch     int      `json:"squelch_pct"`
	AGC         string   `json:"agc"`
	Preamp      bool     `json:"preamp"`
	AttenDB     int      `json:"atten_db"`
	NB          bool     `json:"nb"`
	NR          bool     `json:"nr"`
	PowerW      float64  `json:"power_w"`
	MicGain     int      `json:"mic_gain_pct"`
	Tuner       bool     `json:"tuner"`
	TunerState  string   `json:"tuner_state"`
	PTT         bool     `json:"ptt"`
	TXTimedOut  bool     `json:"tx_timed_out"`
	PAOverTemp  bool     `json:"pa_over_temp"`
	Meters      Meters   `json:"meters"`
	Faults      Faults   `json:"faults"`
	UptimeS     float64  `json:"uptime_s"`
	Counters    Counters `json:"counters"`
}

var agcNames = map[int]string{AGCOff: "OFF", AGCFast: "FAST", AGCSlow: "SLOW"}
var tunerNames = map[int]string{TunerIdle: "idle", TunerTuning: "tuning", TunerFailed: "failed"}

// State reports the radio's settings and meters.
func (r *Radio) State() StateView {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.advance()
	m := r.meters()
	round := func(x float64) float64 { return math.Round(x*100) / 100 }
	m.SignalDBm, m.ForwardW, m.ReflectedW, m.SWR = round(m.SignalDBm), round(m.ForwardW), round(m.ReflectedW), round(m.SWR)
	m.SupplyV, m.CurrentA, m.PATempC = round(m.SupplyV), round(m.CurrentA), round(m.PATempC)
	s := r.s
	return StateView{
		RXFreqHz: s.RXHz, TXFreqHz: s.TXHz, Split: s.Split, Mode: ModeName(s.Mode), BandwidthHz: s.BandwidthHz,
		AFGain: s.AFGain, RFGain: s.RFGain, Squelch: s.Squelch, AGC: agcNames[s.AGC], Preamp: s.Preamp,
		AttenDB: s.AttenDB, NB: s.NB, NR: s.NR, PowerW: float64(s.PowerDW) / 10, MicGain: s.MicGain,
		Tuner: s.Tuner, TunerState: tunerNames[r.tuneState], PTT: s.PTT, TXTimedOut: r.timedOut,
		PAOverTemp: r.paOverTemp(m), Meters: m, Faults: r.faults, UptimeS: r.cfg.Now().Sub(r.booted).Seconds(),
	}
}

// PanelChange is a change made at the radio's front panel. Fields left out
// do not change.
type PanelChange struct {
	RXFreqHz *uint64  `json:"rx_freq_hz"`
	TXFreqHz *uint64  `json:"tx_freq_hz"`
	Split    *bool    `json:"split"`
	Mode     *string  `json:"mode"`
	PowerW   *float64 `json:"power_w"`
	AFGain   *int     `json:"af_gain_pct"`
	Tuner    *bool    `json:"tuner"`
	PTT      *bool    `json:"ptt"`
}

// Panel applies a front-panel change.
func (r *Radio) Panel(c PanelChange) error {
	return r.Update(func(s *Settings) error {
		if c.RXFreqHz != nil {
			if *c.RXFreqHz < RXRange.Min || *c.RXFreqHz > RXRange.Max {
				return fmt.Errorf("rx_freq_hz %d is outside %d-%d", *c.RXFreqHz, RXRange.Min, RXRange.Max)
			}
			s.RXHz = *c.RXFreqHz
		}
		if c.TXFreqHz != nil {
			if *c.TXFreqHz < RXRange.Min || *c.TXFreqHz > RXRange.Max {
				return fmt.Errorf("tx_freq_hz %d is outside %d-%d", *c.TXFreqHz, RXRange.Min, RXRange.Max)
			}
			s.TXHz = *c.TXFreqHz
		}
		if c.Split != nil {
			s.Split = *c.Split
		}
		if c.Mode != nil {
			m, ok := ModeByName(*c.Mode)
			if !ok {
				return fmt.Errorf("unknown mode %q", *c.Mode)
			}
			s.Mode = m
		}
		if c.PowerW != nil {
			s.PowerDW = int(math.Round(*c.PowerW * 10))
			if s.PowerDW < MinPowerDW || s.PowerDW > MaxPowerDW {
				return errors.New("power_w is out of range")
			}
		}
		if c.AFGain != nil {
			if *c.AFGain < 0 || *c.AFGain > 100 {
				return errors.New("af_gain_pct is out of range")
			}
			s.AFGain = *c.AFGain
		}
		if c.Tuner != nil {
			s.Tuner = *c.Tuner
		}
		if c.PTT != nil {
			s.PTT = *c.PTT
		}
		return nil
	})
}

// Handler is the emulator's HTTP control API, for tests and demos:
//
//	GET    /healthz
//	GET    /state            settings, meters, faults
//	POST   /panel            front-panel change (PanelChange)
//	GET    /faults
//	PUT    /faults           replace faults (Faults)
//	DELETE /faults           clear faults
//	POST   /reset            power-on state, no faults
//	GET    /pdus?n=50        recent SNMP traffic
func Handler(r *Radio, a *Agent) http.Handler {
	mux := http.NewServeMux()
	state := func() StateView {
		s := r.State()
		if a != nil {
			s.Counters = a.Counters()
		}
		return s
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintln(w, "ok") })
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, state()) })
	mux.HandleFunc("POST /panel", func(w http.ResponseWriter, req *http.Request) {
		var c PanelChange
		if err := decode(req, &c); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		if err := r.Panel(c); err != nil {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, state())
	})
	mux.HandleFunc("GET /faults", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, r.Faults()) })
	mux.HandleFunc("PUT /faults", func(w http.ResponseWriter, req *http.Request) {
		var f Faults
		if err := decode(req, &f); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		r.SetFaults(f)
		writeJSON(w, http.StatusOK, f)
	})
	mux.HandleFunc("DELETE /faults", func(w http.ResponseWriter, _ *http.Request) {
		r.SetFaults(Faults{})
		writeJSON(w, http.StatusOK, Faults{})
	})
	mux.HandleFunc("POST /reset", func(w http.ResponseWriter, _ *http.Request) {
		r.Reset()
		writeJSON(w, http.StatusOK, state())
	})
	mux.HandleFunc("GET /pdus", func(w http.ResponseWriter, req *http.Request) {
		n, _ := strconv.Atoi(req.URL.Query().Get("n"))
		if a == nil {
			writeJSON(w, http.StatusOK, []PDUEntry{})
			return
		}
		writeJSON(w, http.StatusOK, a.Log.Recent(n))
	})
	return mux
}

func decode(req *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, req.Body, 1<<16))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}
