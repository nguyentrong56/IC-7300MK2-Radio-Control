package server_test

// The device manager API over HTTP, with the generated Connect client:
// config file -> app -> C driver -> emulator.

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	"radiocontrol/devicemanager/app"
	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/internal/testenv"
	"radiocontrol/devicemanager/manager"
	v1 "radiocontrol/gen/radio/v1"
	"radiocontrol/gen/radio/v1/radiov1connect"
)

func start(t *testing.T) (radiov1connect.RadioServiceClient, *testenv.Emulator) {
	t.Helper()
	emu := testenv.StartEmulator(t)
	root := testenv.Root()
	drv := testenv.IcomDriver(t)
	yaml := fmt.Sprintf(`
catalog: %s/packages/radio-model/catalog.yaml
drivers_dir: %s
profiles_dir: %s/drivers/profiles
devices:
  - id: hf-1
    name: Test station
    driver: icom-civ
    profile: icom-ic7300mk2
    connection: { transport: tcp, host: 127.0.0.1, port: %d }
    safety:
      bandplan: %s/packages/radio-model/bandplans/example-us-extra.yaml
      max_tx_power_w: 100
`, root, filepath.Dir(drv), root, emu.Addr.Port, root)
	path := filepath.Join(t.TempDir(), "dm.yaml")
	if err := os.WriteFile(path, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	a, err := app.Build(f, manager.Options{Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(a.Service.Handler())
	t.Cleanup(func() { srv.Close(); a.Close() })
	return radiov1connect.NewRadioServiceClient(http.DefaultClient, srv.URL), emu
}

func waitOnline(t *testing.T, c radiov1connect.RadioServiceClient) *v1.GetStateResponse {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		st, err := c.GetState(context.Background(), connect.NewRequest(&v1.GetStateRequest{DeviceId: "hf-1"}))
		if err == nil && st.Msg.ConnectionState == v1.ConnectionState_CONNECTION_STATE_ONLINE && st.Msg.Params["rx.freq_hz"].GetIntValue() != 0 {
			return st.Msg
		}
		if time.Now().After(deadline) {
			t.Fatalf("not online: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestAPI(t *testing.T) {
	c, emu := start(t)
	ctx := context.Background()
	st := waitOnline(t, c)

	devs, err := c.ListDevices(ctx, connect.NewRequest(&v1.ListDevicesRequest{}))
	if err != nil || len(devs.Msg.Devices) != 1 {
		t.Fatalf("%v %v", devs, err)
	}
	d := devs.Msg.Devices[0]
	if d.Model != "IC-7300MK2" || d.DriverId != "icom-civ" || d.ProfileId != "icom-ic7300mk2" || len(d.SafetyLimits.TxAllowed) < 10 {
		t.Errorf("device %+v", d)
	}
	caps, err := c.GetCapabilities(ctx, connect.NewRequest(&v1.GetCapabilitiesRequest{DeviceId: "hf-1"}))
	if err != nil || !strings.Contains(caps.Msg.CapabilitiesJson, `"rx.freq_hz"`) {
		t.Fatalf("caps %v", err)
	}
	if _, err := c.GetState(ctx, connect.NewRequest(&v1.GetStateRequest{DeviceId: "nope"})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Errorf("unknown device: %v", err)
	}

	// Subscribe first: the snapshot comes before anything else.
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, err := c.Subscribe(sctx, connect.NewRequest(&v1.SubscribeRequest{DeviceIds: []string{"hf-1"}, WantMeters: true}))
	if err != nil {
		t.Fatal(err)
	}
	events := make(chan *v1.SubscribeResponse, 1000)
	go func() {
		for stream.Receive() {
			events <- stream.Msg()
		}
		close(events)
	}()
	first := <-events
	if first.GetConnectionChanged().GetState() != v1.ConnectionState_CONNECTION_STATE_ONLINE {
		t.Errorf("first event %v", first)
	}

	actor := &v1.Actor{Type: v1.ActorType_ACTOR_TYPE_USER, Id: "op1"}
	lease, err := c.AcquireControl(ctx, connect.NewRequest(&v1.AcquireControlRequest{DeviceId: "hf-1", Actor: actor, HolderId: "web-1", TtlSeconds: 60}))
	if err != nil || !lease.Msg.Granted {
		t.Fatalf("acquire %v %v", lease, err)
	}
	cs := &v1.Changeset{
		DeviceId: "hf-1", ExpectedVersion: st.Version, Actor: actor, ControlToken: lease.Msg.ControlToken,
		Changes: map[string]*v1.Value{
			"rx.freq_hz":     {Kind: &v1.Value_IntValue{IntValue: 7_074_000}},
			"mode":           {Kind: &v1.Value_EnumValue{EnumValue: "LSB"}},
			"rx.af_gain_pct": {Kind: &v1.Value_IntValue{IntValue: 40}}, // a whole number for a real: accepted
		},
	}
	val, err := c.ValidateChangeset(ctx, connect.NewRequest(&v1.ValidateChangesetRequest{Changeset: cs}))
	if err != nil || val.Msg.Result.Status != v1.ChangesetStatus_CHANGESET_STATUS_VALIDATED || len(val.Msg.Result.Diff) != 3 {
		t.Fatalf("validate %v %v", val, err)
	}
	res, err := c.ApplyChangeset(ctx, connect.NewRequest(&v1.ApplyChangesetRequest{Changeset: cs}))
	if err != nil || res.Msg.Result.Status != v1.ChangesetStatus_CHANGESET_STATUS_APPLIED {
		t.Fatalf("apply %v %v", res, err)
	}
	if emu.Radio.State().Operating.FreqHz != 7_074_000 {
		t.Error("radio not tuned")
	}

	// A refusal explains itself.
	cs.ExpectedVersion = res.Msg.Result.NewVersion
	cs.Changes = map[string]*v1.Value{"tx.power_w": {Kind: &v1.Value_RealValue{RealValue: 150}}}
	bad, _ := c.ApplyChangeset(ctx, connect.NewRequest(&v1.ApplyChangesetRequest{Changeset: cs}))
	if v := bad.Msg.Result.Violations; bad.Msg.Result.Status != v1.ChangesetStatus_CHANGESET_STATUS_REJECTED || len(v) != 1 || v[0].Code != v1.ViolationCode_VIOLATION_CODE_OUT_OF_RANGE {
		t.Errorf("power 150: %v", bad.Msg.Result)
	}

	act, err := c.ExecuteAction(ctx, connect.NewRequest(&v1.ExecuteActionRequest{DeviceId: "hf-1", Action: "vfo.swap", Actor: actor, ControlToken: lease.Msg.ControlToken}))
	if err != nil || !act.Msg.Ok {
		t.Fatalf("swap %v %v", act, err)
	}

	// The stream saw our change (with its changeset id), telemetry, and control.
	var sawChange, sawMeters, sawControl bool
	timeout := time.After(3 * time.Second)
	for !(sawChange && sawMeters && sawControl) {
		select {
		case e, ok := <-events:
			if !ok {
				t.Fatal("stream ended")
			}
			if sc := e.GetStateChanged(); sc != nil && sc.ChangesetId == res.Msg.Result.ChangesetId && sc.Source == v1.ChangeSource_CHANGE_SOURCE_CLIENT {
				sawChange = sc.Changes["rx.freq_hz"].GetIntValue() == 7_074_000
			}
			if tm := e.GetTelemetry(); tm != nil && len(tm.Meters) > 0 {
				sawMeters = true
			}
			if cc := e.GetControlChanged(); cc != nil && cc.Lease.GetHolderId() == "web-1" {
				sawControl = true
			}
		case <-timeout:
			t.Fatalf("change %v meters %v control %v", sawChange, sawMeters, sawControl)
		}
	}

	if _, err := c.ReleaseControl(ctx, connect.NewRequest(&v1.ReleaseControlRequest{DeviceId: "hf-1", ControlToken: lease.Msg.ControlToken})); err != nil {
		t.Fatal(err)
	}
}

func TestConfigureAndRemove(t *testing.T) {
	c, emu := start(t)
	ctx := context.Background()
	waitOnline(t, c)
	dev := &v1.Device{
		Id: "hf-2", Name: "Second", DriverId: "icom-civ", ProfileId: "icom-ic7300mk2", Enabled: true,
		ConnectionJson: fmt.Sprintf(`{"transport":"tcp","host":"127.0.0.1","port":%d}`, emu.Addr.Port),
		SafetyLimits:   &v1.SafetyLimits{MaxTxPowerW: 10},
	}
	got, err := c.ConfigureDevice(ctx, connect.NewRequest(&v1.ConfigureDeviceRequest{Device: dev}))
	if err != nil || got.Msg.Device.Id != "hf-2" {
		t.Fatalf("%v %v", got, err)
	}
	devs, _ := c.ListDevices(ctx, connect.NewRequest(&v1.ListDevicesRequest{}))
	if len(devs.Msg.Devices) != 2 {
		t.Errorf("%d devices", len(devs.Msg.Devices))
	}
	dev.DriverId = "no-such-driver"
	if _, err := c.ConfigureDevice(ctx, connect.NewRequest(&v1.ConfigureDeviceRequest{Device: dev})); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("bad driver: %v", err)
	}
	if _, err := c.RemoveDevice(ctx, connect.NewRequest(&v1.RemoveDeviceRequest{DeviceId: "hf-2"})); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RemoveDevice(ctx, connect.NewRequest(&v1.RemoveDeviceRequest{DeviceId: "hf-2"})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Errorf("remove twice: %v", err)
	}
}
