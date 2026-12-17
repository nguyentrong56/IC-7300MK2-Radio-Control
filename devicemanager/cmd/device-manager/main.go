// Command device-manager owns the radios: it loads their C drivers, keeps
// their state, enforces the safety limits and serves the device manager API
// (proto/radio/v1/radio.proto) over ConnectRPC.
//
//	device-manager -config devicemanager/devicemanager.example.yaml
//
// Set DEVICE_MANAGER_TOKEN (or -token-file) to a long random string and
// give the web app the same value: every API call must then carry it. The
// device manager refuses to listen beyond this machine without one.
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
	"strings"
	"syscall"
	"time"

	"radiocontrol/devicemanager/app"
	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/manager"
	"radiocontrol/devicemanager/server"
)

func main() {
	cfgPath := flag.String("config", "devicemanager/devicemanager.example.yaml", "config file")
	listen := flag.String("listen", "", "address to serve on (overrides the config file)")
	driversDir := flag.String("drivers-dir", "", "where the driver libraries are (overrides the config file)")
	tokenFile := flag.String("token-file", "", "file holding the API token (default: $DEVICE_MANAGER_TOKEN)")
	insecure := flag.Bool("insecure-no-token", false, "allow listening beyond loopback without a token (do not)")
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
	token := os.Getenv("DEVICE_MANAGER_TOKEN")
	if *tokenFile != "" {
		b, err := os.ReadFile(*tokenFile)
		if err != nil {
			log.Fatal(err)
		}
		token = strings.TrimSpace(string(b))
	}
	if token != "" && len(token) < 16 {
		log.Fatal("the device manager token must be at least 16 characters")
	}
	if token == "" && !server.ListenIsLocal(f.Listen) && !*insecure {
		log.Fatalf("refusing to listen on %s without a token: anyone who can reach it could transmit. "+
			"Set DEVICE_MANAGER_TOKEN, or listen on 127.0.0.1.", f.Listen)
	}
	if token == "" {
		log.Print("no DEVICE_MANAGER_TOKEN: any program on this machine can use the API")
	}
	a, err := app.Build(f, manager.Options{})
	if err != nil {
		log.Fatal(err)
	}

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true) // gRPC clients without TLS
	srv := &http.Server{Handler: server.RequireToken(token, a.Service.Handler()), Protocols: protocols, ReadHeaderTimeout: 10 * time.Second}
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
