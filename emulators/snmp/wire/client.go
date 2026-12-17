package wire

import (
	"errors"
	"fmt"
	"math/rand"
	"net"
	"time"
)

// Client is a minimal SNMPv2c manager, for tests and the conformance suite.
type Client struct {
	Conn      net.Conn
	Community string
	Timeout   time.Duration // per attempt; default 500 ms
	Retries   int
	nextID    int32
}

// Dial connects a client to an agent.
func Dial(addr, community string) (*Client, error) {
	c, err := net.Dial("udp", addr)
	if err != nil {
		return nil, err
	}
	return &Client{Conn: c, Community: community, Retries: 1, nextID: rand.Int31n(1 << 20)}, nil
}

// Close closes the socket.
func (c *Client) Close() error { return c.Conn.Close() }

// ErrTimeout means the agent did not answer.
var ErrTimeout = errors.New("no answer from the agent")

// StatusError is a Response with a non-zero error-status.
type StatusError struct {
	Status ErrorStatus
	Index  int
}

func (e *StatusError) Error() string { return fmt.Sprintf("%s at variable %d", e.Status, e.Index) }

// Do sends a request and returns the matching Response.
func (c *Client) Do(p PDU) (*PDU, error) {
	c.nextID++
	p.RequestID = c.nextID
	b, err := (&Message{Version: Version2c, Community: []byte(c.Community), PDU: p}).Marshal()
	if err != nil {
		return nil, err
	}
	timeout := c.Timeout
	if timeout == 0 {
		timeout = 500 * time.Millisecond
	}
	buf := make([]byte, 65535)
	for attempt := 0; attempt <= c.Retries; attempt++ {
		if _, err := c.Conn.Write(b); err != nil {
			return nil, err
		}
		deadline := time.Now().Add(timeout)
		for {
			_ = c.Conn.SetReadDeadline(deadline)
			n, err := c.Conn.Read(buf)
			if err != nil {
				var ne net.Error
				if errors.As(err, &ne) && ne.Timeout() {
					break
				}
				return nil, err
			}
			m, err := Unmarshal(buf[:n])
			if err != nil || m.PDU.Type != Response || m.PDU.RequestID != p.RequestID {
				continue // stale or foreign: keep waiting
			}
			if m.PDU.ErrorStatus != NoError {
				return &m.PDU, &StatusError{m.PDU.ErrorStatus, m.PDU.ErrorIndex}
			}
			return &m.PDU, nil
		}
	}
	return nil, ErrTimeout
}

// Get reads values.
func (c *Client) Get(oids ...OID) ([]VarBind, error) {
	p := PDU{Type: GetRequest}
	for _, o := range oids {
		p.VarBinds = append(p.VarBinds, VarBind{Name: o, Value: NullValue()})
	}
	r, err := c.Do(p)
	if err != nil {
		return nil, err
	}
	return r.VarBinds, nil
}

// Set writes values.
func (c *Client) Set(vbs ...VarBind) error {
	_, err := c.Do(PDU{Type: SetRequest, VarBinds: vbs})
	return err
}

// Walk lists every object under root with GETNEXT.
func (c *Client) Walk(root OID) ([]VarBind, error) {
	var out []VarBind
	cur := root
	for i := 0; i < 10000; i++ {
		r, err := c.Do(PDU{Type: GetNextRequest, VarBinds: []VarBind{{Name: cur, Value: NullValue()}}})
		if err != nil {
			return out, err
		}
		if len(r.VarBinds) != 1 {
			return out, errors.New("GETNEXT answer without exactly one variable")
		}
		vb := r.VarBinds[0]
		if vb.Value.Kind == EndOfMibView || !vb.Name.HasPrefix(root) {
			return out, nil
		}
		if vb.Name.Compare(cur) <= 0 {
			return out, fmt.Errorf("agent went backwards at %s", vb.Name)
		}
		out = append(out, vb)
		cur = vb.Name
	}
	return out, errors.New("walk did not end")
}
