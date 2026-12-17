package wire

import (
	"errors"
	"fmt"
	"math"
)

// Limits that keep a hostile packet from costing much.
const (
	maxMessage  = 65507 // largest UDP payload
	maxArcs     = 128   // RFC 2578: at most 128 sub-identifiers
	maxVarBinds = 512
)

// ErrMalformed wraps every decoding failure.
var ErrMalformed = errors.New("malformed SNMP message")

func malformed(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrMalformed, fmt.Sprintf(format, a...))
}

// ---------------------------------------------------------------- encoding

func appendLength(b []byte, n int) []byte {
	switch {
	case n < 0x80:
		return append(b, byte(n))
	case n <= 0xFF:
		return append(b, 0x81, byte(n))
	case n <= 0xFFFF:
		return append(b, 0x82, byte(n>>8), byte(n))
	default:
		return append(b, 0x83, byte(n>>16), byte(n>>8), byte(n))
	}
}

func appendTLV(b []byte, tag byte, content []byte) []byte {
	b = append(b, tag)
	b = appendLength(b, len(content))
	return append(b, content...)
}

// intBytes is the minimal two's complement encoding of v.
func intBytes(v int64) []byte {
	var out [8]byte
	n := 8
	for i := 7; i >= 0; i-- {
		out[i] = byte(v)
		v >>= 8
	}
	// Drop leading bytes that only repeat the sign.
	start := 0
	for start < n-1 {
		if (out[start] == 0x00 && out[start+1]&0x80 == 0) || (out[start] == 0xFF && out[start+1]&0x80 != 0) {
			start++
			continue
		}
		break
	}
	return out[start:]
}

// uintBytes encodes an unsigned value, with a leading zero if the top bit is set.
func uintBytes(v uint64) []byte {
	var out [9]byte
	for i := 8; i >= 1; i-- {
		out[i] = byte(v)
		v >>= 8
	}
	start := 1
	for start < 8 && out[start] == 0 {
		start++
	}
	if out[start]&0x80 != 0 {
		start--
	}
	return out[start:]
}

func oidBytes(o OID) ([]byte, error) {
	if len(o) < 2 || len(o) > maxArcs {
		return nil, fmt.Errorf("OID %s: need 2 to %d arcs", o, maxArcs)
	}
	if o[0] > 2 || (o[0] < 2 && o[1] > 39) {
		return nil, fmt.Errorf("OID %s: bad first arcs", o)
	}
	var b []byte
	b = appendBase128(b, uint64(o[0])*40+uint64(o[1]))
	for _, n := range o[2:] {
		b = appendBase128(b, uint64(n))
	}
	return b, nil
}

func appendBase128(b []byte, n uint64) []byte {
	var tmp [10]byte
	i := len(tmp) - 1
	tmp[i] = byte(n & 0x7F)
	for n >>= 7; n > 0; n >>= 7 {
		i--
		tmp[i] = byte(n&0x7F) | 0x80
	}
	return append(b, tmp[i:]...)
}

func appendValue(b []byte, v Value) ([]byte, error) {
	switch v.Kind {
	case Integer:
		if v.Int < math.MinInt32 || v.Int > math.MaxInt32 {
			return nil, fmt.Errorf("INTEGER %d does not fit Integer32", v.Int)
		}
		return appendTLV(b, byte(Integer), intBytes(v.Int)), nil
	case Counter32, Gauge32, TimeTicks:
		if v.Uint > math.MaxUint32 {
			return nil, fmt.Errorf("%s %d does not fit 32 bits", v.Kind, v.Uint)
		}
		return appendTLV(b, byte(v.Kind), uintBytes(v.Uint)), nil
	case Counter64:
		return appendTLV(b, byte(v.Kind), uintBytes(v.Uint)), nil
	case OctetString, Opaque:
		return appendTLV(b, byte(v.Kind), v.Bytes), nil
	case IPAddress:
		if len(v.Bytes) != 4 {
			return nil, errors.New("IpAddress needs 4 bytes")
		}
		return appendTLV(b, byte(v.Kind), v.Bytes), nil
	case ObjectID:
		ob, err := oidBytes(v.OID)
		if err != nil {
			return nil, err
		}
		return appendTLV(b, byte(ObjectID), ob), nil
	case Null, NoSuchObject, NoSuchInstance, EndOfMibView:
		return append(b, byte(v.Kind), 0), nil
	}
	return nil, fmt.Errorf("cannot encode %s", v.Kind)
}

// Marshal encodes the message.
func (m *Message) Marshal() ([]byte, error) {
	var vbs []byte
	for _, vb := range m.PDU.VarBinds {
		name, err := oidBytes(vb.Name)
		if err != nil {
			return nil, err
		}
		inner := appendTLV(nil, byte(ObjectID), name)
		inner, err = appendValue(inner, vb.Value)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", vb.Name, err)
		}
		vbs = appendTLV(vbs, 0x30, inner)
	}
	f1, f2 := int64(m.PDU.ErrorStatus), int64(m.PDU.ErrorIndex)
	if m.PDU.Type == GetBulkRequest {
		f1, f2 = int64(m.PDU.NonRepeaters), int64(m.PDU.MaxRepetitions)
	}
	var pdu []byte
	pdu = appendTLV(pdu, byte(Integer), intBytes(int64(m.PDU.RequestID)))
	pdu = appendTLV(pdu, byte(Integer), intBytes(f1))
	pdu = appendTLV(pdu, byte(Integer), intBytes(f2))
	pdu = appendTLV(pdu, 0x30, vbs)

	var body []byte
	body = appendTLV(body, byte(Integer), intBytes(int64(m.Version)))
	body = appendTLV(body, byte(OctetString), m.Community)
	body = appendTLV(body, byte(m.PDU.Type), pdu)
	out := appendTLV(nil, 0x30, body)
	if len(out) > maxMessage {
		return nil, fmt.Errorf("message of %d bytes is too big for UDP", len(out))
	}
	return out, nil
}

// ---------------------------------------------------------------- decoding

type decoder struct {
	b   []byte
	pos int
}

// next reads one TLV and returns its tag and content.
func (d *decoder) next() (byte, []byte, error) {
	if d.pos >= len(d.b) {
		return 0, nil, malformed("unexpected end at byte %d", d.pos)
	}
	tag := d.b[d.pos]
	if tag&0x1F == 0x1F {
		return 0, nil, malformed("multi-byte tag at byte %d", d.pos)
	}
	d.pos++
	if d.pos >= len(d.b) {
		return 0, nil, malformed("missing length at byte %d", d.pos)
	}
	l := int(d.b[d.pos])
	d.pos++
	if l&0x80 != 0 {
		n := l & 0x7F
		if n == 0 {
			return 0, nil, malformed("indefinite length at byte %d", d.pos-1)
		}
		if n > 3 || d.pos+n > len(d.b) {
			return 0, nil, malformed("bad length at byte %d", d.pos-1)
		}
		l = 0
		for i := 0; i < n; i++ {
			l = l<<8 | int(d.b[d.pos])
			d.pos++
		}
	}
	if l > len(d.b)-d.pos {
		return 0, nil, malformed("length %d runs past the end at byte %d", l, d.pos)
	}
	c := d.b[d.pos : d.pos+l]
	d.pos += l
	return tag, c, nil
}

func (d *decoder) expect(tag byte, what string) ([]byte, error) {
	t, c, err := d.next()
	if err != nil {
		return nil, err
	}
	if t != tag {
		return nil, malformed("%s: tag 0x%02X, want 0x%02X", what, t, tag)
	}
	return c, nil
}

func (d *decoder) done() bool { return d.pos >= len(d.b) }

func parseInt(c []byte) (int64, error) {
	if len(c) == 0 || len(c) > 8 {
		return 0, malformed("INTEGER of %d bytes", len(c))
	}
	v := int64(int8(c[0]))
	for _, x := range c[1:] {
		v = v<<8 | int64(x)
	}
	return v, nil
}

func parseUint(c []byte, max uint64) (uint64, error) {
	if len(c) == 0 || len(c) > 9 || (len(c) == 9 && c[0] != 0) {
		return 0, malformed("unsigned of %d bytes", len(c))
	}
	if c[0]&0x80 != 0 {
		return 0, malformed("negative unsigned value")
	}
	var v uint64
	for _, x := range c {
		v = v<<8 | uint64(x)
	}
	if v > max {
		return 0, malformed("unsigned value %d out of range", v)
	}
	return v, nil
}

func parseOID(c []byte) (OID, error) {
	if len(c) == 0 {
		return nil, malformed("empty OID")
	}
	var arcs []uint64
	var n uint64
	for i, x := range c {
		if n == 0 && x == 0x80 {
			return nil, malformed("OID arc with a leading zero")
		}
		if n > math.MaxUint32>>7 && i > 0 {
			return nil, malformed("OID arc too large")
		}
		n = n<<7 | uint64(x&0x7F)
		if x&0x80 == 0 {
			arcs = append(arcs, n)
			n = 0
			if len(arcs) > maxArcs {
				return nil, malformed("OID longer than %d arcs", maxArcs)
			}
		}
	}
	if c[len(c)-1]&0x80 != 0 {
		return nil, malformed("OID ends inside an arc")
	}
	first := arcs[0]
	var o OID
	switch {
	case first < 40:
		o = OID{0, uint32(first)}
	case first < 80:
		o = OID{1, uint32(first - 40)}
	default:
		if first-80 > math.MaxUint32 {
			return nil, malformed("OID arc too large")
		}
		o = OID{2, uint32(first - 80)}
	}
	for _, a := range arcs[1:] {
		if a > math.MaxUint32 {
			return nil, malformed("OID arc too large")
		}
		o = append(o, uint32(a))
	}
	if len(o) > maxArcs {
		return nil, malformed("OID longer than %d arcs", maxArcs)
	}
	return o, nil
}

func parseValue(tag byte, c []byte) (Value, error) {
	k := Kind(tag)
	switch k {
	case Integer:
		v, err := parseInt(c)
		if err != nil {
			return Value{}, err
		}
		if v < math.MinInt32 || v > math.MaxInt32 {
			return Value{}, malformed("INTEGER %d out of range", v)
		}
		return Int(v), nil
	case Counter32, Gauge32, TimeTicks:
		v, err := parseUint(c, math.MaxUint32)
		return Value{Kind: k, Uint: v}, err
	case Counter64:
		v, err := parseUint(c, math.MaxUint64)
		return Value{Kind: k, Uint: v}, err
	case OctetString, Opaque:
		return Value{Kind: k, Bytes: append([]byte(nil), c...)}, nil
	case IPAddress:
		if len(c) != 4 {
			return Value{}, malformed("IpAddress of %d bytes", len(c))
		}
		return Value{Kind: k, Bytes: append([]byte(nil), c...)}, nil
	case ObjectID:
		o, err := parseOID(c)
		return Value{Kind: k, OID: o}, err
	case Null, NoSuchObject, NoSuchInstance, EndOfMibView:
		if len(c) != 0 {
			return Value{}, malformed("%s with content", k)
		}
		return Value{Kind: k}, nil
	}
	return Value{}, malformed("unknown value tag 0x%02X", tag)
}

// Unmarshal decodes one message. Trailing bytes are an error.
func Unmarshal(b []byte) (*Message, error) {
	if len(b) > maxMessage {
		return nil, malformed("message of %d bytes", len(b))
	}
	top := &decoder{b: b}
	body, err := top.expect(0x30, "message")
	if err != nil {
		return nil, err
	}
	if !top.done() {
		return nil, malformed("trailing bytes after the message")
	}
	d := &decoder{b: body}
	vc, err := d.expect(byte(Integer), "version")
	if err != nil {
		return nil, err
	}
	ver, err := parseInt(vc)
	if err != nil {
		return nil, err
	}
	if ver != Version1 && ver != Version2c {
		return nil, malformed("version %d not supported", ver)
	}
	community, err := d.expect(byte(OctetString), "community")
	if err != nil {
		return nil, err
	}
	tag, pc, err := d.next()
	if err != nil {
		return nil, err
	}
	if !d.done() {
		return nil, malformed("trailing bytes after the PDU")
	}
	t := PDUType(tag)
	switch t {
	case GetRequest, GetNextRequest, Response, SetRequest, GetBulkRequest, InformRequest, SNMPv2Trap, Report:
	default:
		return nil, malformed("unknown PDU tag 0x%02X", tag)
	}
	m := &Message{Version: int(ver), Community: append([]byte(nil), community...), PDU: PDU{Type: t}}
	pd := &decoder{b: pc}
	var f [3]int64
	for i, what := range []string{"request-id", "error-status", "error-index"} {
		c, err := pd.expect(byte(Integer), what)
		if err != nil {
			return nil, err
		}
		if f[i], err = parseInt(c); err != nil {
			return nil, err
		}
		if f[i] < math.MinInt32 || f[i] > math.MaxInt32 {
			return nil, malformed("%s out of range", what)
		}
	}
	m.PDU.RequestID = int32(f[0])
	if t == GetBulkRequest {
		if f[1] < 0 || f[2] < 0 {
			return nil, malformed("negative non-repeaters or max-repetitions")
		}
		m.PDU.NonRepeaters, m.PDU.MaxRepetitions = int(f[1]), int(f[2])
	} else {
		if f[1] < 0 || f[1] > 18 || f[2] < 0 {
			return nil, malformed("bad error-status or error-index")
		}
		m.PDU.ErrorStatus, m.PDU.ErrorIndex = ErrorStatus(f[1]), int(f[2])
	}
	list, err := pd.expect(0x30, "variable-bindings")
	if err != nil {
		return nil, err
	}
	if !pd.done() {
		return nil, malformed("trailing bytes in the PDU")
	}
	ld := &decoder{b: list}
	for !ld.done() {
		if len(m.PDU.VarBinds) >= maxVarBinds {
			return nil, malformed("more than %d variable bindings", maxVarBinds)
		}
		vbc, err := ld.expect(0x30, "variable binding")
		if err != nil {
			return nil, err
		}
		vd := &decoder{b: vbc}
		nc, err := vd.expect(byte(ObjectID), "name")
		if err != nil {
			return nil, err
		}
		name, err := parseOID(nc)
		if err != nil {
			return nil, err
		}
		vt, vcnt, err := vd.next()
		if err != nil {
			return nil, err
		}
		if !vd.done() {
			return nil, malformed("trailing bytes in a variable binding")
		}
		val, err := parseValue(vt, vcnt)
		if err != nil {
			return nil, err
		}
		m.PDU.VarBinds = append(m.PDU.VarBinds, VarBind{Name: name, Value: val})
	}
	return m, nil
}
