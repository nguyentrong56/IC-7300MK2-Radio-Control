package civ

import "math"

// Simulated band activity, antenna and transmitter, so meters, squelch and
// SWR behave believably.

type station struct {
	hz      uint64
	dbm     float64
	widthHz uint64
}

var stations = []station{
	// FT8 on the usual frequencies
	{1_841_500, -96, 3000}, {3_574_500, -88, 3000}, {5_358_500, -97, 3000}, {7_075_500, -78, 3000},
	{10_137_500, -90, 3000}, {14_075_500, -75, 3000}, {18_101_500, -92, 3000}, {21_075_500, -84, 3000},
	{24_916_500, -98, 3000}, {28_075_500, -89, 3000}, {50_314_500, -101, 3000},
	// Voice
	{3_850_000, -68, 2700}, {7_185_000, -62, 2700}, {14_200_000, -70, 2700}, {14_250_000, -81, 2700}, {21_300_000, -86, 2700},
	// CW
	{7_030_000, -82, 200}, {14_025_000, -84, 200},
	// Time signals
	{2_500_000, -80, 6000}, {5_000_000, -74, 6000}, {10_000_000, -69, 6000}, {15_000_000, -77, 6000}, {20_000_000, -92, 6000},
}

func noiseFloor(hz uint64) float64 {
	switch {
	case hz < 2_500_000:
		return -96
	case hz < 5_000_000:
		return -101
	case hz < 8_000_000:
		return -106
	case hz < 15_000_000:
		return -112
	case hz < 22_000_000:
		return -117
	case hz < 30_000_000:
		return -121
	}
	return -124
}

// antennaSWR models an antenna that is good mid-band, worse at the edges,
// poor on 160 m and 6 m, and bad outside the bands.
func antennaSWR(hz uint64) float64 {
	band, in := TXBand(hz)
	if !in {
		return 6.0
	}
	centre := float64(band.Min+band.Max) / 2
	half := float64(band.Max-band.Min) / 2
	off := math.Abs(float64(hz)-centre) / half
	swr := 1.25 + off*1.3
	switch band.Label {
	case "160 m":
		swr += 1.6
	case "6 m":
		swr += 0.9
	}
	return swr
}

// Meters are the physical values the radio would measure right now.
type Meters struct {
	SignalDBm float64 `json:"signal_dbm"`
	PoW       float64 `json:"po_w"`
	SWR       float64 `json:"swr"`
	ALCPct    float64 `json:"alc_pct"`
	CompDB    float64 `json:"comp_db"`
	VdV       float64 `json:"vd_v"`
	IdA       float64 `json:"id_a"`
	PATempC   float64 `json:"pa_temp_c"`
	Squelch   bool    `json:"squelch_open"`
}

func (r *Radio) rxDBm() float64 {
	v := r.cur()
	hz := int64(v.Freq)
	if r.ritOn {
		hz += int64(r.ritHz)
	}
	bw := r.bandwidthHz()
	dbm := noiseFloor(uint64(hz)) + (r.rng.Float64()-0.5)*3
	for _, s := range stations {
		if math.Abs(float64(int64(s.hz)-hz)) <= float64(bw)/2+float64(s.widthHz)/2 {
			level := s.dbm + 4*math.Sin(r.phase/7+float64(s.hz%13)) + (r.rng.Float64()-0.5)*3
			dbm = math.Max(dbm, level)
		}
	}
	dbm += []float64{0, 10, 16}[r.funcs[0x02]]        // preamp
	dbm -= float64(r.atten>>4) * 10                   // 0x20 -> 20 dB
	dbm += (float64(r.levels[0x02]) - 255) / 255 * 30 // RF gain
	return math.Min(-13, math.Max(-127, dbm))
}

func (r *Radio) bandwidthHz() int {
	class, good := widthClass(r.cur().Mode)
	if !good {
		return 15000 // FM
	}
	return WidthHz(class, r.widths[widthKey{class, r.cur().Filter}])
}

func (r *Radio) voice() bool {
	v := r.cur()
	return (v.Mode == LSB || v.Mode == USB) && !v.Data
}

// poWatts is the forward power right now.
func (r *Radio) poWatts() float64 {
	if !r.transmitting() {
		return 0
	}
	if r.tuning {
		return 10
	}
	set := float64(r.levels[0x0A]) / 255 * 100
	switch {
	case r.cur().Mode == AM:
		return math.Min(set, 25) // AM carrier is limited to 25 W
	case r.voice():
		return set * (0.45 + 0.45*math.Abs(math.Sin(r.phase/3)))
	}
	return set
}

func (r *Radio) swrNow() float64 {
	if r.faults.SWR > 0 {
		return r.faults.SWR
	}
	hz := r.txFreq()
	if r.tuning {
		p := math.Min(1, float64(r.cfg.Now().Sub(r.tuneAt))/float64(r.cfg.TuneDuration))
		return antennaSWR(hz)*(1-p) + 1.15*p
	}
	if r.tuner && r.tunedHz != 0 && math.Abs(float64(hz)-float64(r.tunedHz)) <= float64(hz)*0.01 {
		return 1.1 + r.rng.Float64()*0.05
	}
	return antennaSWR(hz)
}

func (r *Radio) meters() Meters {
	m := Meters{SignalDBm: -127, SWR: 1, PATempC: r.paTemp}
	if !r.powered {
		m.VdV = 13.8
		return m
	}
	if r.transmitting() {
		m.PoW = r.poWatts()
		m.SWR = r.swrNow()
		if r.voice() && !r.tuning {
			m.ALCPct = 20 + r.rng.Float64()*35
			if r.funcs[0x44] == 1 {
				m.CompDB = 4 + float64(r.levels[0x0E])/255*10
			}
		} else {
			m.ALCPct = 4
		}
		m.IdA = 1.0 + m.PoW*0.19
	} else {
		m.SignalDBm = r.rxDBm()
		m.IdA = 0.9 + r.rng.Float64()*0.1
		threshold := -127 + float64(r.levels[0x03])/255*110
		m.Squelch = r.levels[0x03] == 0 || m.SignalDBm >= threshold
	}
	m.VdV = 13.8 - m.IdA*0.03
	if r.faults.SupplyV > 0 {
		m.VdV = r.faults.SupplyV
	}
	return m
}

// Meter calibration from Icom's CI-V reference: [raw, value] points,
// linear in between. The driver profile has its own copy; the conformance
// suite checks that they agree.
var calibration = map[byte][][2]float64{
	0x02: {{0, -127}, {120, -73}, {241, -13}},                      // S-meter: S0, S9, S9+60 dB
	0x11: {{0, 0}, {143, 50}, {213, 100}},                          // Po: 0, 50, 100 % of 100 W
	0x12: {{0, 1.0}, {48, 1.5}, {80, 2.0}, {120, 3.0}, {255, 9.9}}, // SWR
	0x13: {{0, 0}, {120, 100}},                                     // ALC: % of the ALC zone
	0x14: {{0, 0}, {130, 15}, {241, 30}},                           // COMP dB
	0x15: {{0, 0}, {13, 10}, {241, 16}},                            // Vd volts
	0x16: {{0, 0}, {97, 10}, {146, 15}, {241, 25}},                 // Id amps
}

// toRaw maps a physical value to the 0..255 meter reading.
func toRaw(points [][2]float64, v float64) int {
	if v <= points[0][1] {
		return int(points[0][0])
	}
	for i := 1; i < len(points); i++ {
		a, b := points[i-1], points[i]
		if v <= b[1] {
			return int(math.Round(a[0] + (v-a[1])/(b[1]-a[1])*(b[0]-a[0])))
		}
	}
	return int(points[len(points)-1][0])
}

func (r *Radio) meterCmd(a []byte) Result {
	if len(a) != 1 {
		return Result{Reply: ng}
	}
	m := r.meters()
	switch a[0] {
	case 0x01: // squelch status
		return Result{Reply: []byte{0x15, 0x01, b2b(m.Squelch)}}
	case 0x05: // various squelch (S-meter squelch): same as squelch here
		return Result{Reply: []byte{0x15, 0x05, b2b(m.Squelch)}}
	}
	points, known := calibration[a[0]]
	if !known {
		return Result{Reply: ng}
	}
	var v float64
	switch a[0] {
	case 0x02:
		v = m.SignalDBm
	case 0x11:
		v = m.PoW
	case 0x12:
		v = m.SWR
	case 0x13:
		v = m.ALCPct
	case 0x14:
		v = m.CompDB
	case 0x15:
		v = m.VdV
	case 0x16:
		v = m.IdA
	}
	return Result{Reply: append([]byte{0x15, a[0]}, EncodeLevel(toRaw(points, v))...)}
}
