package snmp

import (
	"bytes"
	"errors"
	"net"
	"sync"
	"time"

	"radiocontrol/emulators/snmp/wire"
)

// Limits on what one request may ask for.
const (
	maxRepetitions = 64
	maxResponse    = 1452 // stay inside one Ethernet frame, as small agents do
)

// Agent answers SNMPv2c requests for a Radio.
type Agent struct {
	radio *Radio
	read  []byte
	write []byte
	Log   *PDULog

	mu       sync.Mutex
	rng      func() float64
	counters Counters
}

// Counters are the agent's statistics (a subset of SNMPv2-MIB snmp group).
type Counters struct {
	InPkts            uint64 `json:"in_pkts"`
	InBadVersions     uint64 `json:"in_bad_versions"`
	InBadCommunity    uint64 `json:"in_bad_community_names"`
	InBadCommunityUse uint64 `json:"in_bad_community_uses"`
	InASNParseErrs    uint64 `json:"in_asn_parse_errs"`
	OutPkts           uint64 `json:"out_pkts"`
	Dropped           uint64 `json:"dropped_by_fault"`
}

// NewAgent makes an agent. readCommunity may read; writeCommunity may read
// and write. An empty writeCommunity makes the radio read-only.
func NewAgent(r *Radio, readCommunity, writeCommunity string, seed int64) *Agent {
	rng := newLockedRand(seed)
	return &Agent{radio: r, read: []byte(readCommunity), write: []byte(writeCommunity), Log: NewPDULog(200), rng: rng}
}

// Counters returns the statistics.
func (a *Agent) Counters() Counters {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.counters
}

func (a *Agent) count(f func(c *Counters)) {
	a.mu.Lock()
	f(&a.counters)
	a.mu.Unlock()
}

// Serve answers requests on a UDP socket until it is closed.
func (a *Agent) Serve(conn net.PacketConn) error {
	buf := make([]byte, 65535)
	for {
		n, from, err := conn.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		req := append([]byte(nil), buf[:n]...)
		reply, delay := a.Handle(req)
		if reply == nil {
			continue
		}
		if delay > 0 {
			go func() {
				time.Sleep(delay)
				_, _ = conn.WriteTo(reply, from)
			}()
			continue
		}
		_, _ = conn.WriteTo(reply, from)
	}
}

// Handle answers one datagram. It returns nil when the request gets no
// answer, as SNMP requires for bad communities and unparsable packets.
func (a *Agent) Handle(pkt []byte) ([]byte, time.Duration) {
	a.count(func(c *Counters) { c.InPkts++ })
	msg, err := wire.Unmarshal(pkt)
	if err != nil {
		a.count(func(c *Counters) { c.InASNParseErrs++ })
		a.Log.Add("in", nil, err.Error())
		return nil, 0
	}
	if msg.Version != wire.Version2c {
		a.count(func(c *Counters) { c.InBadVersions++ })
		return nil, 0
	}
	canRead := len(a.read) > 0 && bytes.Equal(msg.Community, a.read)
	canWrite := len(a.write) > 0 && bytes.Equal(msg.Community, a.write)
	if !canRead && !canWrite {
		a.count(func(c *Counters) { c.InBadCommunity++ })
		a.Log.Add("in", &msg.PDU, "bad community: dropped")
		return nil, 0
	}
	a.Log.Add("in", &msg.PDU, "")

	f := a.radio.Faults()
	if f.Offline || (f.DropRate > 0 && a.rng() < f.DropRate) {
		a.count(func(c *Counters) { c.Dropped++ })
		return nil, 0
	}
	var resp wire.PDU
	switch msg.PDU.Type {
	case wire.GetRequest:
		resp = a.get(&msg.PDU)
	case wire.GetNextRequest:
		resp = a.getNext(&msg.PDU)
	case wire.GetBulkRequest:
		resp = a.getBulk(&msg.PDU)
	case wire.SetRequest:
		if !canWrite {
			a.count(func(c *Counters) { c.InBadCommunityUse++ })
			resp = errorResponse(&msg.PDU, wire.NoAccess, 1)
		} else if f.GenErrRate > 0 && a.rng() < f.GenErrRate {
			resp = errorResponse(&msg.PDU, wire.GenErr, 1)
		} else {
			resp = a.set(&msg.PDU)
		}
	default:
		return nil, 0 // not a request an agent answers
	}
	resp.Type, resp.RequestID = wire.Response, msg.PDU.RequestID
	out := wire.Message{Version: wire.Version2c, Community: msg.Community, PDU: resp}
	b, err := out.Marshal()
	if err == nil && len(b) > maxResponse {
		err = errors.New("too big")
	}
	if err != nil {
		tb := errorResponse(&msg.PDU, wire.TooBig, 0)
		tb.Type, tb.RequestID, tb.VarBinds = wire.Response, msg.PDU.RequestID, nil
		out.PDU = tb
		if b, err = out.Marshal(); err != nil {
			return nil, 0
		}
	}
	a.Log.Add("out", &out.PDU, "")
	a.count(func(c *Counters) { c.OutPkts++ })
	delay := time.Duration(f.DelayMs) * time.Millisecond
	if f.JitterMs > 0 {
		delay += time.Duration(a.rng()*float64(f.JitterMs)) * time.Millisecond
	}
	return b, delay
}

func errorResponse(req *wire.PDU, st wire.ErrorStatus, index int) wire.PDU {
	return wire.PDU{ErrorStatus: st, ErrorIndex: index, VarBinds: append([]wire.VarBind(nil), req.VarBinds...)}
}

// snapshot runs f with the radio locked and its physics current.
func (a *Agent) snapshot(f func(m Meters)) {
	r := a.radio
	r.mu.Lock()
	r.advance()
	m := r.meters()
	f(m)
	r.mu.Unlock()
}

func (a *Agent) get(req *wire.PDU) wire.PDU {
	var resp wire.PDU
	a.snapshot(func(m Meters) {
		for _, vb := range req.VarBinds {
			if o, ok := lookup(vb.Name); ok {
				resp.VarBinds = append(resp.VarBinds, wire.VarBind{Name: vb.Name, Value: o.get(a.radio, m)})
			} else if isObjectType(vb.Name) {
				resp.VarBinds = append(resp.VarBinds, wire.VarBind{Name: vb.Name, Value: wire.Exception(wire.NoSuchInstance)})
			} else {
				resp.VarBinds = append(resp.VarBinds, wire.VarBind{Name: vb.Name, Value: wire.Exception(wire.NoSuchObject)})
			}
		}
	})
	return resp
}

func (a *Agent) next(name wire.OID, m Meters) wire.VarBind {
	if o, ok := after(name); ok {
		return wire.VarBind{Name: o.oid, Value: o.get(a.radio, m)}
	}
	return wire.VarBind{Name: name, Value: wire.Exception(wire.EndOfMibView)}
}

func (a *Agent) getNext(req *wire.PDU) wire.PDU {
	var resp wire.PDU
	a.snapshot(func(m Meters) {
		for _, vb := range req.VarBinds {
			resp.VarBinds = append(resp.VarBinds, a.next(vb.Name, m))
		}
	})
	return resp
}

func (a *Agent) getBulk(req *wire.PDU) wire.PDU {
	var resp wire.PDU
	n := len(req.VarBinds)
	nonRep := min(req.NonRepeaters, n)
	reps := min(req.MaxRepetitions, maxRepetitions)
	a.snapshot(func(m Meters) {
		for _, vb := range req.VarBinds[:nonRep] {
			resp.VarBinds = append(resp.VarBinds, a.next(vb.Name, m))
		}
		cursors := make([]wire.OID, 0, n-nonRep)
		for _, vb := range req.VarBinds[nonRep:] {
			cursors = append(cursors, vb.Name)
		}
		for r := 0; r < reps && len(cursors) > 0; r++ {
			allEnd := true
			for i, c := range cursors {
				vb := a.next(c, m)
				resp.VarBinds = append(resp.VarBinds, vb)
				cursors[i] = vb.Name
				if vb.Value.Kind != wire.EndOfMibView {
					allEnd = false
				}
			}
			if allEnd {
				break
			}
			// Leave room: stop repeating before the answer gets too big.
			if len(resp.VarBinds)*40 > maxResponse {
				break
			}
		}
	})
	return resp
}

// set applies all values or none (RFC 3416 4.2.5).
func (a *Agent) set(req *wire.PDU) wire.PDU {
	r := a.radio
	r.mu.Lock()
	r.advance()
	n := r.s
	for i, vb := range req.VarBinds {
		o, ok := lookup(vb.Name)
		if !ok {
			st := wire.NoCreation
			if !isObjectType(vb.Name) {
				st = wire.NotWritable
			}
			r.mu.Unlock()
			return errorResponse(req, st, i+1)
		}
		if o.access != ReadWrite || o.set == nil {
			r.mu.Unlock()
			return errorResponse(req, wire.NotWritable, i+1)
		}
		if o.kind != vb.Value.Kind {
			r.mu.Unlock()
			return errorResponse(req, wire.WrongType, i+1)
		}
		if st := o.set(&n, vb.Value); st != wire.NoError {
			r.mu.Unlock()
			return errorResponse(req, st, i+1)
		}
	}
	if err := validate(&r.s, &n, r.tuneState); err != nil {
		idx := len(req.VarBinds)
		var ie *inconsistent
		if errors.As(err, &ie) {
			for i, vb := range req.VarBinds {
				if o, _ := lookup(vb.Name); o != nil && o.name == ie.object {
					idx = i + 1
				}
			}
		}
		r.mu.Unlock()
		return errorResponse(req, wire.InconsistentValue, idx)
	}
	r.commit(n)
	r.mu.Unlock()
	r.notify()
	return wire.PDU{VarBinds: append([]wire.VarBind(nil), req.VarBinds...)}
}
