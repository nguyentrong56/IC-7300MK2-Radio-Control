// Package server serves the device manager over ConnectRPC
// (proto/radio/v1/radio.proto): Connect, gRPC and gRPC-Web, JSON or binary.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	"radiocontrol/devicemanager/driver"
	"radiocontrol/devicemanager/manager"
	v1 "radiocontrol/gen/radio/v1"
	"radiocontrol/gen/radio/v1/radiov1connect"
)

// Resolver turns a ConfigureDevice request into a device config: it finds
// the driver library and profile for the ids in the request.
type Resolver func(d *v1.Device) (manager.DeviceConfig, error)

// Service implements radiov1connect.RadioServiceHandler.
type Service struct {
	m       *manager.Manager
	resolve Resolver
}

var _ radiov1connect.RadioServiceHandler = (*Service)(nil)

// New returns the service.
func New(m *manager.Manager, resolve Resolver) *Service {
	return &Service{m: m, resolve: resolve}
}

// Handler returns the HTTP handler, mounted at its path, plus /healthz.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	path, h := radiov1connect.NewRadioServiceHandler(s)
	mux.Handle(path, h)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "devices": len(s.m.List())})
	})
	return mux
}

func toConnect(err error) error {
	var me *manager.Error
	if errors.As(err, &me) {
		switch me.Code {
		case "not_found":
			return connect.NewError(connect.CodeNotFound, err)
		case "invalid_argument":
			return connect.NewError(connect.CodeInvalidArgument, err)
		case "unavailable":
			return connect.NewError(connect.CodeUnavailable, err)
		}
	}
	return connect.NewError(connect.CodeInternal, err)
}

// ---------------------------------------------------------------- devices

func (s *Service) ListDevices(ctx context.Context, _ *connect.Request[v1.ListDevicesRequest]) (*connect.Response[v1.ListDevicesResponse], error) {
	out := &v1.ListDevicesResponse{}
	for _, d := range s.m.List() {
		out.Devices = append(out.Devices, devicePB(d))
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetDevice(ctx context.Context, req *connect.Request[v1.GetDeviceRequest]) (*connect.Response[v1.GetDeviceResponse], error) {
	d, err := s.m.Get(req.Msg.DeviceId)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.GetDeviceResponse{Device: devicePB(d)}), nil
}

func (s *Service) ConfigureDevice(ctx context.Context, req *connect.Request[v1.ConfigureDeviceRequest]) (*connect.Response[v1.ConfigureDeviceResponse], error) {
	if req.Msg.Device == nil || s.resolve == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("device is required"))
	}
	cfg, err := s.resolve(req.Msg.Device)
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	if err := s.m.Configure(cfg); err != nil {
		return nil, toConnect(err)
	}
	d, err := s.m.Get(cfg.ID)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.ConfigureDeviceResponse{Device: devicePB(d)}), nil
}

func (s *Service) RemoveDevice(ctx context.Context, req *connect.Request[v1.RemoveDeviceRequest]) (*connect.Response[v1.RemoveDeviceResponse], error) {
	if err := s.m.Remove(req.Msg.DeviceId); err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.RemoveDeviceResponse{}), nil
}

func (s *Service) GetCapabilities(ctx context.Context, req *connect.Request[v1.GetCapabilitiesRequest]) (*connect.Response[v1.GetCapabilitiesResponse], error) {
	js, err := s.m.Capabilities(req.Msg.DeviceId)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.GetCapabilitiesResponse{CapabilitiesJson: js}), nil
}

func (s *Service) GetState(ctx context.Context, req *connect.Request[v1.GetStateRequest]) (*connect.Response[v1.GetStateResponse], error) {
	st, err := s.m.State(req.Msg.DeviceId)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.GetStateResponse{
		Version: st.Version, Params: valuesPB(st.Params), Meters: st.Meters,
		ConnectionState: connPB(st.ConnectionState), UpdatedAt: ts(st.UpdatedAt),
	}), nil
}

// ---------------------------------------------------------------- changes

func (s *Service) ValidateChangeset(ctx context.Context, req *connect.Request[v1.ValidateChangesetRequest]) (*connect.Response[v1.ValidateChangesetResponse], error) {
	cs, err := changesetGo(req.Msg.Changeset)
	if err != nil {
		return nil, err
	}
	res, err := s.m.Validate(cs)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.ValidateChangesetResponse{Result: resultPB(res)}), nil
}

func (s *Service) ApplyChangeset(ctx context.Context, req *connect.Request[v1.ApplyChangesetRequest]) (*connect.Response[v1.ApplyChangesetResponse], error) {
	cs, err := changesetGo(req.Msg.Changeset)
	if err != nil {
		return nil, err
	}
	res, err := s.m.Apply(cs)
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.ApplyChangesetResponse{Result: resultPB(res)}), nil
}

func (s *Service) ExecuteAction(ctx context.Context, req *connect.Request[v1.ExecuteActionRequest]) (*connect.Response[v1.ExecuteActionResponse], error) {
	r := req.Msg
	if r.ArgsJson != "" && !json.Valid([]byte(r.ArgsJson)) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("args_json is not valid JSON"))
	}
	res, err := s.m.Action(manager.ActionRequest{
		DeviceID: r.DeviceId, Action: r.Action, ArgsJSON: r.ArgsJson,
		Actor: actorGo(r.Actor), ControlToken: r.ControlToken, Reason: r.Reason,
	})
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.ExecuteActionResponse{
		Ok: res.OK, Violations: violationsPB(res.Violations), ResultJson: res.ResultJSON, Verification: checksPB(res.Verification),
	}), nil
}

// ---------------------------------------------------------------- control

func (s *Service) AcquireControl(ctx context.Context, req *connect.Request[v1.AcquireControlRequest]) (*connect.Response[v1.AcquireControlResponse], error) {
	r := req.Msg
	res, err := s.m.Acquire(manager.AcquireRequest{DeviceID: r.DeviceId, Actor: actorGo(r.Actor), HolderID: r.HolderId, TTLSeconds: r.TtlSeconds, Force: r.Force})
	if err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.AcquireControlResponse{Granted: res.Granted, ControlToken: res.Token, Lease: leasePB(res.Lease)}), nil
}

func (s *Service) ReleaseControl(ctx context.Context, req *connect.Request[v1.ReleaseControlRequest]) (*connect.Response[v1.ReleaseControlResponse], error) {
	if err := s.m.Release(req.Msg.DeviceId, req.Msg.ControlToken); err != nil {
		return nil, toConnect(err)
	}
	return connect.NewResponse(&v1.ReleaseControlResponse{}), nil
}

// ---------------------------------------------------------------- events

// Subscribe streams events. It starts with a snapshot of each device: its
// connection state, who has control, and the active alarms, so a client
// that connects late knows about an alarm that is already on.
func (s *Service) Subscribe(ctx context.Context, req *connect.Request[v1.SubscribeRequest], stream *connect.ServerStream[v1.SubscribeResponse]) error {
	ids := req.Msg.DeviceIds
	for _, id := range ids {
		if _, err := s.m.Get(id); err != nil {
			return toConnect(err)
		}
	}
	ch, cancel := s.m.Subscribe(ids, req.Msg.WantMeters)
	defer cancel()

	devs := ids
	if len(devs) == 0 {
		for _, d := range s.m.List() {
			devs = append(devs, d.ID)
		}
	}
	now := time.Now()
	for _, id := range devs {
		info, err := s.m.Get(id)
		if err != nil {
			continue
		}
		snapshot := []manager.Event{{DeviceID: id, Time: now, Kind: manager.EventConnectionChanged, Connection: info.ConnectionState}}
		lease, _ := s.m.Lease(id)
		snapshot = append(snapshot, manager.Event{DeviceID: id, Time: now, Kind: manager.EventControlChanged, Lease: lease})
		alarms, _ := s.m.Alarms(id)
		for i := range alarms {
			snapshot = append(snapshot, manager.Event{DeviceID: id, Time: now, Kind: manager.EventAlarm, Alarm: &alarms[i]})
		}
		for _, e := range snapshot {
			if err := stream.Send(eventPB(e)); err != nil {
				return err
			}
		}
	}

	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case e, ok := <-ch:
			if !ok {
				return connect.NewError(connect.CodeResourceExhausted, errors.New("subscriber fell behind; subscribe again and reload the state"))
			}
			if err := stream.Send(eventPB(e)); err != nil {
				return err
			}
		case <-keepalive.C:
			// An empty event keeps proxies from closing an idle stream.
			if err := stream.Send(&v1.SubscribeResponse{Time: timestamppb.Now()}); err != nil {
				return err
			}
		}
	}
}

// ---------------------------------------------------------------- mapping

func ts(t time.Time) *timestamppb.Timestamp {
	if t.IsZero() {
		return nil
	}
	return timestamppb.New(t)
}

func valuePB(v manager.Value) *v1.Value {
	switch v.Type {
	case driver.Int:
		return &v1.Value{Kind: &v1.Value_IntValue{IntValue: v.Int}}
	case driver.Real:
		return &v1.Value{Kind: &v1.Value_RealValue{RealValue: v.Real}}
	case driver.Bool:
		return &v1.Value{Kind: &v1.Value_BoolValue{BoolValue: v.Bool}}
	case driver.Enum:
		return &v1.Value{Kind: &v1.Value_EnumValue{EnumValue: v.Str}}
	}
	return &v1.Value{Kind: &v1.Value_StringValue{StringValue: v.Str}}
}

func valueGo(v *v1.Value) (manager.Value, bool) {
	switch k := v.GetKind().(type) {
	case *v1.Value_IntValue:
		return manager.Value{Type: driver.Int, Int: k.IntValue}, true
	case *v1.Value_RealValue:
		return manager.Value{Type: driver.Real, Real: k.RealValue}, true
	case *v1.Value_BoolValue:
		return manager.Value{Type: driver.Bool, Bool: k.BoolValue}, true
	case *v1.Value_EnumValue:
		return manager.Value{Type: driver.Enum, Str: k.EnumValue}, true
	case *v1.Value_StringValue:
		return manager.Value{Type: driver.String, Str: k.StringValue}, true
	}
	return manager.Value{}, false
}

func valuesPB(vs manager.Values) map[string]*v1.Value {
	out := make(map[string]*v1.Value, len(vs))
	for k, v := range vs {
		out[k] = valuePB(v)
	}
	return out
}

func changesetGo(cs *v1.Changeset) (manager.Changeset, error) {
	if cs == nil {
		return manager.Changeset{}, connect.NewError(connect.CodeInvalidArgument, errors.New("changeset is required"))
	}
	changes := manager.Values{}
	for k, v := range cs.Changes {
		gv, ok := valueGo(v)
		if !ok {
			return manager.Changeset{}, connect.NewError(connect.CodeInvalidArgument, errors.New("changes."+k+" has no value"))
		}
		changes[k] = gv
	}
	return manager.Changeset{
		DeviceID: cs.DeviceId, ExpectedVersion: cs.ExpectedVersion, Changes: changes,
		Reason: cs.Reason, Actor: actorGo(cs.Actor), ControlToken: cs.ControlToken,
	}, nil
}

var actorTypes = map[v1.ActorType]string{
	v1.ActorType_ACTOR_TYPE_USER: "user", v1.ActorType_ACTOR_TYPE_AI_AGENT: "ai_agent",
	v1.ActorType_ACTOR_TYPE_SCRIPT: "script", v1.ActorType_ACTOR_TYPE_SYSTEM: "system",
}

func actorGo(a *v1.Actor) manager.Actor {
	if a == nil {
		return manager.Actor{Type: "user", ID: "unknown"}
	}
	t, ok := actorTypes[a.Type]
	if !ok {
		t = "user"
	}
	return manager.Actor{Type: t, ID: a.Id, OnBehalfOf: a.OnBehalfOf, RunID: a.RunId}
}

func actorPB(a *manager.Actor) *v1.Actor {
	if a == nil {
		return nil
	}
	t := v1.ActorType_ACTOR_TYPE_UNSPECIFIED
	for k, v := range actorTypes {
		if v == a.Type {
			t = k
		}
	}
	return &v1.Actor{Type: t, Id: a.ID, OnBehalfOf: a.OnBehalfOf, RunId: a.RunID}
}

func enumOf[T ~int32](names map[string]int32, prefix, s string) T {
	return T(names[prefix+strings.ToUpper(s)])
}

func connPB(s string) v1.ConnectionState {
	return enumOf[v1.ConnectionState](v1.ConnectionState_value, "CONNECTION_STATE_", s)
}

func devicePB(d manager.DeviceInfo) *v1.Device {
	return &v1.Device{
		Id: d.ID, Name: d.Name, DriverId: d.DriverID, ProfileId: d.ProfileID, ConnectionJson: d.ConnectionJSON,
		SafetyLimits: safetyPB(d.Safety), Enabled: d.Enabled, ConnectionState: connPB(d.ConnectionState),
		LastSeen: ts(d.LastSeen), Vendor: d.Vendor, Model: d.Model,
	}
}

func safetyPB(s manager.SafetyLimits) *v1.SafetyLimits {
	out := &v1.SafetyLimits{MaxTxPowerW: s.MaxTXPowerW, MaxCommandsPerSecond: s.MaxCommandsPerSecond, SwrAlarm: s.SWRAlarm}
	for _, r := range s.TXAllowed {
		out.TxAllowed = append(out.TxAllowed, &v1.FrequencyRange{MinHz: r.MinHz, MaxHz: r.MaxHz, MaxPowerW: r.MaxPowerW, Label: r.Label})
	}
	return out
}

// SafetyGo converts proto safety limits (ConfigureDevice).
func SafetyGo(s *v1.SafetyLimits) manager.SafetyLimits {
	out := manager.SafetyLimits{MaxTXPowerW: s.GetMaxTxPowerW(), MaxCommandsPerSecond: s.GetMaxCommandsPerSecond(), SWRAlarm: s.GetSwrAlarm()}
	for _, r := range s.GetTxAllowed() {
		out.TXAllowed = append(out.TXAllowed, manager.FreqRange{MinHz: r.MinHz, MaxHz: r.MaxHz, MaxPowerW: r.MaxPowerW, Label: r.Label})
	}
	return out
}

func violationsPB(vs []manager.Violation) []*v1.Violation {
	out := make([]*v1.Violation, 0, len(vs))
	for _, v := range vs {
		out = append(out, &v1.Violation{Key: v.Key, Code: enumOf[v1.ViolationCode](v1.ViolationCode_value, "VIOLATION_CODE_", v.Code), Message: v.Message})
	}
	return out
}

func checksPB(cs []manager.Check) []*v1.VerificationCheck {
	out := make([]*v1.VerificationCheck, 0, len(cs))
	for _, c := range cs {
		out = append(out, &v1.VerificationCheck{Check: c.Check, Passed: c.Passed, Detail: c.Detail})
	}
	return out
}

func resultPB(r manager.Result) *v1.ChangesetResult {
	out := &v1.ChangesetResult{
		ChangesetId: r.ChangesetID, Status: enumOf[v1.ChangesetStatus](v1.ChangesetStatus_value, "CHANGESET_STATUS_", r.Status),
		Violations: violationsPB(r.Violations), NewVersion: r.NewVersion, Verification: checksPB(r.Verification), LatencyMs: r.LatencyMs,
	}
	for _, d := range r.Diff {
		e := &v1.DiffEntry{Key: d.Key, After: valuePB(d.After), Risk: enumOf[v1.RiskTier](v1.RiskTier_value, "RISK_TIER_", d.Risk)}
		if d.Before != nil {
			e.Before = valuePB(*d.Before)
		}
		out.Diff = append(out.Diff, e)
	}
	return out
}

func leasePB(l *manager.Lease) *v1.ControlLease {
	if l == nil {
		return nil
	}
	h := l.Holder
	return &v1.ControlLease{DeviceId: l.DeviceID, HolderId: l.HolderID, Holder: actorPB(&h), ExpiresAt: ts(l.ExpiresAt)}
}

func eventPB(e manager.Event) *v1.SubscribeResponse {
	out := &v1.SubscribeResponse{DeviceId: e.DeviceID, Time: ts(e.Time)}
	switch e.Kind {
	case manager.EventStateChanged:
		out.Event = &v1.SubscribeResponse_StateChanged{StateChanged: &v1.StateChanged{
			Version: e.Version, Changes: valuesPB(e.Changes), Source: enumOf[v1.ChangeSource](v1.ChangeSource_value, "CHANGE_SOURCE_", e.Source),
			Actor: actorPB(e.Actor), ChangesetId: e.ChangesetID,
		}}
	case manager.EventTelemetry:
		out.Event = &v1.SubscribeResponse_Telemetry{Telemetry: &v1.Telemetry{Meters: e.Meters}}
	case manager.EventAlarm:
		a := e.Alarm
		out.Event = &v1.SubscribeResponse_Alarm{Alarm: &v1.Alarm{
			Code: a.Code, Severity: enumOf[v1.AlarmSeverity](v1.AlarmSeverity_value, "ALARM_SEVERITY_", a.Severity), Active: a.Active, Message: a.Message,
		}}
	case manager.EventConnectionChanged:
		out.Event = &v1.SubscribeResponse_ConnectionChanged{ConnectionChanged: &v1.ConnectionChanged{State: connPB(e.Connection), Detail: e.Detail}}
	case manager.EventControlChanged:
		out.Event = &v1.SubscribeResponse_ControlChanged{ControlChanged: &v1.ControlChanged{Lease: leasePB(e.Lease)}}
	}
	return out
}
