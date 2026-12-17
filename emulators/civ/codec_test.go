package civ

import (
	"bytes"
	"testing"
)

func TestFreqBCD(t *testing.T) {
	b := EncodeFreq(14_074_000)
	if want := []byte{0x00, 0x40, 0x07, 0x14, 0x00}; !bytes.Equal(b, want) {
		t.Fatalf("EncodeFreq = % X, want % X", b, want)
	}
	for _, hz := range []uint64{0, 30_000, 1_840_123, 74_800_000, 9_999_999_999} {
		got, ok := DecodeFreq(EncodeFreq(hz))
		if !ok || got != hz {
			t.Errorf("round trip %d -> %d (%v)", hz, got, ok)
		}
	}
	if _, ok := DecodeFreq([]byte{0x00, 0x4A, 0x07, 0x14, 0x00}); ok {
		t.Error("accepted a non-BCD nibble")
	}
	if _, ok := DecodeFreq([]byte{0x00, 0x40, 0x07, 0x14}); ok {
		t.Error("accepted 4 bytes")
	}
}

func TestLevelBCD(t *testing.T) {
	if b := EncodeLevel(128); !bytes.Equal(b, []byte{0x01, 0x28}) {
		t.Fatalf("EncodeLevel(128) = % X", b)
	}
	if v, ok := DecodeLevel([]byte{0x02, 0x55}); !ok || v != 255 {
		t.Fatalf("DecodeLevel(02 55) = %d %v", v, ok)
	}
	if _, ok := DecodeLevel([]byte{0x02, 0x56}); ok {
		t.Error("accepted 256")
	}
}

func TestDecoder(t *testing.T) {
	var d Decoder
	stream := []byte{
		0x13, 0x37, // noise
		0xFE, 0xFE, 0xFE, 0xB6, 0xE0, 0x03, 0xFD, // extra preamble byte is fine
		0xFE, 0xFE, 0xB6, 0xE0, 0x05, 0xFC, 0xFD, // jammed: dropped
		0xFE, 0xFE, 0xB6, 0xE0, 0x1C, 0x00, // ... split across two reads
	}
	frames := d.Feed(stream)
	if len(frames) != 1 || frames[0].To != 0xB6 || frames[0].From != 0xE0 || !bytes.Equal(frames[0].Payload, []byte{0x03}) {
		t.Fatalf("frames = %v", frames)
	}
	frames = d.Feed([]byte{0x01, 0xFD})
	if len(frames) != 1 || !bytes.Equal(frames[0].Payload, []byte{0x1C, 0x00, 0x01}) {
		t.Fatalf("second read frames = %v", frames)
	}
	// A frame interrupted by a new preamble is dropped; the new one survives.
	frames = d.Feed([]byte{0xFE, 0xFE, 0xB6, 0xE0, 0x03, 0xFE, 0xFE, 0xB6, 0xE0, 0x04, 0xFD})
	if len(frames) != 1 || frames[0].Payload[0] != 0x04 {
		t.Fatalf("restart frames = %v", frames)
	}
	if d.Dropped == 0 {
		t.Error("Dropped not counted")
	}
	f := Frame{To: 0xE0, From: 0xB6, Payload: []byte{0xFB}}
	if got := f.Bytes(); !bytes.Equal(got, []byte{0xFE, 0xFE, 0xE0, 0xB6, 0xFB, 0xFD}) {
		t.Fatalf("Bytes = % X", got)
	}
}
