package manager

import (
	"fmt"
	"log"
	"sort"
	"sync"
)

// Manager holds the devices and fans their events out to subscribers.
type Manager struct {
	cat  *Catalog
	logf func(format string, args ...any)

	mu      sync.RWMutex
	devices map[string]*Device

	subMu sync.Mutex
	subs  map[*subscription]struct{}
}

type subscription struct {
	ids    map[string]bool // empty: all devices
	meters bool
	ch     chan Event
	closed bool
}

// Options for New.
type Options struct {
	// Logf receives log lines; nil uses the standard logger.
	Logf func(format string, args ...any)
}

// New returns an empty manager.
func New(cat *Catalog, opts Options) *Manager {
	if opts.Logf == nil {
		opts.Logf = log.Printf
	}
	return &Manager{cat: cat, logf: opts.Logf, devices: map[string]*Device{}, subs: map[*subscription]struct{}{}}
}

// Catalog returns the catalog in use.
func (m *Manager) Catalog() *Catalog { return m.cat }

// Configure adds a device or replaces one with the same id.
func (m *Manager) Configure(cfg DeviceConfig) error {
	if cfg.ID == "" {
		return &Error{Code: "invalid_argument", Message: "device id is required"}
	}
	if cfg.DriverPath == "" || cfg.ProfilePath == "" {
		return &Error{Code: "invalid_argument", Message: fmt.Sprintf("device %s needs a driver and a profile", cfg.ID)}
	}
	m.mu.Lock()
	old := m.devices[cfg.ID]
	delete(m.devices, cfg.ID)
	m.mu.Unlock()
	if old != nil {
		old.close()
	}
	d := newDevice(m, cfg)
	m.mu.Lock()
	m.devices[cfg.ID] = d
	m.mu.Unlock()
	return nil
}

// Remove stops and forgets a device.
func (m *Manager) Remove(id string) error {
	m.mu.Lock()
	d := m.devices[id]
	delete(m.devices, id)
	m.mu.Unlock()
	if d == nil {
		return notFound(id)
	}
	d.close()
	return nil
}

// Close stops every device (releasing PTT first).
func (m *Manager) Close() {
	m.mu.Lock()
	devs := m.devices
	m.devices = map[string]*Device{}
	m.mu.Unlock()
	for _, d := range devs {
		d.close()
	}
	m.subMu.Lock()
	for s := range m.subs {
		s.closed = true
		close(s.ch)
	}
	m.subs = map[*subscription]struct{}{}
	m.subMu.Unlock()
}

func (m *Manager) device(id string) (*Device, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	d := m.devices[id]
	if d == nil {
		return nil, notFound(id)
	}
	return d, nil
}

// List returns every device, by id.
func (m *Manager) List() []DeviceInfo {
	m.mu.RLock()
	devs := make([]*Device, 0, len(m.devices))
	for _, d := range m.devices {
		devs = append(devs, d)
	}
	m.mu.RUnlock()
	out := make([]DeviceInfo, 0, len(devs))
	for _, d := range devs {
		out = append(out, d.info())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Get returns one device.
func (m *Manager) Get(id string) (DeviceInfo, error) {
	d, err := m.device(id)
	if err != nil {
		return DeviceInfo{}, err
	}
	return d.info(), nil
}

// Capabilities returns the driver's capabilities JSON.
func (m *Manager) Capabilities(id string) (string, error) {
	d, err := m.device(id)
	if err != nil {
		return "", err
	}
	return d.capabilities()
}

// State returns current settings and meters.
func (m *Manager) State(id string) (State, error) {
	d, err := m.device(id)
	if err != nil {
		return State{}, err
	}
	return d.state(), nil
}

// Alarms returns a device's active alarms.
func (m *Manager) Alarms(id string) ([]Alarm, error) {
	d, err := m.device(id)
	if err != nil {
		return nil, err
	}
	return d.Alarms(), nil
}

// Lease returns who holds control, or nil.
func (m *Manager) Lease(id string) (*Lease, error) {
	d, err := m.device(id)
	if err != nil {
		return nil, err
	}
	return d.currentLease(), nil
}

// Validate is the dry run.
func (m *Manager) Validate(cs Changeset) (Result, error) {
	d, err := m.device(cs.DeviceID)
	if err != nil {
		return Result{}, err
	}
	return d.validate(cs), nil
}

// Apply checks, writes, reads back and verifies a changeset.
func (m *Manager) Apply(cs Changeset) (Result, error) {
	d, err := m.device(cs.DeviceID)
	if err != nil {
		return Result{}, err
	}
	var res Result
	if err := d.call(func() { res = d.apply(cs) }); err != nil {
		return Result{}, err
	}
	return res, nil
}

// Action runs a catalog action.
func (m *Manager) Action(req ActionRequest) (ActionResult, error) {
	d, err := m.device(req.DeviceID)
	if err != nil {
		return ActionResult{}, err
	}
	var res ActionResult
	if err := d.call(func() { res = d.action(req) }); err != nil {
		return ActionResult{}, err
	}
	return res, nil
}

// Acquire takes or renews the control lease.
func (m *Manager) Acquire(req AcquireRequest) (AcquireResult, error) {
	d, err := m.device(req.DeviceID)
	if err != nil {
		return AcquireResult{}, err
	}
	if req.HolderID == "" {
		return AcquireResult{}, &Error{Code: "invalid_argument", Message: "holder_id is required"}
	}
	return d.acquire(req), nil
}

// Release gives control back. An unknown token is ignored.
func (m *Manager) Release(id, token string) error {
	d, err := m.device(id)
	if err != nil {
		return err
	}
	d.release(token)
	return nil
}

// Subscribe streams events. The channel closes if the subscriber falls too
// far behind (it should resubscribe and reload the state) or when cancel is
// called.
func (m *Manager) Subscribe(ids []string, meters bool) (<-chan Event, func()) {
	s := &subscription{ids: map[string]bool{}, meters: meters, ch: make(chan Event, 512)}
	for _, id := range ids {
		s.ids[id] = true
	}
	m.subMu.Lock()
	m.subs[s] = struct{}{}
	m.subMu.Unlock()
	cancel := func() {
		m.subMu.Lock()
		defer m.subMu.Unlock()
		if _, ok := m.subs[s]; ok {
			delete(m.subs, s)
			if !s.closed {
				s.closed = true
				close(s.ch)
			}
		}
	}
	return s.ch, cancel
}

func (m *Manager) publish(e Event) {
	m.subMu.Lock()
	defer m.subMu.Unlock()
	for s := range m.subs {
		if len(s.ids) > 0 && !s.ids[e.DeviceID] {
			continue
		}
		if e.Kind == EventTelemetry && !s.meters {
			continue
		}
		select {
		case s.ch <- e:
		default:
			// Too far behind: end the stream rather than lose state changes silently.
			delete(m.subs, s)
			s.closed = true
			close(s.ch)
		}
	}
}

func (m *Manager) metersWanted(id string) bool {
	m.subMu.Lock()
	defer m.subMu.Unlock()
	for s := range m.subs {
		if s.meters && (len(s.ids) == 0 || s.ids[id]) {
			return true
		}
	}
	return false
}
