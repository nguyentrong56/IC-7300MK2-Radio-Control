// Package app builds a running device manager from its config file.
package app

import (
	"encoding/json"
	"fmt"

	"radiocontrol/devicemanager/config"
	"radiocontrol/devicemanager/manager"
	"radiocontrol/devicemanager/server"
	v1 "radiocontrol/gen/radio/v1"
)

// App is a configured manager and its API.
type App struct {
	File    *config.File
	Manager *manager.Manager
	Service *server.Service
}

// Build loads the catalog and starts every device in the file.
func Build(f *config.File, opts manager.Options) (*App, error) {
	catPath := f.Path(f.Catalog)
	if catPath == "" {
		return nil, fmt.Errorf("catalog is required (packages/radio-model/catalog.yaml)")
	}
	cat, err := manager.LoadCatalog(catPath)
	if err != nil {
		return nil, err
	}
	m := manager.New(cat, opts)
	a := &App{File: f, Manager: m}
	for _, d := range f.Devices {
		cfg, err := a.deviceConfig(d)
		if err != nil {
			m.Close()
			return nil, fmt.Errorf("device %s: %w", d.ID, err)
		}
		if err := m.Configure(cfg); err != nil {
			m.Close()
			return nil, err
		}
	}
	a.Service = server.New(m, a.resolve)
	return a, nil
}

// Close stops every device, releasing PTT first.
func (a *App) Close() { a.Manager.Close() }

func (a *App) deviceConfig(d config.Device) (manager.DeviceConfig, error) {
	drv, err := a.File.DriverPath(d.Driver)
	if err != nil {
		return manager.DeviceConfig{}, err
	}
	prof, err := a.File.ProfilePath(d.Profile)
	if err != nil {
		return manager.DeviceConfig{}, err
	}
	var allowed []manager.FreqRange
	if d.Safety.Bandplan != "" {
		if allowed, err = manager.LoadBandplan(a.File.Path(d.Safety.Bandplan)); err != nil {
			return manager.DeviceConfig{}, err
		}
	}
	name := d.Name
	if name == "" {
		name = d.ID
	}
	return manager.DeviceConfig{
		ID: d.ID, Name: name, DriverPath: drv, ProfilePath: prof, Connection: d.Connection,
		Enabled: d.Enabled == nil || *d.Enabled,
		Safety: manager.SafetyLimits{
			TXAllowed: allowed, MaxTXPowerW: d.Safety.MaxTXPowerW, MaxCommandsPerSecond: d.Safety.MaxCommandsPerSecond,
			SWRAlarm: d.Safety.SWRAlarm, MinSupplyV: d.Safety.MinSupplyV, TXTimeout: d.Safety.TXTimeout(),
		},
	}, nil
}

// resolve serves ConfigureDevice: driver and profile by id, limits as sent.
func (a *App) resolve(d *v1.Device) (manager.DeviceConfig, error) {
	cfg, err := a.deviceConfig(config.Device{ID: d.Id, Name: d.Name, Driver: d.DriverId, Profile: d.ProfileId})
	if err != nil {
		return cfg, err
	}
	if d.ConnectionJson != "" {
		if err := json.Unmarshal([]byte(d.ConnectionJson), &cfg.Connection); err != nil {
			return cfg, fmt.Errorf("connection_json: %w", err)
		}
	}
	cfg.Enabled = d.Enabled
	cfg.Safety = server.SafetyGo(d.SafetyLimits)
	return cfg, nil
}
