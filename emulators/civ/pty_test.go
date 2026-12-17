//go:build linux

package civ

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/term"
)

func TestPTY(t *testing.T) {
	r, _ := newTestRadio()
	s := NewServer(r, 1)
	path := filepath.Join(t.TempDir(), "ic7300")
	ready := make(chan struct{})
	go func() { _ = s.ServePTY(path, func(string) { close(ready) }) }()
	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("pty not ready")
	}
	for i := 0; i < 2; i++ { // the port survives a client closing it
		// Non-blocking, so Close interrupts the old client's pending read
		// (as a process exiting would) instead of leaving it to steal replies.
		f, err := os.OpenFile(path, os.O_RDWR|syscall.O_NOCTTY|syscall.O_NONBLOCK, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := term.MakeRaw(int(f.Fd())); err != nil {
			t.Fatal(err)
		}
		c := NewClient(f, 0xB6)
		data, err := c.Read(0x19, 0x00)
		if err != nil || len(data) != 1 || data[0] != 0xB6 {
			t.Fatalf("open %d: % X %v", i, data, err)
		}
		f.Close()
	}
}
