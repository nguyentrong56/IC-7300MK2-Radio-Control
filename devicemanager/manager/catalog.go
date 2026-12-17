package manager

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"

	"gopkg.in/yaml.v3"

	"radiocontrol/devicemanager/driver"
)

// CatalogParam is one parameter in packages/radio-model/catalog.yaml.
type CatalogParam struct {
	Key    string   `yaml:"key"`
	Label  string   `yaml:"label"`
	Type   string   `yaml:"type"` // int, real, bool, enum, string
	Unit   string   `yaml:"unit"`
	Values []string `yaml:"values"`
	Min    *float64 `yaml:"min"`
	Max    *float64 `yaml:"max"`
	Access string   `yaml:"access"`
	Risk   string   `yaml:"risk"`
	Poll   string   `yaml:"poll"`
}

// CatalogAction is one action in the catalog.
type CatalogAction struct {
	Name      string `yaml:"name"`
	Label     string `yaml:"label"`
	Risk      string `yaml:"risk"`
	Transmits bool   `yaml:"transmits"`
}

// CatalogAlarm is one alarm code.
type CatalogAlarm struct {
	Code     string `yaml:"code"`
	Severity string `yaml:"severity"`
}

// Catalog is the shared vocabulary of keys, actions and alarms.
type Catalog struct {
	Version int             `yaml:"catalog_version"`
	Params  []CatalogParam  `yaml:"params"`
	Actions []CatalogAction `yaml:"actions"`
	Alarms  []CatalogAlarm  `yaml:"alarms"`

	params  map[string]*CatalogParam
	actions map[string]*CatalogAction
	alarms  map[string]*CatalogAlarm
}

// LoadCatalog reads catalog.yaml.
func LoadCatalog(path string) (*Catalog, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c Catalog
	if err := yaml.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	c.index()
	return &c, nil
}

func (c *Catalog) index() {
	c.params = map[string]*CatalogParam{}
	for i := range c.Params {
		c.params[c.Params[i].Key] = &c.Params[i]
	}
	c.actions = map[string]*CatalogAction{}
	for i := range c.Actions {
		c.actions[c.Actions[i].Name] = &c.Actions[i]
	}
	c.alarms = map[string]*CatalogAlarm{}
	for i := range c.Alarms {
		c.alarms[c.Alarms[i].Code] = &c.Alarms[i]
	}
}

// Param looks up a parameter.
func (c *Catalog) Param(key string) *CatalogParam { return c.params[key] }

// Action looks up an action.
func (c *Catalog) Action(name string) *CatalogAction { return c.actions[name] }

func (c *Catalog) severity(code string) string {
	if a := c.alarms[code]; a != nil {
		return a.Severity
	}
	return "major"
}

// Status keys are read-only: they never move the state version.
func (c *Catalog) isStatus(key string) bool {
	p := c.params[key]
	return p == nil || p.Access == "ro"
}

// Capabilities is what the driver's describe() reports.
type Capabilities struct {
	CatalogVersion int `json:"catalog_version"`
	Identity       struct {
		Vendor        string `json:"vendor"`
		Model         string `json:"model"`
		DriverID      string `json:"driver_id"`
		DriverVersion string `json:"driver_version"`
		ProfileID     string `json:"profile_id"`
	} `json:"identity"`
	RXRanges       []FreqRange         `json:"rx_ranges_hz"`
	TXRanges       []FreqRange         `json:"tx_ranges_hz"`
	Params         map[string]ParamCap `json:"params"`
	Meters         []string            `json:"meters"`
	Actions        []string            `json:"actions"`
	MemoryChannels *struct {
		First int `json:"first"`
		Last  int `json:"last"`
	} `json:"memory_channels"`
}

// ParamCap is what this radio supports for one parameter.
type ParamCap struct {
	Access  string            `json:"access"`
	Min     *float64          `json:"min"`
	Max     *float64          `json:"max"`
	Step    *float64          `json:"step"`
	Values  []string          `json:"values"`
	PerMode map[string]MinMax `json:"per_mode"`
}

// MinMax overrides a range for one mode.
type MinMax struct {
	Min *float64 `json:"min"`
	Max *float64 `json:"max"`
}

func parseCapabilities(js string) (*Capabilities, error) {
	var c Capabilities
	if err := json.Unmarshal([]byte(js), &c); err != nil {
		return nil, fmt.Errorf("driver capabilities are not valid: %w", err)
	}
	return &c, nil
}

func (c *Capabilities) hasAction(name string) bool {
	for _, a := range c.Actions {
		if a == name {
			return true
		}
	}
	return false
}

// limits returns min, max and step for a parameter in a mode.
func (pc ParamCap) limits(mode string) (min, max, step *float64) {
	min, max, step = pc.Min, pc.Max, pc.Step
	if o, ok := pc.PerMode[mode]; ok {
		if o.Min != nil {
			min = o.Min
		}
		if o.Max != nil {
			max = o.Max
		}
	}
	return
}

// ---------------------------------------------------------------- values

// typeOf maps catalog types to driver types.
func typeOf(p *CatalogParam) driver.Type {
	switch p.Type {
	case "int":
		return driver.Int
	case "real":
		return driver.Real
	case "bool":
		return driver.Bool
	case "enum":
		return driver.Enum
	}
	return driver.String
}

// normalize converts a value to the catalog type where that loses nothing
// (an int sent for a real, a whole real sent for an int).
func normalize(p *CatalogParam, v Value) (Value, bool) {
	want := typeOf(p)
	if v.Type == want {
		return v, true
	}
	switch {
	case want == driver.Real && v.Type == driver.Int:
		return Value{Type: driver.Real, Real: float64(v.Int)}, true
	case want == driver.Int && v.Type == driver.Real && v.Real == math.Trunc(v.Real) && math.Abs(v.Real) < 1<<53:
		return Value{Type: driver.Int, Int: int64(v.Real)}, true
	case want == driver.Enum && v.Type == driver.String:
		return Value{Type: driver.Enum, Str: v.Str}, true
	}
	return v, false
}

func number(v Value) (float64, bool) {
	switch v.Type {
	case driver.Int:
		return float64(v.Int), true
	case driver.Real:
		return v.Real, true
	}
	return 0, false
}

func describeType(t string) string {
	switch t {
	case "int":
		return "a whole number"
	case "real":
		return "a number"
	case "bool":
		return "on or off"
	case "enum":
		return "one of the listed values"
	}
	return "text"
}

func fmtNum(f float64) string {
	if f == math.Trunc(f) {
		return fmt.Sprintf("%d", int64(f))
	}
	return fmt.Sprintf("%g", f)
}

// checkValue is the type, enum and range check (the same rules and
// messages as apps/web/src/lib/radio.ts checkValue).
func checkValue(p *CatalogParam, pc ParamCap, v Value, mode string) *Violation {
	if v.Type != typeOf(p) {
		return &Violation{p.Key, VWrongType, fmt.Sprintf("%s must be %s.", p.Label, describeType(p.Type))}
	}
	if p.Type == "enum" {
		allowed := pc.Values
		if allowed == nil {
			allowed = p.Values
		}
		ok := false
		for _, a := range allowed {
			ok = ok || a == v.Str
		}
		if !ok {
			return &Violation{p.Key, VInvalidValue, fmt.Sprintf("%s cannot be %s. Choose %s.", p.Label, v.Str, strings.Join(allowed, ", "))}
		}
	}
	if n, isNum := number(v); isNum {
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return &Violation{p.Key, VWrongType, fmt.Sprintf("%s must be %s.", p.Label, describeType(p.Type))}
		}
		min, max, step := pc.limits(mode)
		if min == nil {
			min = p.Min
		}
		if max == nil {
			max = p.Max
		}
		if (min != nil && n < *min) || (max != nil && n > *max) {
			unit := ""
			if p.Unit != "" {
				unit = " " + p.Unit
			}
			where := ""
			if _, ok := pc.PerMode[mode]; ok && mode != "" {
				where = " in " + mode
			}
			lo, hi := "?", "?"
			if min != nil {
				lo = fmtNum(*min)
			}
			if max != nil {
				hi = fmtNum(*max)
			}
			return &Violation{p.Key, VOutOfRange, fmt.Sprintf("%s must be %s–%s%s%s.", p.Label, lo, hi, unit, where)}
		}
		if step != nil && *step > 1 && min != nil && math.Mod(n-*min, *step) != 0 {
			unit := ""
			if p.Unit != "" {
				unit = " " + p.Unit
			}
			return &Violation{p.Key, VInvalidValue, fmt.Sprintf("%s moves in steps of %s%s.", p.Label, fmtNum(*step), unit)}
		}
	}
	return nil
}

// formatMHz matches apps/web/src/lib/radio.ts: at least 3 decimals, no trailing zeros beyond.
func formatMHz(hz int64) string {
	s := strings.TrimRight(fmt.Sprintf("%.6f", float64(hz)/1e6), "0")
	whole, frac, _ := strings.Cut(s, ".")
	for len(frac) < 3 {
		frac += "0"
	}
	return whole + "." + frac + " MHz"
}
