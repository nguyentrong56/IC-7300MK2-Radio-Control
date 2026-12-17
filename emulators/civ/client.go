package civ

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"
)

// Client is a minimal CI-V controller, used by the tests and the
// conformance suite. The real driver is the C icom-civ driver (Milestone 3).
type Client struct {
	rw      io.ReadWriter
	radio   byte
	me      byte
	Timeout time.Duration

	mu      sync.Mutex
	replies chan Frame
	// Announced receives transceive frames (frequency/mode changes) from the radio.
	Announced chan Frame
}

// ErrNG is returned when the radio answers FA.
var ErrNG = errors.New("radio refused the command (FA)")

// ErrTimeout is returned when no reply arrives in time.
var ErrTimeout = errors.New("no reply from the radio")

// NewClient starts reading from rw. radio is the radio's CI-V address.
func NewClient(rw io.ReadWriter, radio byte) *Client {
	c := &Client{rw: rw, radio: radio, me: ControllerAddr, Timeout: 500 * time.Millisecond, replies: make(chan Frame, 16), Announced: make(chan Frame, 64)}
	go c.read()
	return c
}

func (c *Client) read() {
	var dec Decoder
	buf := make([]byte, 512)
	for {
		n, err := c.rw.Read(buf)
		for _, f := range dec.Feed(buf[:n]) {
			switch {
			case f.From == c.me:
				// our own frame echoed back by the bus
			case f.From == c.radio && f.To == BroadcastAddr:
				select {
				case c.Announced <- f:
				default:
				}
			case f.From == c.radio && f.To == c.me:
				c.replies <- f
			}
		}
		if err != nil {
			close(c.replies)
			return
		}
	}
}

// Do sends a command and returns the radio's reply payload.
func (c *Client) Do(payload ...byte) ([]byte, error) {
	return c.do(0, payload)
}

// SetWithPreamble sends extra FE bytes before the frame (to wake a radio
// that is switched off) and expects FB.
func (c *Client) SetWithPreamble(fe int, payload ...byte) error {
	r, err := c.do(fe, payload)
	if err != nil {
		return err
	}
	if len(r) != 1 || r[0] != ReplyOK {
		return fmt.Errorf("expected FB, got % X", r)
	}
	return nil
}

func (c *Client) do(fe int, payload []byte) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// Forget late replies to earlier commands.
	for len(c.replies) > 0 {
		<-c.replies
	}
	frame := Frame{To: c.radio, From: c.me, Payload: payload}.Bytes()
	if fe > 0 {
		frame = append(bytes.Repeat([]byte{Preamble}, fe), frame...)
	}
	if _, err := c.rw.Write(frame); err != nil {
		return nil, err
	}
	select {
	case f, open := <-c.replies:
		if !open {
			return nil, io.EOF
		}
		if len(f.Payload) == 1 && f.Payload[0] == ReplyNG {
			return f.Payload, ErrNG
		}
		return f.Payload, nil
	case <-time.After(c.Timeout):
		return nil, ErrTimeout
	}
}

// Set sends a command that should be answered FB.
func (c *Client) Set(payload ...byte) error {
	r, err := c.Do(payload...)
	if err != nil {
		return err
	}
	if len(r) != 1 || r[0] != ReplyOK {
		return fmt.Errorf("expected FB, got % X", r)
	}
	return nil
}

// Read sends a read command and returns the data after the echoed command bytes.
func (c *Client) Read(payload ...byte) ([]byte, error) {
	r, err := c.Do(payload...)
	if err != nil {
		return nil, err
	}
	if len(r) < len(payload) || string(r[:len(payload)]) != string(payload) {
		return nil, fmt.Errorf("reply % X does not match command % X", r, payload)
	}
	return r[len(payload):], nil
}
