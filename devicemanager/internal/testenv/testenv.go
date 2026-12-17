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
	"radiocontrol/emulators/snmp"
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

// IcomDriver builds the drivers once per test binary and returns the icom-civ library path.
func IcomDriver(t testing.TB) string { return driverPath(t, "icom-civ") }

// SNMPDriver builds the drivers once per test binary and returns the snmp-generic library path.
func SNMPDriver(t testing.TB) string { return driverPath(t, "snmp-generic") }

// DriversDir builds the drivers once and returns the folder holding them.
func DriversDir(t testing.TB) string {
	return filepath.Dir(driverPath(t, "icom-civ"))
}

func driverPath(t testing.TB, id string) string {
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
		t.Fatalf("building the drivers: %v\n%s", buildErr, buildLog)
	}
	ext := "so"
	if runtime.GOOS == "darwin" {
		ext = "dylib"
	}
	return filepath.Join(buildDir, id+"."+ext)
}

// ProfilePath is the IC-7300MK2 profile.
func ProfilePath() string {
	return filepath.Join(Root(), "drivers", "profiles", "icom", "ic7300mk2.yaml")
}

// SNMPProfilePath is radio B's profile (the Example HF-SNMP-1).
func SNMPProfilePath() string {
	return filepath.Join(Root(), "drivers", "profiles", "example", "hf-snmp-1.yaml")
}

// Test communities for the SNMP emulator.
const (
	ReadCommunity  = "test-read"
	WriteCommunity = "test-write"
)

// SNMPEmulator is radio B listening for SNMP on a local UDP port.
type SNMPEmulator struct {
	Radio *snmp.Radio
	Agent *snmp.Agent
	Addr  *net.UDPAddr
}

// StartSNMPEmulator starts radio B; it stops when the test ends.
func StartSNMPEmulator(t testing.TB) *SNMPEmulator {
	t.Helper()
	radio := snmp.NewRadio(snmp.Config{Seed: 11, TuneDuration: 300 * time.Millisecond})
	agent := snmp.NewAgent(radio, ReadCommunity, WriteCommunity, 11)
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = agent.Serve(conn) }()
	t.Cleanup(func() { conn.Close() })
	return &SNMPEmulator{Radio: radio, Agent: agent, Addr: conn.LocalAddr().(*net.UDPAddr)}
}

// Connection is the driver connection setting for this emulator, with both communities.
func (e *SNMPEmulator) Connection() map[string]any {
	return map[string]any{"transport": "udp", "host": "127.0.0.1", "port": e.Addr.Port,
		"read_community": ReadCommunity, "write_community": WriteCommunity, "timeout_ms": 150, "retries": 1}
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
