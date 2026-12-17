package wire

import (
	"bytes"
	"encoding/hex"
	"errors"
	"math"
	"reflect"
	"testing"
)

// A GetRequest for sysDescr.0 with community "public", as Net-SNMP sends it
// (request-id 0x1234), checked byte by byte.
const getSysDescr = "302702010104067075626c6963a01a02021234020100020100300e300c06082b060102010101000500"

func TestMarshalMatchesKnownBytes(t *testing.T) {
	m := Message{Version: Version2c, Community: []byte("public"), PDU: PDU{
		Type: GetRequest, RequestID: 0x1234,
		VarBinds: []VarBind{{Name: MustOID("1.3.6.1.2.1.1.1.0"), Value: NullValue()}},
	}}
	b, err := m.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(b); got != getSysDescr {
		t.Fatalf("got  %s\nwant %s", got, getSysDescr)
	}
}

func TestRoundTrip(t *testing.T) {
	values := []Value{
		Int(0), Int(-1), Int(127), Int(128), Int(-129), Int(math.MaxInt32), Int(math.MinInt32),
		Gauge(0), Gauge(255), Gauge(math.MaxUint32), Counter(1 << 31), Ticks(12345),
		{Kind: Counter64, Uint: math.MaxUint64}, String(""), String("radio"), OIDValue(MustOID("1.3.6.1.4.1.32473.2.1")),
		OIDValue(MustOID("2.999.1")), {Kind: IPAddress, Bytes: []byte{127, 0, 0, 1}}, NullValue(),
		Exception(NoSuchObject), Exception(NoSuchInstance), Exception(EndOfMibView),
	}
	for _, typ := range []PDUType{GetRequest, Response, SetRequest, GetBulkRequest, SNMPv2Trap} {
		p := PDU{Type: typ, RequestID: -42}
		if typ == GetBulkRequest {
			p.NonRepeaters, p.MaxRepetitions = 1, 10
		} else if typ == Response {
			p.ErrorStatus, p.ErrorIndex = WrongValue, 3
		}
		for i, v := range values {
			p.VarBinds = append(p.VarBinds, VarBind{Name: MustOID("1.3.6.1.4.1.32473.1").Append(uint32(i), 0, 4294967295), Value: v})
		}
		m := Message{Version: Version2c, Community: []byte("x"), PDU: p}
		b, err := m.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		got, err := Unmarshal(b)
		if err != nil {
			t.Fatalf("%s: %v", typ, err)
		}
		// Normalise nil vs empty slices before comparing.
		for i := range got.PDU.VarBinds {
			if got.PDU.VarBinds[i].Value.Bytes == nil && m.PDU.VarBinds[i].Value.Bytes != nil && len(m.PDU.VarBinds[i].Value.Bytes) == 0 {
				got.PDU.VarBinds[i].Value.Bytes = []byte{}
			}
		}
		if !reflect.DeepEqual(got, &m) {
			t.Fatalf("%s: round trip differs\n got %+v\nwant %+v", typ, got.PDU, m.PDU)
		}
	}
}

func TestIntegerEncodingIsMinimal(t *testing.T) {
	cases := map[int64]string{0: "00", 127: "7f", 128: "0080", -128: "80", -129: "ff7f", 256: "0100"}
	for v, want := range cases {
		if got := hex.EncodeToString(intBytes(v)); got != want {
			t.Errorf("%d: got %s want %s", v, got, want)
		}
	}
	if got := hex.EncodeToString(uintBytes(0xFFFFFFFF)); got != "00ffffffff" {
		t.Errorf("uint: got %s", got)
	}
}

func TestRejectsMalformed(t *testing.T) {
	good, _ := hex.DecodeString(getSysDescr)
	bad := map[string][]byte{
		"empty":            {},
		"truncated":        good[:len(good)-1],
		"trailing":         append(append([]byte{}, good...), 0),
		"indefinite":       {0x30, 0x80, 0, 0},
		"huge length":      {0x30, 0x84, 0xff, 0xff, 0xff, 0xff},
		"version 3":        mutate(good, 4, 3),
		"unknown pdu":      mutate(good, 13, 0xAF),
		"oid leading zero": withOID([]byte{0x2b, 0x80, 0x06, 0x01}),
		"oid ends in arc":  withOID([]byte{0x2b, 0x06, 0x81}),
		"oid empty":        withOID([]byte{}),
	}
	for name, b := range bad {
		if _, err := Unmarshal(b); err == nil {
			t.Errorf("%s: accepted", name)
		} else if !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: error does not wrap ErrMalformed: %v", name, err)
		}
	}
}

// withOID builds a GetRequest whose one name has this raw OID content.
func withOID(content []byte) []byte {
	vb := appendTLV(appendTLV(nil, byte(ObjectID), content), byte(Null), nil)
	list := appendTLV(nil, 0x30, appendTLV(nil, 0x30, vb))
	pdu := append(appendTLV(appendTLV(appendTLV(nil, 2, []byte{1}), 2, []byte{0}), 2, []byte{0}), list...)
	body := append(appendTLV(appendTLV(nil, 2, []byte{1}), 4, []byte("p")), appendTLV(nil, byte(GetRequest), pdu)...)
	return appendTLV(nil, 0x30, body)
}

func mutate(b []byte, i int, v byte) []byte {
	c := append([]byte(nil), b...)
	c[i] = v
	return c
}

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func TestOIDOrder(t *testing.T) {
	a, b := MustOID("1.3.6.1.2"), MustOID("1.3.6.1.10")
	if a.Compare(b) >= 0 || b.Compare(a) <= 0 || !a.Equal(MustOID(".1.3.6.1.2")) {
		t.Fatal("bad order")
	}
	if !MustOID("1.3.6.1.4.1").HasPrefix(MustOID("1.3.6")) || MustOID("1.3").HasPrefix(MustOID("1.3.6")) {
		t.Fatal("bad prefix")
	}
	for _, s := range []string{"", "1", "3.1", "1.40", "1.3.x", "1.3.99999999999"} {
		if _, err := ParseOID(s); err == nil {
			t.Errorf("ParseOID(%q) accepted", s)
		}
	}
}

func FuzzUnmarshal(f *testing.F) {
	f.Add(mustHex(getSysDescr))
	f.Add([]byte{0x30, 0x00})
	f.Fuzz(func(t *testing.T, b []byte) {
		m, err := Unmarshal(b)
		if err != nil {
			return
		}
		// Whatever parses must encode and parse back to the same thing.
		out, err := m.Marshal()
		if err != nil {
			return // e.g. a v1 message with values we never send
		}
		m2, err := Unmarshal(out)
		if err != nil {
			t.Fatalf("re-encoded message does not parse: %v", err)
		}
		out2, _ := m2.Marshal()
		if !bytes.Equal(out, out2) {
			t.Fatal("encoding is not stable")
		}
	})
}
