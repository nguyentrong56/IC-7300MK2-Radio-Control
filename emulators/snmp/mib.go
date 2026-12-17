package snmp

import (
	"fmt"
	"math"
	"sort"

	"radiocontrol/emulators/snmp/wire"
)

// OIDs. Every radio object is a scalar under hfRadio (enterprise 32473,
// reserved by RFC 5612 for examples), with instance suffix .0.
var (
	Enterprise = wire.MustOID("1.3.6.1.4.1.32473")
	HFRadio    = Enterprise.Append(1)
	// ProductID is the value of sysObjectID.0.
	ProductID = Enterprise.Append(2, 1)

	SysDescr    = wire.MustOID("1.3.6.1.2.1.1.1.0")
	SysObjectID = wire.MustOID("1.3.6.1.2.1.1.2.0")
	SysUpTime   = wire.MustOID("1.3.6.1.2.1.1.3.0")
	SysName     = wire.MustOID("1.3.6.1.2.1.1.5.0")
)

func cfg(n uint32) wire.OID    { return HFRadio.Append(1, n, 0) }
func status(n uint32) wire.OID { return HFRadio.Append(2, n, 0) }
func meter(n uint32) wire.OID  { return HFRadio.Append(3, n, 0) }
func command(n uint32) wire.OID { return HFRadio.Append(4, n, 0) }

// Access of an object.
type Access int

// Accesses.
const (
	ReadOnly Access = iota
	ReadWrite
)

// object is one scalar in the MIB.
type object struct {
	oid    wire.OID
	name   string
	access Access
	kind   wire.Kind
	// get reads the value; the radio's mutex is held and physics are current.
	get func(r *Radio, m Meters) wire.Value
	// set checks one value and writes it into the copy of the settings.
	set func(s *Settings, v wire.Value) wire.ErrorStatus
}

// Object setters check the type and the range of a single value and write
// it into a copy of the settings.
func intIn(field func(*Settings) *int, min, max int64) func(*Settings, wire.Value) wire.ErrorStatus {
	return func(s *Settings, v wire.Value) wire.ErrorStatus {
		if v.Kind != wire.Integer {
			return wire.WrongType
		}
		if v.Int < min || v.Int > max {
			return wire.WrongValue
		}
		*field(s) = int(v.Int)
		return wire.NoError
	}
}

func truthOf(field func(*Settings) *bool) func(*Settings, wire.Value) wire.ErrorStatus {
	return func(s *Settings, v wire.Value) wire.ErrorStatus {
		if v.Kind != wire.Integer {
			return wire.WrongType
		}
		if v.Int != 1 && v.Int != 2 {
			return wire.WrongValue
		}
		*field(s) = v.Int == 1
		return wire.NoError
	}
}

func freqOf(field func(*Settings) *uint64) func(*Settings, wire.Value) wire.ErrorStatus {
	return func(s *Settings, v wire.Value) wire.ErrorStatus {
		if v.Kind != wire.Gauge32 {
			return wire.WrongType
		}
		if v.Uint < RXRange.Min || v.Uint > RXRange.Max {
			return wire.WrongValue
		}
		*field(s) = v.Uint
		return wire.NoError
	}
}

func tenths(x float64) int64 { return int64(math.Round(x * 10)) }

func gauge(x float64) wire.Value {
	if x < 0 {
		x = 0
	}
	return wire.Gauge(uint64(math.Round(x)))
}

var objects = func() []object {
	list := []object{
		{oid: SysDescr, name: "sysDescr", kind: wire.OctetString, get: func(*Radio, Meters) wire.Value {
			return wire.String("Example HF-SNMP-1 transceiver (emulated), firmware 1.0")
		}},
		{oid: SysObjectID, name: "sysObjectID", kind: wire.ObjectID, get: func(*Radio, Meters) wire.Value { return wire.OIDValue(ProductID) }},
		{oid: SysUpTime, name: "sysUpTime", kind: wire.TimeTicks, get: func(r *Radio, _ Meters) wire.Value {
			return wire.Ticks(uint64(r.cfg.Now().Sub(r.booted).Milliseconds()/10) & math.MaxUint32)
		}},
		{oid: SysName, name: "sysName", kind: wire.OctetString, get: func(*Radio, Meters) wire.Value { return wire.String("radio-b") }},

		{oid: cfg(1), name: "hfRxFrequency", access: ReadWrite, kind: wire.Gauge32,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Gauge(r.s.RXHz) },
			set: freqOf(func(s *Settings) *uint64 { return &s.RXHz })},
		{oid: cfg(2), name: "hfTxFrequency", access: ReadWrite, kind: wire.Gauge32,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Gauge(r.s.TXHz) },
			set: freqOf(func(s *Settings) *uint64 { return &s.TXHz })},
		{oid: cfg(3), name: "hfSplit", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.s.Split) },
			set: truthOf(func(s *Settings) *bool { return &s.Split })},
		{oid: cfg(4), name: "hfMode", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.Mode)) },
			set: intIn(func(s *Settings) *int { return &s.Mode }, ModeLSB, ModeFSK)},
		{oid: cfg(5), name: "hfRxBandwidth", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.BandwidthHz)) },
			set: func(s *Settings, v wire.Value) wire.ErrorStatus {
				if st := intIn(func(s *Settings) *int { return &s.BandwidthHz }, MinBandwidthHz, MaxBandwidthHz)(s, v); st != wire.NoError {
					return st
				}
				if s.BandwidthHz%100 != 0 {
					return wire.WrongValue
				}
				return wire.NoError
			}},
		{oid: cfg(6), name: "hfAfGain", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.AFGain)) }, set: intIn(func(s *Settings) *int { return &s.AFGain }, 0, 100)},
		{oid: cfg(7), name: "hfRfGain", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.RFGain)) }, set: intIn(func(s *Settings) *int { return &s.RFGain }, 0, 100)},
		{oid: cfg(8), name: "hfSquelch", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.Squelch)) }, set: intIn(func(s *Settings) *int { return &s.Squelch }, 0, 100)},
		{oid: cfg(9), name: "hfAgc", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.AGC)) }, set: intIn(func(s *Settings) *int { return &s.AGC }, AGCOff, AGCSlow)},
		{oid: cfg(10), name: "hfPreamp", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.s.Preamp) },
			set: truthOf(func(s *Settings) *bool { return &s.Preamp })},
		{oid: cfg(11), name: "hfAttenuator", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.AttenDB)) },
			set: func(s *Settings, v wire.Value) wire.ErrorStatus {
				if v.Kind != wire.Integer {
					return wire.WrongType
				}
				if v.Int != 0 && v.Int != 12 {
					return wire.WrongValue
				}
				s.AttenDB = int(v.Int)
				return wire.NoError
			}},
		{oid: cfg(12), name: "hfNoiseBlanker", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.s.NB) },
			set: truthOf(func(s *Settings) *bool { return &s.NB })},
		{oid: cfg(13), name: "hfNoiseReduction", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.s.NR) },
			set: truthOf(func(s *Settings) *bool { return &s.NR })},
		{oid: cfg(14), name: "hfTxPower", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.PowerDW)) }, set: intIn(func(s *Settings) *int { return &s.PowerDW }, MinPowerDW, MaxPowerDW)},
		{oid: cfg(15), name: "hfMicGain", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.s.MicGain)) }, set: intIn(func(s *Settings) *int { return &s.MicGain }, 0, 100)},
		{oid: cfg(16), name: "hfTunerEnable", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.s.Tuner) },
			set: truthOf(func(s *Settings) *bool { return &s.Tuner })},
		{oid: cfg(17), name: "hfPtt", access: ReadWrite, kind: wire.Integer,
			get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.s.PTT) },
			set: truthOf(func(s *Settings) *bool { return &s.PTT })},

		{oid: status(1), name: "hfTransmitting", kind: wire.Integer, get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.transmitting()) }},
		{oid: status(2), name: "hfSquelchOpen", kind: wire.Integer, get: func(r *Radio, m Meters) wire.Value { return wire.Truth(r.squelchOpen(m)) }},
		{oid: status(3), name: "hfTunerState", kind: wire.Integer, get: func(r *Radio, _ Meters) wire.Value { return wire.Int(int64(r.tuneState)) }},
		{oid: status(4), name: "hfPaOverTemp", kind: wire.Integer, get: func(r *Radio, m Meters) wire.Value { return wire.Truth(r.paOverTemp(m)) }},
		{oid: status(5), name: "hfTxTimedOut", kind: wire.Integer, get: func(r *Radio, _ Meters) wire.Value { return wire.Truth(r.timedOut) }},

		{oid: meter(1), name: "hfSignalStrength", kind: wire.Integer, get: func(_ *Radio, m Meters) wire.Value { return wire.Int(int64(math.Round(m.SignalDBm))) }},
		{oid: meter(2), name: "hfForwardPower", kind: wire.Gauge32, get: func(_ *Radio, m Meters) wire.Value { return gauge(m.ForwardW * 10) }},
		{oid: meter(3), name: "hfReflectedPower", kind: wire.Gauge32, get: func(_ *Radio, m Meters) wire.Value { return gauge(m.ReflectedW * 10) }},
		{oid: meter(4), name: "hfSwr", kind: wire.Gauge32, get: func(_ *Radio, m Meters) wire.Value { return gauge(m.SWR * 100) }},
		{oid: meter(5), name: "hfSupplyVoltage", kind: wire.Gauge32, get: func(_ *Radio, m Meters) wire.Value { return gauge(m.SupplyV * 10) }},
		{oid: meter(6), name: "hfDrainCurrent", kind: wire.Gauge32, get: func(_ *Radio, m Meters) wire.Value { return gauge(m.CurrentA * 10) }},
		{oid: meter(7), name: "hfPaTemperature", kind: wire.Integer, get: func(_ *Radio, m Meters) wire.Value { return wire.Int(tenths(m.PATempC)) }},

		{oid: command(1), name: "hfTunerTune", access: ReadWrite, kind: wire.Integer,
			get: func(*Radio, Meters) wire.Value { return wire.Int(0) }, set: intIn(func(s *Settings) *int { return &s.TuneCmd }, 1, 1)},
		{oid: command(2), name: "hfVfoSwap", access: ReadWrite, kind: wire.Integer,
			get: func(*Radio, Meters) wire.Value { return wire.Int(0) }, set: intIn(func(s *Settings) *int { return &s.SwapCmd }, 1, 1)},
	}
	sort.Slice(list, func(i, j int) bool { return list[i].oid.Compare(list[j].oid) < 0 })
	return list
}()

// lookup finds the object with exactly this OID.
func lookup(o wire.OID) (*object, bool) {
	i := sort.Search(len(objects), func(i int) bool { return objects[i].oid.Compare(o) >= 0 })
	if i < len(objects) && objects[i].oid.Equal(o) {
		return &objects[i], true
	}
	return nil, false
}

// after finds the first object strictly after o in lexicographic order.
func after(o wire.OID) (*object, bool) {
	i := sort.Search(len(objects), func(i int) bool { return objects[i].oid.Compare(o) > 0 })
	if i < len(objects) {
		return &objects[i], true
	}
	return nil, false
}

// isObjectType reports whether o names an object type we have, without
// (or with a wrong) instance: the difference between noSuchObject and
// noSuchInstance.
func isObjectType(o wire.OID) bool {
	for i := range objects {
		t := objects[i].oid[:len(objects[i].oid)-1]
		if o.HasPrefix(t) {
			return true
		}
	}
	return false
}

// validate checks the settings as a whole after every value was set.
func validate(old, n *Settings, tuneState int) error {
	if n.PTT && !inTX(n.txHz()) {
		return &inconsistent{"hfPtt", fmt.Sprintf("%d Hz is outside the transmit bands", n.txHz())}
	}
	if n.PTT && tuneState == TunerTuning {
		return &inconsistent{"hfPtt", "the tuner is tuning"}
	}
	if n.TuneCmd == 1 && (n.PTT || old.PTT) {
		return &inconsistent{"hfTunerTune", "cannot tune while transmitting"}
	}
	if n.TuneCmd == 1 && !inTX(n.txHz()) {
		return &inconsistent{"hfTunerTune", "cannot tune outside the transmit bands"}
	}
	return nil
}

type inconsistent struct{ object, why string }

func (e *inconsistent) Error() string { return e.object + ": " + e.why }

// ModeName names a mode number.
func ModeName(m int) string { return modeNames[m] }

// ModeByName finds a mode number from its name.
func ModeByName(s string) (int, bool) {
	for n, name := range modeNames {
		if name == s {
			return n, true
		}
	}
	return 0, false
}
