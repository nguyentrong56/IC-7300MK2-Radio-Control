package civ

import (
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net"
	"sync"
	"time"
)

// Server connects the radio to CI-V ports. Each port (TCP connection,
// virtual serial port) is like a controller on the radio's bus.
type Server struct {
	radio *Radio
	// Echo sends every received frame back first, like the CI-V bus
	// (IC-7300 menu: CI-V USB Echo Back).
	Echo bool
	// Transceive announces frequency and mode changes to the other ports
	// (IC-7300 menu: CI-V Transceive).
	Transceive bool
	// Baud > 0 slows replies to that line speed.
	Baud int
	// Log keeps recent traffic for GET /frames.
	Log *FrameLog

	mu     sync.Mutex
	ports  map[int]*port
	nextID int
	rngMu  sync.Mutex
	rng    *rand.Rand
}

type port struct {
	id   int
	name string
	mu   sync.Mutex
	w    io.Writer
}

func (p *port) write(b []byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, _ = p.w.Write(b)
}

// NewServer returns a server for the radio.
func NewServer(r *Radio, seed int64) *Server {
	return &Server{radio: r, Transceive: true, Log: NewFrameLog(500), ports: map[int]*port{}, rng: rand.New(rand.NewSource(seed))}
}

// Radio returns the simulated radio.
func (s *Server) Radio() *Radio { return s.radio }

// Serve runs one CI-V port until the connection fails or closes.
func (s *Server) Serve(name string, rw io.ReadWriter) error {
	p := s.addPort(name, rw)
	defer s.removePort(p)
	var dec Decoder
	buf := make([]byte, 512)
	for {
		n, err := rw.Read(buf)
		if n > 0 {
			for _, f := range dec.Feed(buf[:n]) {
				s.handle(p, f)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
	}
}

// ListenTCP accepts CI-V connections (raw bytes, as from a serial-to-network bridge).
func (s *Server) ListenTCP(l net.Listener) error {
	for {
		c, err := l.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer c.Close()
			_ = s.Serve("tcp "+c.RemoteAddr().String(), c)
		}()
	}
}

func (s *Server) handle(p *port, f Frame) {
	raw := f.Bytes()
	s.Log.add(p.name, "rx", raw)
	if s.Echo {
		p.write(raw)
	}
	addr := s.radio.Address()
	if (f.To != addr && f.To != BroadcastAddr) || f.From == addr {
		return // for another device on the bus, or our own announcement
	}
	faults := s.radio.Faults()
	if faults.Offline {
		return
	}
	var res Result
	if s.chance(faults.NGRate) {
		res = Result{Reply: ng}
	} else {
		res = s.radio.Handle(f.Payload)
	}
	if res.Reply != nil && f.To != BroadcastAddr {
		s.send(p, Frame{To: f.From, From: addr, Payload: res.Reply}.Bytes(), faults)
	}
	if res.Changed && s.Transceive {
		s.Announce(p)
	}
}

// Announce sends the operating frequency and mode to every port except one
// (CI-V transceive: 00 = frequency, 01 = mode).
func (s *Server) Announce(except *port) {
	if !s.Transceive {
		return
	}
	freq, mode, filter := s.radio.Operating()
	addr := s.radio.Address()
	msgs := [][]byte{
		Frame{To: BroadcastAddr, From: addr, Payload: append([]byte{0x00}, EncodeFreq(freq)...)}.Bytes(),
		Frame{To: BroadcastAddr, From: addr, Payload: []byte{0x01, byte(mode), filter}}.Bytes(),
	}
	s.mu.Lock()
	targets := make([]*port, 0, len(s.ports))
	for _, p := range s.ports {
		if p != except {
			targets = append(targets, p)
		}
	}
	s.mu.Unlock()
	for _, p := range targets {
		for _, m := range msgs {
			s.Log.add(p.name, "tx", m)
			p.write(m)
		}
	}
}

func (s *Server) send(p *port, b []byte, f Faults) {
	if f.DelayMs > 0 || f.JitterMs > 0 {
		d := f.DelayMs
		if f.JitterMs > 0 {
			d += s.intn(f.JitterMs + 1)
		}
		time.Sleep(time.Duration(d) * time.Millisecond)
	}
	if s.Baud > 0 {
		time.Sleep(time.Duration(len(b)*10) * time.Second / time.Duration(s.Baud))
	}
	switch {
	case s.chance(f.DropRate):
		s.Log.add(p.name, "drop", b)
		return
	case s.chance(f.CollisionRate):
		b = []byte{Jam, Jam, Jam}
	case s.chance(f.CorruptRate) && len(b) > 5:
		b = append([]byte(nil), b...)
		i := 4 + s.intn(len(b)-5) // a byte between the addresses and FD
		b[i] = 0xAA               // not valid BCD, not a framing byte
	}
	if s.chance(f.GarbageRate) {
		noise := []byte{0x13, 0x37, 0x00, 0x7F}
		b = append(noise[:1+s.intn(len(noise))], b...)
	}
	s.Log.add(p.name, "tx", b)
	p.write(b)
}

func (s *Server) chance(rate float64) bool {
	if rate <= 0 {
		return false
	}
	s.rngMu.Lock()
	defer s.rngMu.Unlock()
	return s.rng.Float64() < rate
}

func (s *Server) intn(n int) int {
	s.rngMu.Lock()
	defer s.rngMu.Unlock()
	return s.rng.Intn(n)
}

func (s *Server) addPort(name string, w io.Writer) *port {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextID++
	p := &port{id: s.nextID, name: fmt.Sprintf("%d %s", s.nextID, name), w: w}
	s.ports[p.id] = p
	return p
}

func (s *Server) removePort(p *port) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.ports, p.id)
}

// FrameLog keeps the most recent CI-V traffic.
type FrameLog struct {
	mu      sync.Mutex
	entries []LogEntry
	size    int
}

// LogEntry is one logged frame.
type LogEntry struct {
	Time time.Time `json:"time"`
	Port string    `json:"port"`
	Dir  string    `json:"dir"` // rx, tx, drop
	Hex  string    `json:"hex"`
}

// NewFrameLog keeps up to size entries.
func NewFrameLog(size int) *FrameLog { return &FrameLog{size: size} }

func (l *FrameLog) add(portName, dir string, b []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.entries = append(l.entries, LogEntry{Time: time.Now(), Port: portName, Dir: dir, Hex: fmt.Sprintf("% X", b)})
	if len(l.entries) > l.size {
		l.entries = l.entries[len(l.entries)-l.size:]
	}
}

// Recent returns up to n entries, oldest first (all when n <= 0).
func (l *FrameLog) Recent(n int) []LogEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	if n <= 0 || n > len(l.entries) {
		n = len(l.entries)
	}
	return append([]LogEntry(nil), l.entries[len(l.entries)-n:]...)
}
