package civ

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// connect attaches a new controller to the server through an in-memory pipe.
func connect(t *testing.T, s *Server, name string) (*Client, net.Conn) {
	t.Helper()
	a, b := net.Pipe()
	go func() { _ = s.Serve(name, b) }()
	t.Cleanup(func() { a.Close(); b.Close() })
	return NewClient(a, s.Radio().Address()), a
}

func TestServerRoundTrip(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	c, _ := connect(t, s, "test")
	data, err := c.Read(0x03)
	if err != nil {
		t.Fatal(err)
	}
	if f, _ := DecodeFreq(data); f != 14_200_000 {
		t.Fatalf("freq %d", f)
	}
	if err := c.Set(append([]byte{0x05}, EncodeFreq(7_200_000)...)...); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Do(0x14, 0x7F); !errors.Is(err, ErrNG) {
		t.Fatalf("unknown level: %v", err)
	}
	if len(s.Log.Recent(0)) < 6 {
		t.Errorf("log has %d entries", len(s.Log.Recent(0)))
	}
}

func TestTransceiveAnnouncesToOtherPorts(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	a, _ := connect(t, s, "a")
	b, _ := connect(t, s, "b")
	if _, err := b.Read(0x03); err != nil { // make sure b is attached
		t.Fatal(err)
	}
	if err := a.Set(append([]byte{0x05}, EncodeFreq(10_136_000)...)...); err != nil {
		t.Fatal(err)
	}
	got := map[byte]Frame{}
	timeout := time.After(time.Second)
	for len(got) < 2 {
		select {
		case f := <-b.Announced:
			got[f.Payload[0]] = f
		case <-timeout:
			t.Fatalf("announcements: %v", got)
		}
	}
	if f, _ := DecodeFreq(got[0x00].Payload[1:]); f != 10_136_000 {
		t.Errorf("announced %d", f)
	}
	select {
	case f := <-a.Announced:
		t.Errorf("the port that made the change got %v", f)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestEcho(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	s.Echo = true
	_, conn := connect(t, s, "echo")
	// Read raw bytes: our frame comes back before the reply.
	// (The client ignores echoes, so talk to the pipe directly.)
	_ = conn // the client's reader owns conn; use a separate pipe instead
	a, b := net.Pipe()
	defer a.Close()
	go func() { _ = s.Serve("raw", b) }()
	req := Frame{To: 0xB6, From: 0xE0, Payload: []byte{0x19, 0x00}}.Bytes()
	go func() { _, _ = a.Write(req) }()
	want := append(append([]byte(nil), req...), Frame{To: 0xE0, From: 0xB6, Payload: []byte{0x19, 0x00, 0xB6}}.Bytes()...)
	got := make([]byte, len(want))
	_ = a.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := io.ReadFull(a, got); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("got % X (%v), want % X", got, err, want)
	}
}

func TestFaults(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	c, _ := connect(t, s, "test")
	c.Timeout = 100 * time.Millisecond

	r.SetFaults(Faults{Offline: true})
	if _, err := c.Do(0x03); !errors.Is(err, ErrTimeout) {
		t.Errorf("offline: %v", err)
	}
	r.SetFaults(Faults{NGRate: 1})
	if err := c.Set(append([]byte{0x05}, EncodeFreq(7_000_000)...)...); !errors.Is(err, ErrNG) {
		t.Errorf("ng: %v", err)
	}
	if r.State().Operating.FreqHz == 7_000_000 {
		t.Error("an NG'd command was executed")
	}
	r.SetFaults(Faults{DropRate: 1})
	if _, err := c.Do(0x03); !errors.Is(err, ErrTimeout) {
		t.Errorf("drop: %v", err)
	}
	r.SetFaults(Faults{CorruptRate: 1})
	if data, err := c.Read(0x03); err == nil {
		if _, ok := DecodeFreq(data); ok {
			t.Errorf("corrupt reply decoded cleanly: % X", data)
		}
	}
	r.SetFaults(Faults{CollisionRate: 1})
	if _, err := c.Do(0x03); !errors.Is(err, ErrTimeout) {
		t.Errorf("collision: %v", err)
	}
	r.SetFaults(Faults{GarbageRate: 1, DelayMs: 20})
	start := time.Now()
	if _, err := c.Read(0x03); err != nil {
		t.Errorf("garbage before a reply should be skipped: %v", err)
	}
	if time.Since(start) < 20*time.Millisecond {
		t.Error("delay not applied")
	}
	r.SetFaults(Faults{})
	if _, err := c.Read(0x03); err != nil {
		t.Error(err)
	}
}

func TestBroadcastAndOtherAddresses(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	a, b := net.Pipe()
	defer a.Close()
	go func() { _ = s.Serve("raw", b) }()
	// To another radio: ignored. Broadcast: executed, not answered.
	go func() {
		_, _ = a.Write(Frame{To: 0x94, From: 0xE0, Payload: append([]byte{0x05}, EncodeFreq(3_500_000)...)}.Bytes())
		_, _ = a.Write(Frame{To: 0x00, From: 0xE0, Payload: append([]byte{0x00}, EncodeFreq(3_600_000)...)}.Bytes())
	}()
	_ = a.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	buf := make([]byte, 64)
	if n, _ := a.Read(buf); n > 0 {
		t.Errorf("unexpected bytes % X", buf[:n])
	}
	deadline := time.Now().Add(time.Second)
	for r.State().Operating.FreqHz != 3_600_000 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if f := r.State().Operating.FreqHz; f != 3_600_000 {
		t.Errorf("freq %d", f)
	}
}

func TestControlAPI(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	listener, _ := connect(t, s, "listener")
	if _, err := listener.Read(0x03); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	res, err := http.Post(ts.URL+"/panel", "application/json", strings.NewReader(`{"freq_hz": 18100000, "mode": "USB", "data": true}`))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("panel: %v %v", res, err)
	}
	var st StateView
	_ = json.NewDecoder(res.Body).Decode(&st)
	res.Body.Close()
	if st.Operating.FreqHz != 18_100_000 || !st.Operating.Data {
		t.Errorf("state %+v", st.Operating)
	}
	select {
	case f := <-listener.Announced:
		if f.Payload[0] != 0x00 {
			t.Errorf("announcement %v", f)
		}
	case <-time.After(time.Second):
		t.Error("panel change not announced")
	}

	res, _ = http.Post(ts.URL+"/panel", "application/json", strings.NewReader(`{"mode": "PSK"}`))
	if res.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("bad mode: %d", res.StatusCode)
	}
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/faults", strings.NewReader(`{"drop_rate": 0.5}`))
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != 200 {
		t.Fatalf("faults: %v", err)
	}
	if r.Faults().DropRate != 0.5 {
		t.Error("fault not set")
	}
	if res, _ := http.Post(ts.URL+"/reset", "", nil); res.StatusCode != 200 || r.Faults().DropRate != 0 {
		t.Error("reset")
	}
	if res, _ := http.Get(ts.URL + "/frames?n=2"); res.StatusCode != 200 {
		t.Error("frames")
	}
}
