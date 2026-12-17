// Command snmp-emulator simulates "radio B", a fictional HF transceiver
// managed over SNMPv2c (see emulators/snmp/MIB.md).
//
//	snmp-emulator -udp 127.0.0.1:50161 -control 127.0.0.1:50162
//
// Then, with Net-SNMP's tools:
//
//	snmpwalk -v2c -c public 127.0.0.1:50161 1.3.6.1.4.1.32473
//
// The communities default to "public" (read) and "private" (write), which is
// fine for an emulator on localhost and nowhere else: set -read-community
// and -write-community (or SNMP_READ_COMMUNITY / SNMP_WRITE_COMMUNITY).
package main

import (
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"radiocontrol/emulators/snmp"
)

func env(name, def string) string {
	if v, ok := os.LookupEnv(name); ok {
		return v
	}
	return def
}

func main() {
	udpAddr := flag.String("udp", "127.0.0.1:50161", "SNMP agent UDP listen address")
	controlAddr := flag.String("control", "127.0.0.1:50162", "control API listen address (empty to disable)")
	readComm := flag.String("read-community", env("SNMP_READ_COMMUNITY", "public"), "community that may read")
	writeComm := flag.String("write-community", env("SNMP_WRITE_COMMUNITY", "private"), "community that may read and write (empty: read-only radio)")
	seed := flag.Int64("seed", 1, "random seed for band noise and fault injection")
	tuneMs := flag.Int("tune-ms", 2000, "antenna tuner run time in milliseconds")
	faults := flag.String("faults", "", `faults as JSON, e.g. {"drop_rate":0.05}`)
	flag.Parse()

	radio := snmp.NewRadio(snmp.Config{Seed: *seed, TuneDuration: time.Duration(*tuneMs) * time.Millisecond})
	if *faults != "" {
		var f snmp.Faults
		if err := json.Unmarshal([]byte(*faults), &f); err != nil {
			log.Fatalf("bad -faults: %v", err)
		}
		radio.SetFaults(f)
	}
	agent := snmp.NewAgent(radio, *readComm, *writeComm, *seed)

	conn, err := net.ListenPacket("udp", *udpAddr)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("radio B (SNMPv2c) agent on udp://%s", conn.LocalAddr())
	go func() { log.Fatal(agent.Serve(conn)) }()
	if *controlAddr != "" {
		l, err := net.Listen("tcp", *controlAddr)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("control API on http://%s", l.Addr())
		srv := &http.Server{Handler: snmp.Handler(radio, agent), ReadHeaderTimeout: 5 * time.Second}
		go func() { log.Fatal(srv.Serve(l)) }()
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	log.Print("stopping")
	conn.Close()
}
