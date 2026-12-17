// Command civ-emulator simulates an Icom IC-7300MK2 on CI-V.
//
//	civ-emulator -tcp :50001 -pty /tmp/ic7300 -control :50002
//
// Then point Hamlib at it:
//
//	rigctl -m 3073 -r /tmp/ic7300 -s 115200 -c 0xB6 f
package main

import (
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"radiocontrol/emulators/civ"
)

func main() {
	tcpAddr := flag.String("tcp", ":50001", "CI-V over TCP listen address (empty to disable)")
	ptyPath := flag.String("pty", "", "create a virtual serial port linked at this path, e.g. /tmp/ic7300")
	controlAddr := flag.String("control", ":50002", "control API listen address (empty to disable)")
	address := flag.String("address", "0xB6", "radio CI-V address (IC-7300MK2 0xB6, IC-7300 0x94)")
	transceive := flag.Bool("transceive", true, "announce frequency and mode changes (CI-V Transceive)")
	echo := flag.Bool("echo", false, "echo received frames (CI-V USB Echo Back)")
	baud := flag.Int("baud", 0, "simulate this line speed (0 = as fast as possible)")
	seed := flag.Int64("seed", 1, "random seed for band noise and fault injection")
	tuneMs := flag.Int("tune-ms", 2500, "antenna tuner run time in milliseconds")
	faults := flag.String("faults", "", `faults as JSON, e.g. {"drop_rate":0.05}`)
	flag.Parse()

	addr, err := strconv.ParseUint(*address, 0, 8)
	if err != nil {
		log.Fatalf("bad -address %q: %v", *address, err)
	}
	radio := civ.NewRadio(civ.Config{Address: byte(addr), Seed: *seed, TuneDuration: time.Duration(*tuneMs) * time.Millisecond})
	if *faults != "" {
		var f civ.Faults
		if err := json.Unmarshal([]byte(*faults), &f); err != nil {
			log.Fatalf("bad -faults: %v", err)
		}
		radio.SetFaults(f)
	}
	srv := civ.NewServer(radio, *seed)
	srv.Transceive, srv.Echo, srv.Baud = *transceive, *echo, *baud

	log.Printf("IC-7300MK2 emulator, CI-V address 0x%02X", addr)
	if *tcpAddr != "" {
		l, err := net.Listen("tcp", *tcpAddr)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("CI-V over TCP on %s", l.Addr())
		go func() { log.Fatal(srv.ListenTCP(l)) }()
	}
	if *ptyPath != "" {
		go func() {
			err := srv.ServePTY(*ptyPath, func(dev string) { log.Printf("virtual serial port %s -> %s", *ptyPath, dev) })
			log.Fatalf("virtual serial port: %v", err)
		}()
	}
	if *controlAddr != "" {
		l, err := net.Listen("tcp", *controlAddr)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("control API on http://%s", l.Addr())
		go func() { log.Fatal(http.Serve(l, srv.Handler())) }()
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	log.Print("stopping")
	// Return through deferred cleanup is not needed for TCP; the PTY link is removed by the OS on exit
	// only if we remove it ourselves:
	if *ptyPath != "" {
		_ = os.Remove(*ptyPath)
	}
}
