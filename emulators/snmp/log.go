package snmp

import (
	"math/rand"
	"sync"
	"time"

	"radiocontrol/emulators/snmp/wire"
)

// PDUEntry is one logged PDU.
type PDUEntry struct {
	Time      time.Time `json:"time"`
	Dir       string    `json:"dir"` // "in" or "out"
	Type      string    `json:"type,omitempty"`
	RequestID int32     `json:"request_id"`
	Error     string    `json:"error,omitempty"`
	VarBinds  []string  `json:"varbinds,omitempty"`
	Note      string    `json:"note,omitempty"`
}

// PDULog keeps the most recent PDUs for the control API.
type PDULog struct {
	mu   sync.Mutex
	size int
	ring []PDUEntry
}

// NewPDULog keeps up to size entries.
func NewPDULog(size int) *PDULog { return &PDULog{size: size} }

// Add records a PDU (p may be nil for packets that did not parse).
func (l *PDULog) Add(dir string, p *wire.PDU, note string) {
	e := PDUEntry{Time: time.Now(), Dir: dir, Note: note}
	if p != nil {
		e.Type, e.RequestID = p.Type.String(), p.RequestID
		if p.Type == wire.Response && p.ErrorStatus != wire.NoError {
			e.Error = p.ErrorStatus.String()
		}
		for _, vb := range p.VarBinds {
			e.VarBinds = append(e.VarBinds, vb.Name.String()+" = "+vb.Value.String())
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ring = append(l.ring, e)
	if len(l.ring) > l.size {
		l.ring = l.ring[len(l.ring)-l.size:]
	}
}

// Recent returns up to n entries, oldest first (all if n <= 0).
func (l *PDULog) Recent(n int) []PDUEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	if n <= 0 || n > len(l.ring) {
		n = len(l.ring)
	}
	return append([]PDUEntry(nil), l.ring[len(l.ring)-n:]...)
}

func newLockedRand(seed int64) func() float64 {
	var mu sync.Mutex
	r := rand.New(rand.NewSource(seed))
	return func() float64 {
		mu.Lock()
		defer mu.Unlock()
		return r.Float64()
	}
}
