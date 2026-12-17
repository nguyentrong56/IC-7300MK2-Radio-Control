//go:build linux || darwin

package civ

import (
	"os"

	"github.com/creack/pty"
	"golang.org/x/term"
)

// ServePTY creates a virtual serial port and links it at path (for example
// /tmp/ic7300), so serial programs such as Hamlib's rigctl can open it like
// the radio's USB port. It blocks while serving.
func (s *Server) ServePTY(path string, ready func(device string)) error {
	master, slave, err := pty.Open()
	if err != nil {
		return err
	}
	defer master.Close()
	// Keep our end of the slave open so the port survives clients closing it.
	defer slave.Close()
	if _, err := term.MakeRaw(int(slave.Fd())); err != nil {
		return err
	}
	_ = os.Remove(path)
	if err := os.Symlink(slave.Name(), path); err != nil {
		return err
	}
	defer os.Remove(path)
	if ready != nil {
		ready(slave.Name())
	}
	return s.Serve("pty "+path, master)
}
