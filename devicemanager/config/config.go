package config

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// File is the device manager's configuration (see devicemanager/devicemanager.example.yaml).
// Relative paths are relative to the file. ${VAR} and ${VAR:-default} are
// replaced from the environment.
type File struct {
	Listen      string   `yaml:"listen"`
	Catalog     string   `yaml:"catalog"`
	DriversDir  string   `yaml:"drivers_dir"`
	ProfilesDir string   `yaml:"profiles_dir"`
	Devices     []Device `yaml:"devices"`

	dir string
}

// Device is one radio in the config file.
type Device struct {
	ID         string         `yaml:"id"`
	Name       string         `yaml:"name"`
	Driver     string         `yaml:"driver"`  // driver id (a library in drivers_dir) or a path
	Profile    string         `yaml:"profile"` // profile_id (in profiles_dir) or a path
	Connection map[string]any `yaml:"connection"`
	Enabled    *bool          `yaml:"enabled"`
	Safety     Safety         `yaml:"safety"`
}

// Safety is the hard limits for one device.
type Safety struct {
	Bandplan             string  `yaml:"bandplan"`
	MaxTXPowerW          float64 `yaml:"max_tx_power_w"`
	MaxCommandsPerSecond float64 `yaml:"max_commands_per_second"`
	SWRAlarm             float64 `yaml:"swr_alarm"`
	MinSupplyV           float64 `yaml:"min_supply_v"`
	TXTimeoutSeconds     float64 `yaml:"tx_timeout_seconds"`
}

// TXTimeout is the TX timeout as a duration (0: the default).
func (s Safety) TXTimeout() time.Duration {
	return time.Duration(s.TXTimeoutSeconds * float64(time.Second))
}

// Load reads a config file.
func Load(path string) (*File, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	expanded := os.Expand(string(b), func(k string) string {
		// ${VAR:-default}
		name, def, hasDef := strings.Cut(k, ":-")
		if v := os.Getenv(name); v != "" || !hasDef {
			return v
		}
		return def
	})
	var f File
	dec := yaml.NewDecoder(strings.NewReader(expanded))
	dec.KnownFields(true)
	if err := dec.Decode(&f); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	f.dir = filepath.Dir(abs)
	if f.Listen == "" {
		f.Listen = "127.0.0.1:50051"
	}
	seen := map[string]bool{}
	for _, d := range f.Devices {
		if d.ID == "" {
			return nil, fmt.Errorf("%s: every device needs an id", path)
		}
		if seen[d.ID] {
			return nil, fmt.Errorf("%s: device id %s is used twice", path, d.ID)
		}
		seen[d.ID] = true
	}
	return &f, nil
}

// Path resolves a path from the file.
func (f *File) Path(p string) string {
	if p == "" || filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(f.dir, p)
}

// DriverPath finds a driver library: a path, or an id in drivers_dir.
func (f *File) DriverPath(driver string) (string, error) {
	if driver == "" {
		return "", fmt.Errorf("no driver given")
	}
	if strings.ContainsRune(driver, '/') || strings.HasSuffix(driver, ".so") || strings.HasSuffix(driver, ".dylib") {
		return f.Path(driver), nil
	}
	ext := ".so"
	if runtime.GOOS == "darwin" {
		ext = ".dylib"
	}
	p := filepath.Join(f.Path(f.DriversDir), driver+ext)
	if _, err := os.Stat(p); err != nil {
		return "", fmt.Errorf("driver %s: no %s (build the drivers with make -C drivers)", driver, p)
	}
	return p, nil
}

// ProfilePath finds a profile: a path, or a profile_id in profiles_dir.
func (f *File) ProfilePath(profile string) (string, error) {
	if profile == "" {
		return "", fmt.Errorf("no profile given")
	}
	if strings.HasSuffix(profile, ".yaml") || strings.HasSuffix(profile, ".yml") {
		return f.Path(profile), nil
	}
	dir := f.Path(f.ProfilesDir)
	var found string
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || found != "" || !strings.HasSuffix(p, ".yaml") {
			return err
		}
		if prof, perr := LoadProfile(p); perr == nil && prof.ID() == profile {
			found = p
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if found == "" {
		return "", fmt.Errorf("no profile %s in %s", profile, dir)
	}
	return found, nil
}
