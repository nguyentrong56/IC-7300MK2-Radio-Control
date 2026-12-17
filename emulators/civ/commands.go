package civ

// Result of one command.
type Result struct {
	// Reply payload (starting with the command byte, or FB / FA). Nil means no reply.
	Reply []byte
	// Changed is set when the operating frequency or mode changed, so the
	// radio announces it to other controllers (CI-V transceive).
	Changed bool
}

var (
	ok = []byte{ReplyOK}
	ng = []byte{ReplyNG}
)

// Handle runs one command addressed to the radio and returns its reply.
func (r *Radio) Handle(p []byte) Result {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(p) == 0 {
		return Result{Reply: ng}
	}
	r.advance()
	cmd, a := p[0], p[1:]

	// Switched off: the radio only listens for power-on.
	if !r.powered {
		if cmd == 0x18 && len(a) == 1 && a[0] == 0x01 {
			r.powered = true
			r.lastPhys = r.cfg.Now()
			return Result{Reply: ok}
		}
		return Result{}
	}

	switch cmd {
	case 0x00: // set frequency, no reply (transceive form)
		if f, good := DecodeFreq(a); good && r.rxOK(f) {
			r.setFreq(f)
			return Result{Changed: true}
		}
		return Result{}
	case 0x01: // set mode, no reply
		if len(a) >= 1 && r.setMode(Mode(a[0]), filterArg(a)) {
			return Result{Changed: true}
		}
		return Result{}
	case 0x02: // band edges
		if len(a) != 0 {
			return Result{Reply: ng}
		}
		out := append([]byte{0x02}, EncodeFreq(RXRange.Min)...)
		out = append(out, 0x2D)
		return Result{Reply: append(out, EncodeFreq(RXRange.Max)...)}
	case 0x03: // read frequency
		if len(a) != 0 {
			return Result{Reply: ng}
		}
		return Result{Reply: append([]byte{0x03}, EncodeFreq(r.cur().Freq)...)}
	case 0x04: // read mode and filter
		if len(a) != 0 {
			return Result{Reply: ng}
		}
		return Result{Reply: []byte{0x04, byte(r.cur().Mode), r.cur().Filter}}
	case 0x05: // set frequency
		f, good := DecodeFreq(a)
		if !good || !r.rxOK(f) || (r.transmitting() && !txOK(f)) {
			return Result{Reply: ng}
		}
		r.setFreq(f)
		return Result{Reply: ok, Changed: true}
	case 0x06: // set mode [and filter]
		if len(a) < 1 || len(a) > 2 || !r.setMode(Mode(a[0]), filterArg(a)) {
			return Result{Reply: ng}
		}
		return Result{Reply: ok, Changed: true}
	case 0x07:
		return r.vfoCmd(a)
	case 0x08:
		// 08 alone enters memory mode. 08 <channel> selects a channel (blank
		// ones too, so 09 can write to them) without leaving VFO mode; in
		// memory mode the radio then operates on that channel.
		// VERIFY on the real radio: whether 08 <channel> also enters memory mode.
		switch len(a) {
		case 0:
			r.enterMemory(r.memCh)
			return Result{Reply: ok, Changed: true}
		case 2:
			ch, good := DecodeBCD(a)
			if !good || ch < 1 || ch > 99 {
				return Result{Reply: ng}
			}
			r.memCh = ch
			if r.memMode {
				r.enterMemory(ch)
				return Result{Reply: ok, Changed: true}
			}
			return Result{Reply: ok}
		}
		return Result{Reply: ng}
	case 0x09: // memory write
		if len(a) != 0 {
			return Result{Reply: ng}
		}
		r.memories[r.memCh] = *r.cur()
		return Result{Reply: ok}
	case 0x0A: // memory to VFO
		if len(a) != 0 {
			return Result{Reply: ng}
		}
		if m, exists := r.memories[r.memCh]; exists {
			r.vfo[r.active] = m
			r.memMode = false
			return Result{Reply: ok, Changed: true}
		}
		return Result{Reply: ng}
	case 0x0B: // memory clear
		if len(a) != 0 || r.memMode {
			return Result{Reply: ng}
		}
		delete(r.memories, r.memCh)
		return Result{Reply: ok}
	case 0x0E: // scan: accepted, not simulated
		return Result{Reply: ok}
	case 0x0F: // split
		if len(a) == 0 {
			return Result{Reply: []byte{0x0F, b2b(r.split)}}
		}
		if len(a) == 1 && a[0] <= 1 {
			if a[0] == 1 && r.ptt && !txOK(r.other().Freq) {
				return Result{Reply: ng}
			}
			r.split = a[0] == 1
			return Result{Reply: ok}
		}
		return Result{Reply: ng} // duplex (10, 11, 12) is not on this radio
	case 0x10: // tuning step
		if len(a) == 0 {
			return Result{Reply: []byte{0x10, r.step}}
		}
		if v, good := FromBCD(a[0]); len(a) == 1 && good && v <= 13 {
			r.step = a[0]
			return Result{Reply: ok}
		}
		return Result{Reply: ng}
	case 0x11: // attenuator
		if len(a) == 0 {
			return Result{Reply: []byte{0x11, r.atten}}
		}
		if len(a) == 1 && (a[0] == 0x00 || a[0] == 0x20) {
			r.atten = a[0]
			return Result{Reply: ok}
		}
		return Result{Reply: ng}
	case 0x14:
		return r.levelCmd(a)
	case 0x15:
		return r.meterCmd(a)
	case 0x16:
		return r.funcCmd(a)
	case 0x17: // send CW message: accepted, not simulated
		return Result{Reply: ok}
	case 0x18:
		if len(a) == 1 && a[0] == 0x00 {
			r.powered = false
			r.ptt, r.tuning = false, false
			return Result{Reply: ok}
		}
		if len(a) == 1 && a[0] == 0x01 {
			return Result{Reply: ok}
		}
		return Result{Reply: ng}
	case 0x19: // read transceiver ID
		if len(a) == 1 && a[0] == 0x00 {
			return Result{Reply: []byte{0x19, 0x00, r.cfg.Address}}
		}
		return Result{Reply: ng}
	case 0x1A:
		return r.extCmd(a)
	case 0x1B: // tone frequencies: 00 repeater tone, 01 TSQL tone (3 bytes)
		if len(a) >= 1 && a[0] <= 0x01 {
			if len(a) == 1 {
				return Result{Reply: append([]byte{0x1B, a[0]}, r.tones[a[0]]...)}
			}
			if len(a) == 4 {
				if _, good := DecodeBCD(a[1:]); good {
					r.tones[a[0]] = append([]byte(nil), a[1:]...)
					return Result{Reply: ok}
				}
			}
		}
		return Result{Reply: ng}
	case 0x1C:
		return r.txCmd(a)
	case 0x1E: // TX band edges
		if len(a) == 1 && a[0] == 0x00 {
			return Result{Reply: []byte{0x1E, 0x00, ToBCD(len(TXRanges))}}
		}
		if len(a) == 2 && a[0] == 0x01 {
			n, good := FromBCD(a[1])
			if !good || n < 1 || n > len(TXRanges) {
				return Result{Reply: ng}
			}
			band := TXRanges[n-1]
			out := append([]byte{0x1E, 0x01, a[1]}, EncodeFreq(band.Min)...)
			out = append(out, 0x2D)
			return Result{Reply: append(out, EncodeFreq(band.Max)...)}
		}
		return Result{Reply: ng}
	case 0x21:
		return r.ritCmd(a)
	case 0x25: // frequency of the selected (00) or unselected (01) VFO
		if len(a) < 1 || a[0] > 1 {
			return Result{Reply: ng}
		}
		v := r.selVFO(a[0])
		if len(a) == 1 {
			return Result{Reply: append([]byte{0x25, a[0]}, EncodeFreq(v.Freq)...)}
		}
		f, good := DecodeFreq(a[1:])
		if !good || !r.rxOK(f) {
			return Result{Reply: ng}
		}
		if r.ptt && a[0] == 1 && r.split && !txOK(f) {
			return Result{Reply: ng}
		}
		v.Freq = f
		return Result{Reply: ok, Changed: a[0] == 0}
	case 0x26: // mode, data mode and filter of the selected (00) or unselected (01) VFO
		if len(a) < 1 || a[0] > 1 {
			return Result{Reply: ng}
		}
		v := r.selVFO(a[0])
		if len(a) == 1 {
			return Result{Reply: []byte{0x26, a[0], byte(v.Mode), b2b(v.Data), v.Filter}}
		}
		if len(a) != 4 || !validMode(Mode(a[1])) || a[2] > 1 || a[3] < 1 || a[3] > 3 || (a[2] == 1 && !dataCapable(Mode(a[1]))) {
			return Result{Reply: ng}
		}
		v.Mode, v.Data, v.Filter = Mode(a[1]), a[2] == 1, a[3]
		return Result{Reply: ok, Changed: a[0] == 0}
	}
	return Result{Reply: ng}
}

func (r *Radio) vfoCmd(a []byte) Result {
	if len(a) == 0 { // VFO mode
		if r.memMode {
			r.memMode = false
			return Result{Reply: ok, Changed: true}
		}
		return Result{Reply: ok}
	}
	if len(a) != 1 {
		return Result{Reply: ng}
	}
	switch a[0] {
	case 0x00, 0x01:
		r.memMode = false
		r.active = int(a[0])
		return Result{Reply: ok, Changed: true}
	case 0xA0: // A = B: copy the active VFO to the other
		*r.other() = *r.cur()
		return Result{Reply: ok}
	case 0xB0: // exchange
		r.vfo[0], r.vfo[1] = r.vfo[1], r.vfo[0]
		return Result{Reply: ok, Changed: true}
	}
	return Result{Reply: ng} // no main/sub receiver (D0, D1, D2) on this radio
}

func (r *Radio) levelCmd(a []byte) Result {
	if len(a) < 1 {
		return Result{Reply: ng}
	}
	sub := a[0]
	if _, known := levelDefaults[sub]; !known {
		return Result{Reply: ng}
	}
	if len(a) == 1 {
		return Result{Reply: append([]byte{0x14, sub}, EncodeLevel(r.levels[sub])...)}
	}
	v, good := DecodeLevel(a[1:])
	if !good {
		return Result{Reply: ng}
	}
	r.levels[sub] = v
	return Result{Reply: ok}
}

func (r *Radio) funcCmd(a []byte) Result {
	if len(a) < 1 {
		return Result{Reply: ng}
	}
	sub := a[0]
	max, known := funcMax[sub]
	if !known {
		return Result{Reply: ng}
	}
	if len(a) == 1 {
		return Result{Reply: []byte{0x16, sub, r.funcs[sub]}}
	}
	if len(a) != 2 || a[1] > max || (sub == 0x12 && a[1] == 0) {
		return Result{Reply: ng}
	}
	r.funcs[sub] = a[1]
	return Result{Reply: ok}
}

func (r *Radio) extCmd(a []byte) Result {
	if len(a) < 1 {
		return Result{Reply: ng}
	}
	switch a[0] {
	case 0x03: // filter width index of the current filter
		class, good := widthClass(r.cur().Mode)
		if !good {
			return Result{Reply: ng} // FM filters are fixed
		}
		k := widthKey{class, r.cur().Filter}
		if len(a) == 1 {
			return Result{Reply: []byte{0x1A, 0x03, ToBCD(r.widths[k])}}
		}
		n, good := FromBCD(a[1])
		limit := 40
		if class == 1 {
			limit = 49
		}
		if len(a) != 2 || !good || n > limit {
			return Result{Reply: ng}
		}
		r.widths[k] = n
		return Result{Reply: ok}
	case 0x04: // AGC time constant
		if len(a) == 1 {
			return Result{Reply: []byte{0x1A, 0x04, ToBCD(r.agcTC)}}
		}
		n, good := FromBCD(a[1])
		if len(a) != 2 || !good || n > 13 {
			return Result{Reply: ng}
		}
		r.agcTC = n
		return Result{Reply: ok}
	case 0x05: // menu settings: 1A 05 <item hi> <item lo> [value...]
		if len(a) < 3 {
			return Result{Reply: ng}
		}
		item, good := DecodeBCD(a[1:3])
		if !good || item < 1 || item > 200 {
			return Result{Reply: ng}
		}
		if len(a) == 3 {
			v, exists := r.menu[uint16(item)]
			if !exists {
				v = []byte{0x00}
			}
			return Result{Reply: append([]byte{0x1A, 0x05, a[1], a[2]}, v...)}
		}
		r.menu[uint16(item)] = append([]byte(nil), a[3:]...)
		return Result{Reply: ok}
	case 0x06: // data mode: 1A 06 <data 00/01> <filter 00 when off, 01..03 when on>
		v := r.cur()
		if len(a) == 1 {
			if !v.Data {
				return Result{Reply: []byte{0x1A, 0x06, 0x00, 0x00}}
			}
			return Result{Reply: []byte{0x1A, 0x06, 0x01, v.Filter}}
		}
		if len(a) != 3 {
			return Result{Reply: ng}
		}
		switch {
		case a[1] == 0x00 && a[2] == 0x00:
			v.Data = false
		case a[1] == 0x01 && a[2] >= 1 && a[2] <= 3 && dataCapable(v.Mode):
			v.Data = true
			v.Filter = a[2]
		default:
			return Result{Reply: ng}
		}
		return Result{Reply: ok, Changed: true}
	}
	return Result{Reply: ng}
}

func (r *Radio) txCmd(a []byte) Result {
	if len(a) < 1 {
		return Result{Reply: ng}
	}
	switch a[0] {
	case 0x00: // PTT / TX state
		if len(a) == 1 {
			return Result{Reply: []byte{0x1C, 0x00, b2b(r.transmitting())}}
		}
		if len(a) != 2 || a[1] > 1 {
			return Result{Reply: ng}
		}
		if a[1] == 1 {
			if r.tuning || !txOK(r.txFreq()) {
				return Result{Reply: ng} // the radio will not transmit outside its TX bands
			}
			r.ptt = true
		} else {
			r.ptt = false
		}
		return Result{Reply: ok}
	case 0x01: // antenna tuner: 00 off, 01 on, 02 tune
		if len(a) == 1 {
			state := b2b(r.tuner)
			if r.tuning {
				state = 0x02
			}
			return Result{Reply: []byte{0x1C, 0x01, state}}
		}
		if len(a) != 2 || a[1] > 2 {
			return Result{Reply: ng}
		}
		switch a[1] {
		case 0x00:
			r.tuner, r.tuning = false, false
		case 0x01:
			r.tuner = true
		case 0x02:
			if r.ptt || r.tuning || !txOK(r.txFreq()) {
				return Result{Reply: ng}
			}
			r.tuning = true
			r.tuneAt = r.cfg.Now()
		}
		return Result{Reply: ok}
	}
	return Result{Reply: ng}
}

// RIT/XIT: 21 00 offset (2 BCD bytes, least significant first, then sign 00 + / 01 -),
// 21 01 RIT on/off, 21 02 XIT (Icom: ⊿TX) on/off.
func (r *Radio) ritCmd(a []byte) Result {
	if len(a) < 1 {
		return Result{Reply: ng}
	}
	switch a[0] {
	case 0x00:
		if len(a) == 1 {
			n := r.ritHz
			sign := byte(0)
			if n < 0 {
				n, sign = -n, 1
			}
			return Result{Reply: []byte{0x21, 0x00, ToBCD(n % 100), ToBCD(n / 100), sign}}
		}
		if len(a) != 4 || a[3] > 1 {
			return Result{Reply: ng}
		}
		lo, ok1 := FromBCD(a[1])
		hi, ok2 := FromBCD(a[2])
		if !ok1 || !ok2 {
			return Result{Reply: ng}
		}
		n := hi*100 + lo
		if a[3] == 1 {
			n = -n
		}
		r.ritHz = n
		return Result{Reply: ok}
	case 0x01, 0x02:
		flag := &r.ritOn
		if a[0] == 0x02 {
			flag = &r.xitOn
		}
		if len(a) == 1 {
			return Result{Reply: []byte{0x21, a[0], b2b(*flag)}}
		}
		if len(a) != 2 || a[1] > 1 {
			return Result{Reply: ng}
		}
		*flag = a[1] == 1
		return Result{Reply: ok}
	}
	return Result{Reply: ng}
}

// ------------------------------------------------------------- helpers

func (r *Radio) rxOK(f uint64) bool { return f >= RXRange.Min && f <= RXRange.Max }

func txOK(f uint64) bool {
	_, in := TXBand(f)
	return in
}

func (r *Radio) setFreq(f uint64) { r.cur().Freq = f }

func (r *Radio) setMode(m Mode, filter byte) bool {
	if !validMode(m) || filter > 3 {
		return false
	}
	v := r.cur()
	v.Mode = m
	if filter != 0 {
		v.Filter = filter
	}
	if !dataCapable(m) {
		v.Data = false
	}
	return true
}

func (r *Radio) enterMemory(ch int) {
	if m, exists := r.memories[ch]; exists {
		r.memWork = m
	} else {
		r.memWork = *r.cur()
	}
	r.memMode = true
}

func (r *Radio) selVFO(which byte) *VFO {
	if which == 0 {
		return r.cur()
	}
	return r.other()
}

func filterArg(a []byte) byte {
	if len(a) >= 2 {
		return a[1]
	}
	return 0
}

func validMode(m Mode) bool {
	_, known := modeNames[m]
	return known
}

func dataCapable(m Mode) bool { return m == LSB || m == USB || m == AM || m == FM }

// widthClass groups modes that share a filter width table.
func widthClass(m Mode) (byte, bool) {
	switch m {
	case LSB, USB, CW, CWR, RTTY, RTTYR:
		return 0, true
	case AM:
		return 1, true
	}
	return 0, false
}

// WidthHz converts a 1A 03 index to hertz.
// SSB/CW/RTTY: 0..9 -> 50..500 Hz in 50 Hz steps, 10..40 -> 600..3600 Hz in 100 Hz steps.
// AM: 0..49 -> 200..10000 Hz in 200 Hz steps.
func WidthHz(class byte, index int) int {
	if class == 1 {
		return 200 + index*200
	}
	if index <= 9 {
		return 50 + index*50
	}
	return 600 + (index-10)*100
}

func b2b(v bool) byte {
	if v {
		return 1
	}
	return 0
}
