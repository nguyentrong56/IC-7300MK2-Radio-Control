// Package wire encodes and decodes SNMPv2c messages (RFC 3416) in BER
// (X.690). It is the one SNMP codec on the Go side: the SNMP emulator, the
// conformance suite and the tests use it. It implements what an SNMPv2c
// agent and manager need, no more, and refuses anything malformed rather
// than guessing.
package wire

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Kind is the BER tag of a value in a variable binding.
type Kind byte

// Value kinds (SNMPv2-SMI and RFC 3416 exceptions).
const (
	Integer        Kind = 0x02 // Integer32 and enumerated INTEGER
	OctetString    Kind = 0x04
	Null           Kind = 0x05
	ObjectID       Kind = 0x06
	IPAddress      Kind = 0x40
	Counter32      Kind = 0x41
	Gauge32        Kind = 0x42 // also Unsigned32
	TimeTicks      Kind = 0x43
	Opaque         Kind = 0x44
	Counter64      Kind = 0x46
	NoSuchObject   Kind = 0x80
	NoSuchInstance Kind = 0x81
	EndOfMibView   Kind = 0x82
)

var kindNames = map[Kind]string{
	Integer: "INTEGER", OctetString: "OCTET STRING", Null: "NULL", ObjectID: "OBJECT IDENTIFIER",
	IPAddress: "IpAddress", Counter32: "Counter32", Gauge32: "Gauge32", TimeTicks: "TimeTicks",
	Opaque: "Opaque", Counter64: "Counter64", NoSuchObject: "noSuchObject",
	NoSuchInstance: "noSuchInstance", EndOfMibView: "endOfMibView",
}

func (k Kind) String() string {
	if s, ok := kindNames[k]; ok {
		return s
	}
	return fmt.Sprintf("tag 0x%02X", byte(k))
}

// IsException reports whether the kind is one of the three "no value" answers.
func (k Kind) IsException() bool { return k == NoSuchObject || k == NoSuchInstance || k == EndOfMibView }

// PDUType is the context-specific tag of a PDU.
type PDUType byte

// PDU types.
const (
	GetRequest     PDUType = 0xA0
	GetNextRequest PDUType = 0xA1
	Response       PDUType = 0xA2
	SetRequest     PDUType = 0xA3
	GetBulkRequest PDUType = 0xA5
	InformRequest  PDUType = 0xA6
	SNMPv2Trap     PDUType = 0xA7
	Report         PDUType = 0xA8
)

func (t PDUType) String() string {
	switch t {
	case GetRequest:
		return "GetRequest"
	case GetNextRequest:
		return "GetNextRequest"
	case Response:
		return "Response"
	case SetRequest:
		return "SetRequest"
	case GetBulkRequest:
		return "GetBulkRequest"
	case InformRequest:
		return "InformRequest"
	case SNMPv2Trap:
		return "SNMPv2-Trap"
	case Report:
		return "Report"
	}
	return fmt.Sprintf("PDU 0x%02X", byte(t))
}

// ErrorStatus is a PDU's error-status (RFC 3416).
type ErrorStatus int

// Error statuses.
const (
	NoError             ErrorStatus = 0
	TooBig              ErrorStatus = 1
	NoSuchName          ErrorStatus = 2
	BadValue            ErrorStatus = 3
	ReadOnly            ErrorStatus = 4
	GenErr              ErrorStatus = 5
	NoAccess            ErrorStatus = 6
	WrongType           ErrorStatus = 7
	WrongLength         ErrorStatus = 8
	WrongEncoding       ErrorStatus = 9
	WrongValue          ErrorStatus = 10
	NoCreation          ErrorStatus = 11
	InconsistentValue   ErrorStatus = 12
	ResourceUnavailable ErrorStatus = 13
	CommitFailed        ErrorStatus = 14
	UndoFailed          ErrorStatus = 15
	AuthorizationError  ErrorStatus = 16
	NotWritable         ErrorStatus = 17
	InconsistentName    ErrorStatus = 18
)

var statusNames = []string{"noError", "tooBig", "noSuchName", "badValue", "readOnly", "genErr", "noAccess",
	"wrongType", "wrongLength", "wrongEncoding", "wrongValue", "noCreation", "inconsistentValue",
	"resourceUnavailable", "commitFailed", "undoFailed", "authorizationError", "notWritable", "inconsistentName"}

func (s ErrorStatus) String() string {
	if s >= 0 && int(s) < len(statusNames) {
		return statusNames[s]
	}
	return "error-status " + strconv.Itoa(int(s))
}

// Version numbers in the message header.
const (
	Version1  = 0
	Version2c = 1
)

// OID is an object identifier.
type OID []uint32

// ParseOID reads "1.3.6.1.2.1.1.1.0" (a leading dot is allowed).
func ParseOID(s string) (OID, error) {
	s = strings.TrimPrefix(strings.TrimSpace(s), ".")
	if s == "" {
		return nil, errors.New("empty OID")
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > maxArcs {
		return nil, fmt.Errorf("OID %q: need 2 to %d arcs", s, maxArcs)
	}
	o := make(OID, len(parts))
	for i, p := range parts {
		n, err := strconv.ParseUint(p, 10, 32)
		if err != nil {
			return nil, fmt.Errorf("OID %q: %w", s, err)
		}
		o[i] = uint32(n)
	}
	if o[0] > 2 || (o[0] < 2 && o[1] > 39) {
		return nil, fmt.Errorf("OID %q: bad first arcs", s)
	}
	return o, nil
}

// MustOID is ParseOID for constants.
func MustOID(s string) OID {
	o, err := ParseOID(s)
	if err != nil {
		panic(err)
	}
	return o
}

func (o OID) String() string {
	var b strings.Builder
	for i, n := range o {
		if i > 0 {
			b.WriteByte('.')
		}
		b.WriteString(strconv.FormatUint(uint64(n), 10))
	}
	return b.String()
}

// Compare orders OIDs lexicographically, as GETNEXT walks them.
func (o OID) Compare(p OID) int {
	for i := 0; i < len(o) && i < len(p); i++ {
		if o[i] != p[i] {
			if o[i] < p[i] {
				return -1
			}
			return 1
		}
	}
	switch {
	case len(o) < len(p):
		return -1
	case len(o) > len(p):
		return 1
	}
	return 0
}

// Equal reports whether two OIDs are the same.
func (o OID) Equal(p OID) bool { return o.Compare(p) == 0 }

// HasPrefix reports whether p is a prefix of o.
func (o OID) HasPrefix(p OID) bool { return len(o) >= len(p) && OID(o[:len(p)]).Equal(p) }

// Append returns o followed by arcs (a new slice).
func (o OID) Append(arcs ...uint32) OID {
	out := make(OID, 0, len(o)+len(arcs))
	return append(append(out, o...), arcs...)
}

// Value is a typed value in a variable binding.
type Value struct {
	Kind  Kind
	Int   int64  // Integer
	Uint  uint64 // Counter32, Gauge32, TimeTicks, Counter64
	Bytes []byte // OctetString, IPAddress, Opaque
	OID   OID    // ObjectID
}

// Constructors.
func Int(v int64) Value     { return Value{Kind: Integer, Int: v} }
func Gauge(v uint64) Value  { return Value{Kind: Gauge32, Uint: v} }
func Counter(v uint64) Value { return Value{Kind: Counter32, Uint: v} }
func Ticks(v uint64) Value  { return Value{Kind: TimeTicks, Uint: v} }
func String(s string) Value { return Value{Kind: OctetString, Bytes: []byte(s)} }
func OIDValue(o OID) Value  { return Value{Kind: ObjectID, OID: o} }
func NullValue() Value      { return Value{Kind: Null} }
func Exception(k Kind) Value { return Value{Kind: k} }

// TruthValue (SNMPv2-TC): true(1), false(2).
func Truth(b bool) Value {
	if b {
		return Int(1)
	}
	return Int(2)
}

func (v Value) String() string {
	switch v.Kind {
	case Integer:
		return strconv.FormatInt(v.Int, 10)
	case Counter32, Gauge32, TimeTicks, Counter64:
		return v.Kind.String() + ": " + strconv.FormatUint(v.Uint, 10)
	case OctetString:
		return strconv.Quote(string(v.Bytes))
	case ObjectID:
		return v.OID.String()
	}
	return v.Kind.String()
}

// VarBind is one name and its value.
type VarBind struct {
	Name  OID
	Value Value
}

// PDU is a protocol data unit. For GetBulkRequest, NonRepeaters and
// MaxRepetitions travel in the error-status and error-index fields.
type PDU struct {
	Type           PDUType
	RequestID      int32
	ErrorStatus    ErrorStatus
	ErrorIndex     int
	NonRepeaters   int
	MaxRepetitions int
	VarBinds       []VarBind
}

// Message is an SNMPv1 or v2c message.
type Message struct {
	Version   int
	Community []byte
	PDU       PDU
}
