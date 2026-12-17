package manager

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/driver"
)

const (
	pollSliceMs     = 20
	reconnectPeriod = 3 * time.Second
	maxLeaseTTL     = 3600
	defaultLeaseTTL = 300
	// Time for the transmitter to settle before SWR is checked after keying.
	swrSettle = 120 * time.Millisecond
)

// Device is one radio. A goroutine locked to one OS thread (the driver ABI
// requires it) owns the driver instance; everything that talks to the radio
// runs there, in order.
type Device struct {
	m   *Manager
	cfg DeviceConfig
	cat *Catalog

	reqs chan func()
	stop chan struct{}
	done chan struct{}

	// Used only on the device goroutine.
	drv         *driver.Driver
	inst        *driver.Instance
	needRefresh bool
	poweredOff  bool // switched off on purpose: no LINK_LOST alarm
	lastAttempt time.Time

	mu         sync.Mutex // guards everything below
	caps       *Capabilities
	capsJSON   string
	values     Values
	version    uint64
	meters     map[string]float64
	conn       string
	connDetail string
	lastSeen   time.Time
	updatedAt  time.Time
	lease      *leaseState
	alarms     map[string]*Alarm
	cmdTimes   []time.Time
	keyedSince time.Time
}

type leaseState struct {
	token string
	lease Lease
}

func newDevice(m *Manager, cfg DeviceConfig) *Device {
	if cfg.Safety.MaxCommandsPerSecond <= 0 {
		cfg.Safety.MaxCommandsPerSecond = 20
	}
	if cfg.Safety.SWRAlarm <= 0 {
		cfg.Safety.SWRAlarm = 3
	}
	if cfg.Safety.TXTimeout <= 0 {
		cfg.Safety.TXTimeout = 120 * time.Second
	}
	if cfg.Safety.MinSupplyV <= 0 {
		cfg.Safety.MinSupplyV = 11.5
	}
	d := &Device{
		m: m, cfg: cfg, cat: m.cat,
		reqs: make(chan func()), stop: make(chan struct{}), done: make(chan struct{}),
		values: Values{}, version: 1, meters: map[string]float64{}, conn: ConnConnecting,
		alarms: map[string]*Alarm{},
	}
	if !cfg.Enabled {
		d.conn = ConnDisabled
	}
	go d.run()
	return d
}

// ------------------------------------------------------------ goroutine

func (d *Device) run() {
	runtime.LockOSThread()
	defer close(d.done)
	defer func() {
		if d.inst != nil {
			if d.isKeyed() {
				_, _ = d.inst.Set([]driver.KeyValue{{Key: "ptt", Value: Value{Type: driver.Bool}}})
			}
			d.inst.Close()
		}
	}()
	for {
		select {
		case <-d.stop:
			return
		case f := <-d.reqs:
			f()
			continue
		default:
		}
		if !d.cfg.Enabled || d.inst == nil {
			if d.cfg.Enabled && time.Since(d.lastAttempt) >= reconnectPeriod {
				d.lastAttempt = time.Now()
				d.connect()
				continue
			}
			select {
			case <-d.stop:
				return
			case f := <-d.reqs:
				f()
			case <-time.After(200 * time.Millisecond):
			}
			continue
		}
		_ = d.inst.Poll(pollSliceMs, d.wantMeters())
		if d.needRefresh {
			d.needRefresh = false
			d.refreshAndEmit(SourcePoll, nil, "")
		}
		d.tick()
	}
}

// call runs f on the device goroutine and waits for it.
func (d *Device) call(f func()) error {
	ran := make(chan struct{})
	select {
	case d.reqs <- func() { defer close(ran); f() }:
	case <-d.done:
		return &Error{Code: "unavailable", Message: "device " + d.cfg.ID + " has been removed"}
	}
	select {
	case <-ran:
		return nil
	case <-d.done:
		return &Error{Code: "unavailable", Message: "device " + d.cfg.ID + " has been removed"}
	}
}

func (d *Device) close() {
	close(d.stop)
	<-d.done
}

func (d *Device) connect() {
	fail := func(detail string) {
		d.setConn(ConnOffline, detail)
	}
	var err error
	if d.drv == nil {
		d.drv, err = driver.Load(d.cfg.DriverPath)
		if err != nil {
			fail(err.Error())
			return
		}
	}
	prof, err := config.LoadProfile(d.cfg.ProfilePath)
	if err != nil {
		fail(err.Error())
		return
	}
	cfgJSON, err := config.DriverConfig(prof, d.cfg.Connection)
	if err != nil {
		fail(err.Error())
		return
	}
	var logs []string
	inst, err := d.drv.Open(cfgJSON, driver.Handlers{
		Event: d.onDriverEvent,
		Log: func(level int, msg string) {
			logs = append(logs, msg)
			d.m.logf("%s: driver: %s", d.cfg.ID, msg)
		},
	})
	if err != nil {
		fail(strings.Join(append([]string{err.Error()}, logs...), "; "))
		return
	}
	js, err := inst.Describe()
	if err != nil {
		inst.Close()
		fail(err.Error())
		return
	}
	caps, err := parseCapabilities(js)
	if err != nil {
		inst.Close()
		fail(err.Error())
		return
	}
	d.mu.Lock()
	d.caps, d.capsJSON = caps, js
	d.mu.Unlock()
	d.inst = inst
	d.refreshAndEmit(SourcePoll, nil, "")
}

// onDriverEvent runs on the device goroutine, inside Poll, Set or Action.
func (d *Device) onDriverEvent(e driver.Event) {
	switch e.Kind {
	case driver.EventState:
		changes := Values{}
		for _, kv := range e.Values {
			changes[kv.Key] = kv.Value
		}
		d.mu.Lock()
		changed, writable := d.mergeLocked(changes)
		d.mu.Unlock()
		if len(changed) == 0 {
			return
		}
		source := SourcePoll
		if writable {
			source = SourceRadioPanel
		}
		d.emitState(changed, source, nil, "")
	case driver.EventTelemetry:
		meters := map[string]float64{}
		for _, kv := range e.Values {
			if n, ok := number(kv.Value); ok {
				meters[kv.Key] = math.Round(n*100) / 100
			}
		}
		d.mu.Lock()
		for k, v := range meters {
			d.meters[k] = v
		}
		d.lastSeen = time.Now()
		d.mu.Unlock()
		d.m.publish(Event{DeviceID: d.cfg.ID, Time: time.Now(), Kind: EventTelemetry, Meters: meters})
		d.checkMeterAlarms()
	case driver.EventLink:
		if len(e.Values) == 0 {
			return
		}
		switch e.Values[0].Value.Str {
		case "ONLINE":
			d.poweredOff = false
			d.setConn(ConnOnline, "")
			d.needRefresh = true
		case "DEGRADED":
			d.setConn(ConnDegraded, "the radio is slow to answer or returning errors")
		case "OFFLINE":
			detail := "the radio does not answer"
			if d.poweredOff {
				detail = "the radio is switched off"
			}
			d.setConn(ConnOffline, detail)
		}
	case driver.EventAlarm:
		for _, kv := range e.Values {
			code := strings.TrimPrefix(kv.Key, "alarm.")
			d.setAlarm(code, kv.Value.Bool, "Reported by the radio: "+code)
		}
	}
}

func (d *Device) setConn(state, detail string) {
	d.mu.Lock()
	if d.conn == state && d.connDetail == detail {
		d.mu.Unlock()
		return
	}
	d.conn, d.connDetail = state, detail
	if state == ConnOnline {
		d.lastSeen = time.Now()
	}
	powered := state == ConnOnline || state == ConnDegraded
	var changed Values
	if d.cat.Param("radio.powered") != nil {
		changed, _ = d.mergeLocked(Values{"radio.powered": {Type: driver.Bool, Bool: powered}})
	}
	d.mu.Unlock()
	d.m.publish(Event{DeviceID: d.cfg.ID, Time: time.Now(), Kind: EventConnectionChanged, Connection: state, Detail: detail})
	if len(changed) > 0 {
		d.emitState(changed, SourcePoll, nil, "")
	}
	d.setAlarm("LINK_LOST", state == ConnOffline && !d.poweredOff && d.cfg.Enabled, "The device manager cannot reach the radio: "+detail+".")
}

// mergeLocked records values; returns what changed and whether any of it
// was a writable setting (which moves the version).
func (d *Device) mergeLocked(vals Values) (Values, bool) {
	changed := Values{}
	writable := false
	for k, v := range vals {
		if old, ok := d.values[k]; ok && old.Equal(v) {
			continue
		}
		d.values[k] = v
		changed[k] = v
		if !d.cat.isStatus(k) {
			writable = true
		}
		if k == "ptt" {
			if v.Bool {
				d.keyedSince = time.Now()
			} else {
				d.keyedSince = time.Time{}
			}
		}
	}
	if writable {
		d.version++
	}
	if len(changed) > 0 {
		d.updatedAt = time.Now()
	}
	return changed, writable
}

// refresh reads every parameter from the radio and records the values.
// It returns what changed.
func (d *Device) refresh() (Values, error) {
	if d.inst == nil {
		return nil, fmt.Errorf("not connected")
	}
	d.mu.Lock()
	keys := make([]string, 0, len(d.caps.Params))
	for k := range d.caps.Params {
		keys = append(keys, k)
	}
	d.mu.Unlock()
	sort.Strings(keys)
	vals, err := d.inst.Get(keys)
	if err != nil {
		st := driver.StatusOf(err)
		if st == driver.Timeout || st == driver.Comm {
			return nil, err
		}
		// One key cannot be read right now (for example the filter width
		// in FM): read the others one by one.
		vals = map[string]Value{}
		for _, k := range keys {
			v, kerr := d.inst.Get([]string{k})
			if kerr != nil {
				st := driver.StatusOf(kerr)
				if st == driver.Timeout || st == driver.Comm {
					return nil, kerr
				}
				continue
			}
			vals[k] = v[k]
		}
	}
	out := Values{}
	for k, v := range vals {
		if p := d.cat.Param(k); p != nil {
			if nv, ok := normalize(p, v); ok {
				v = nv
			}
		}
		out[k] = v
	}
	d.mu.Lock()
	changed, _ := d.mergeLocked(out)
	d.lastSeen = time.Now()
	d.mu.Unlock()
	return changed, nil
}

func (d *Device) refreshAndEmit(source string, actor *Actor, csID string) Values {
	changed, err := d.refresh()
	if err != nil {
		d.m.logf("%s: refresh: %v", d.cfg.ID, err)
		return nil
	}
	if len(changed) > 0 {
		d.emitState(changed, source, actor, csID)
	}
	return changed
}

func (d *Device) emitState(changes Values, source string, actor *Actor, csID string) {
	d.mu.Lock()
	v := d.version
	d.mu.Unlock()
	d.m.publish(Event{DeviceID: d.cfg.ID, Time: time.Now(), Kind: EventStateChanged, Version: v, Changes: changes, Source: source, Actor: actor, ChangesetID: csID})
}

// ---------------------------------------------------------------- tick

func (d *Device) tick() {
	now := time.Now()
	d.mu.Lock()
	var expired bool
	if d.lease != nil && !now.Before(d.lease.lease.ExpiresAt) {
		d.lease = nil
		expired = true
	}
	keyed := !d.keyedSince.IsZero()
	timedOut := keyed && now.Sub(d.keyedSince) >= d.cfg.Safety.TXTimeout
	transmitting := d.values["status.transmitting"].Bool || keyed
	hz := txHz(d.values)
	outside := transmitting && d.conn != ConnOffline && !inRanges(hz, d.cfg.Safety.TXAllowed)
	d.mu.Unlock()

	if expired {
		d.m.publish(Event{DeviceID: d.cfg.ID, Time: now, Kind: EventControlChanged})
		if keyed {
			d.unkey("lease-expired")
			return
		}
	}
	if timedOut {
		d.unkey("tx-timeout")
		return
	}
	d.setAlarm("TX_OUTSIDE_BAND_PLAN", outside, fmt.Sprintf("The radio is transmitting on %s, outside the band plan.", formatMHz(hz)))
	if outside && keyed {
		d.unkey("outside-band-plan")
	}
}

// unkey releases PTT on the safety kernel's own authority.
func (d *Device) unkey(why string) {
	if d.inst == nil {
		return
	}
	_, err := d.inst.Set([]driver.KeyValue{{Key: "ptt", Value: Value{Type: driver.Bool}}})
	if err != nil {
		d.m.logf("%s: unkey (%s) failed: %v", d.cfg.ID, why, err)
	}
	d.mu.Lock()
	changed, _ := d.mergeLocked(Values{"ptt": {Type: driver.Bool}})
	d.mu.Unlock()
	more, _ := d.refresh()
	for k, v := range more {
		changed[k] = v
	}
	if len(changed) > 0 {
		d.emitState(changed, SourceSafety, &Actor{Type: "system", ID: why}, "")
	}
}

func (d *Device) isKeyed() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return !d.keyedSince.IsZero()
}

func (d *Device) wantMeters() bool {
	return d.m.metersWanted(d.cfg.ID) || d.isKeyed()
}

func (d *Device) checkMeterAlarms() {
	d.mu.Lock()
	swr, hasSWR := d.meters["meter.swr"]
	vd, hasVd := d.meters["meter.vd_v"]
	keyed := !d.keyedSince.IsZero()
	limit, minV := d.cfg.Safety.SWRAlarm, d.cfg.Safety.MinSupplyV
	d.mu.Unlock()
	if hasSWR {
		d.setAlarm("HIGH_SWR", keyed && swr > limit, fmt.Sprintf("SWR %.1f is above %.1f. Stop transmitting and tune the antenna.", swr, limit))
	}
	if hasVd {
		d.setAlarm("LOW_SUPPLY_VOLTAGE", vd > 0 && vd < minV, fmt.Sprintf("Supply voltage %.1f V is below %.1f V.", vd, minV))
	}
}

func (d *Device) setAlarm(code string, active bool, message string) {
	d.mu.Lock()
	_, was := d.alarms[code]
	if was == active {
		d.mu.Unlock()
		return
	}
	a := &Alarm{Code: code, Severity: d.cat.severity(code), Active: active, Message: message}
	if active {
		d.alarms[code] = a
	} else {
		delete(d.alarms, code)
	}
	d.mu.Unlock()
	d.m.publish(Event{DeviceID: d.cfg.ID, Time: time.Now(), Kind: EventAlarm, Alarm: a})
}

// Alarms returns the active alarms.
func (d *Device) Alarms() []Alarm {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]Alarm, 0, len(d.alarms))
	for _, a := range d.alarms {
		out = append(out, *a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Code < out[j].Code })
	return out
}

// ---------------------------------------------------------------- reads

func (d *Device) info() DeviceInfo {
	d.mu.Lock()
	defer d.mu.Unlock()
	conn, _ := json.Marshal(redact(d.cfg.Connection))
	info := DeviceInfo{
		ID: d.cfg.ID, Name: d.cfg.Name, Safety: d.cfg.Safety, Enabled: d.cfg.Enabled,
		ConnectionState: d.conn, LastSeen: d.lastSeen, ConnectionJSON: string(conn),
	}
	if d.caps != nil {
		info.DriverID = d.caps.Identity.DriverID
		info.ProfileID = d.caps.Identity.ProfileID
		info.Vendor = d.caps.Identity.Vendor
		info.Model = d.caps.Identity.Model
	}
	return info
}

// redact drops secrets from connection settings before they are shown.
func redact(c map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range c {
		lk := strings.ToLower(k)
		if strings.Contains(lk, "password") || strings.Contains(lk, "secret") || strings.Contains(lk, "token") || strings.Contains(lk, "community") {
			continue
		}
		out[k] = v
	}
	return out
}

func (d *Device) state() State {
	d.mu.Lock()
	defer d.mu.Unlock()
	params := make(Values, len(d.values))
	for k, v := range d.values {
		params[k] = v
	}
	meters := make(map[string]float64, len(d.meters))
	for k, v := range d.meters {
		meters[k] = v
	}
	return State{Version: d.version, Params: params, Meters: meters, ConnectionState: d.conn, UpdatedAt: d.updatedAt}
}

func (d *Device) capabilities() (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.capsJSON == "" {
		return "", &Error{Code: "unavailable", Message: "the radio has not been reached yet, so its capabilities are unknown"}
	}
	return d.capsJSON, nil
}

// ---------------------------------------------------------------- lease

func (d *Device) acquire(req AcquireRequest) AcquireResult {
	now := time.Now()
	ttl := req.TTLSeconds
	if ttl == 0 {
		ttl = defaultLeaseTTL
	}
	if ttl > maxLeaseTTL {
		ttl = maxLeaseTTL
	}
	d.mu.Lock()
	if d.lease != nil && !now.Before(d.lease.lease.ExpiresAt) {
		d.lease = nil
	}
	cur := d.lease
	if cur != nil && cur.lease.HolderID != req.HolderID && !req.Force {
		l := cur.lease
		d.mu.Unlock()
		return AcquireResult{Granted: false, Lease: &l}
	}
	token := newID("ctl")
	if cur != nil && cur.lease.HolderID == req.HolderID {
		token = cur.token
	}
	changed := cur == nil || cur.lease.HolderID != req.HolderID
	lease := Lease{DeviceID: d.cfg.ID, HolderID: req.HolderID, Holder: req.Actor, ExpiresAt: now.Add(time.Duration(ttl) * time.Second)}
	d.lease = &leaseState{token: token, lease: lease}
	d.mu.Unlock()
	if changed {
		l := lease
		d.m.publish(Event{DeviceID: d.cfg.ID, Time: now, Kind: EventControlChanged, Lease: &l})
	}
	return AcquireResult{Granted: true, Token: token, Lease: &lease}
}

func (d *Device) release(token string) {
	d.mu.Lock()
	if d.lease == nil || d.lease.token != token {
		d.mu.Unlock()
		return
	}
	d.lease = nil
	keyed := !d.keyedSince.IsZero()
	d.mu.Unlock()
	if keyed {
		_ = d.call(func() { d.unkey("control-released") })
	}
	d.m.publish(Event{DeviceID: d.cfg.ID, Time: time.Now(), Kind: EventControlChanged})
}

func (d *Device) currentLease() *Lease {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.lease == nil || !time.Now().Before(d.lease.lease.ExpiresAt) {
		return nil
	}
	l := d.lease.lease
	return &l
}

func (d *Device) holdsLocked(token string) bool {
	return d.lease != nil && token != "" && d.lease.token == token && time.Now().Before(d.lease.lease.ExpiresAt)
}

func (d *Device) noControlLocked() Violation {
	if d.lease != nil && time.Now().Before(d.lease.lease.ExpiresAt) {
		return Violation{Code: VNoControl, Message: d.lease.lease.Holder.ID + " has control of this radio."}
	}
	return Violation{Code: VNoControl, Message: "Take control of the radio first."}
}

func (d *Device) rateLimitedLocked() bool {
	now := time.Now()
	kept := d.cmdTimes[:0]
	for _, t := range d.cmdTimes {
		if now.Sub(t) < time.Second {
			kept = append(kept, t)
		}
	}
	d.cmdTimes = kept
	if float64(len(d.cmdTimes)) >= d.cfg.Safety.MaxCommandsPerSecond {
		return true
	}
	d.cmdTimes = append(d.cmdTimes, now)
	return false
}

// ---------------------------------------------------------------- helpers

func newID(prefix string) string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func inRanges(hz int64, rs []FreqRange) bool {
	return findRange(hz, rs) != nil
}

func findRange(hz int64, rs []FreqRange) *FreqRange {
	for i := range rs {
		if hz >= rs[i].MinHz && hz <= rs[i].MaxHz {
			return &rs[i]
		}
	}
	return nil
}

// txHz is where the radio would transmit: the other VFO when split is on, plus XIT.
func txHz(v Values) int64 {
	hz := v["rx.freq_hz"].Int
	if v["split.enabled"].Bool {
		hz = v["tx.freq_hz"].Int
	}
	if v["xit.enabled"].Bool {
		hz += v["rit.offset_hz"].Int
	}
	return hz
}
