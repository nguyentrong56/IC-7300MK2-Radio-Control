// Package testenv builds the C drivers and starts emulators for tests.
package testenv

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"radiocontrol/emulators/civ"
)

// Root is the repository root.
func Root() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "..", "..", "..")
}

var (
	buildOnce sync.Once
	buildDir  string
	buildErr  error
	buildLog  []byte
)

// IcomDriver builds drivers/icom-civ once per test binary and returns the library path.
func IcomDriver(t testing.TB) string {
	t.Helper()
	buildOnce.Do(func() {
		buildDir, buildErr = os.MkdirTemp("", "rc-drivers-")
		if buildErr != nil {
			return
		}
		cmd := exec.Command("make", "-s", "-C", filepath.Join(Root(), "drivers"), "OUT="+buildDir, "CFLAGS=-O1 -g -Werror")
		buildLog, buildErr = cmd.CombinedOutput()
	})
	if buildErr != nil {
		t.Fatalf("building the icom-civ driver: %v\n%s", buildErr, buildLog)
	}
	ext := "so"
	if runtime.GOOS == "darwin" {
		ext = "dylib"
	}
	return filepath.Join(buildDir, "icom-civ."+ext)
}

// ProfilePath is the IC-7300MK2 profile.
func ProfilePath() string {
	return filepath.Join(Root(), "drivers", "profiles", "icom", "ic7300mk2.yaml")
}

// Emulator is an IC-7300MK2 emulator listening for CI-V on a local TCP port.
type Emulator struct {
	Server *civ.Server
	Radio  *civ.Radio
	Addr   *net.TCPAddr
	l      net.Listener
}

// StartEmulator starts an emulator that stops when the test ends.
func StartEmulator(t testing.TB) *Emulator {
	t.Helper()
	radio := civ.NewRadio(civ.Config{Address: 0xB6, Seed: 11, TuneDuration: 300 * time.Millisecond})
	srv := civ.NewServer(radio, 11)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.ListenTCP(l) }()
	t.Cleanup(func() { l.Close() })
	return &Emulator{Server: srv, Radio: radio, Addr: l.Addr().(*net.TCPAddr), l: l}
}

// Connection is the driver connection setting for this emulator.
func (e *Emulator) Connection() map[string]any {
	return map[string]any{"transport": "tcp", "host": "127.0.0.1", "port": e.Addr.Port}
}
