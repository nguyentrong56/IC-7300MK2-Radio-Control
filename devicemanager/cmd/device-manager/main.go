// Command device-manager owns the radios: it loads their C drivers, keeps
// their state, enforces the safety limits and serves the device manager API
// (proto/radio/v1/radio.proto) over ConnectRPC.
//
//	device-manager -config devicemanager/devicemanager.example.yaml
package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"radiocontrol/devicemanager/app"
	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/manager"
)

func main() {
	cfgPath := flag.String("config", "devicemanager/devicemanager.example.yaml", "config file")
	listen := flag.String("listen", "", "address to serve on (overrides the config file)")
	driversDir := flag.String("drivers-dir", "", "where the driver libraries are (overrides the config file)")
	flag.Parse()
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	f, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatal(err)
	}
	if *listen != "" {
		f.Listen = *listen
	}
	if *driversDir != "" {
		abs, err := filepath.Abs(*driversDir)
		if err != nil {
			log.Fatal(err)
		}
		f.DriversDir = abs
	}
	a, err := app.Build(f, manager.Options{})
	if err != nil {
		log.Fatal(err)
	}

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true) // gRPC clients without TLS
	srv := &http.Server{Handler: a.Service.Handler(), Protocols: protocols, ReadHeaderTimeout: 10 * time.Second}
	ln, err := net.Listen("tcp", f.Listen)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("device manager on http://%s with %d device(s)", ln.Addr(), len(f.Devices))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	<-ctx.Done()
	log.Print("shutting down: releasing PTT and closing radios")
	shut, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(shut)
	a.Close()
}
