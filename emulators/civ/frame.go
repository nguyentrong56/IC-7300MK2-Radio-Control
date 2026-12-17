// Package civ emulates an Icom IC-7300MK2 on the CI-V bus.
//
// It is written from Icom's CI-V command set, not from our driver profile,
// so that the conformance suite can catch mistakes in the profile. Hamlib's
// rigctl, which is known to work with real radios, checks the emulator.
package civ

import "fmt"

// CI-V framing bytes.
const (
	Preamble       = 0xFE
	EndOfMessage   = 0xFD
	ReplyOK        = 0xFB
	ReplyNG        = 0xFA
	Jam            = 0xFC // collision
	ControllerAddr = 0xE0
	BroadcastAddr  = 0x00
	maxFrame       = 64
)

// Frame is one CI-V message: FE FE <to> <from> <payload...> FD.
// Payload starts with the command byte.
type Frame struct {
	To, From byte
	Payload  []byte
}

// Bytes encodes the frame for the wire.
func (f Frame) Bytes() []byte {
	b := make([]byte, 0, len(f.Payload)+5)
	b = append(b, Preamble, Preamble, f.To, f.From)
	b = append(b, f.Payload...)
	return append(b, EndOfMessage)
}

func (f Frame) String() string {
	return fmt.Sprintf("% X", f.Bytes())
}

// Decoder splits a CI-V byte stream into frames. It skips noise between
// frames, drops frames that contain a jam code (a collision), and drops
// frames that never end.
type Decoder struct {
	buf     []byte
	inFrame bool
	// Dropped counts bytes and frames thrown away (noise, jams, overlong).
	Dropped int
}

// Feed adds bytes and returns the complete frames found so far.
func (d *Decoder) Feed(p []byte) []Frame {
	var out []Frame
	for _, b := range p {
		if !d.inFrame {
			// Wait for FE FE.
			if b == Preamble {
				d.buf = append(d.buf, b)
				if len(d.buf) >= 2 {
					d.inFrame = true
					d.buf = d.buf[:0]
				}
			} else {
				if len(d.buf) > 0 {
					d.Dropped += len(d.buf)
				}
				d.buf = d.buf[:0]
				d.Dropped++
			}
			continue
		}
		switch {
		case b == Preamble && len(d.buf) == 0:
			// Extra preamble bytes (for example the long wake-up preamble) are allowed.
		case b == Jam:
			d.reset()
		case b == EndOfMessage:
			if len(d.buf) >= 3 {
				payload := make([]byte, len(d.buf)-2)
				copy(payload, d.buf[2:])
				out = append(out, Frame{To: d.buf[0], From: d.buf[1], Payload: payload})
			} else {
				d.Dropped++
			}
			d.inFrame = false
			d.buf = d.buf[:0]
		case b == Preamble:
			// A new frame started before this one ended.
			d.Dropped++
			d.buf = d.buf[:0]
		default:
			d.buf = append(d.buf, b)
			if len(d.buf) > maxFrame {
				d.reset()
			}
		}
	}
	return out
}

func (d *Decoder) reset() {
	d.Dropped++
	d.inFrame = false
	d.buf = d.buf[:0]
}
