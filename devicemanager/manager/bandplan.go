package manager

import (
	"fmt"
	"os"

	"gopkg.in/yaml.v3"
)

// LoadBandplan reads a band plan (packages/radio-model/bandplans/) and
// returns where it allows transmitting: its bands plus its channels (the
// same rule as packages/radio-model/derive.mjs bandplanRanges).
func LoadBandplan(path string) ([]FreqRange, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var plan struct {
		Bands    []FreqRange `yaml:"bands"`
		Channels []struct {
			Label     string  `yaml:"label"`
			CenterHz  int64   `yaml:"center_hz"`
			WidthHz   int64   `yaml:"width_hz"`
			MaxPowerW float64 `yaml:"max_power_w"`
		} `yaml:"channels"`
	}
	if err := yaml.Unmarshal(b, &plan); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	out := append([]FreqRange(nil), plan.Bands...)
	for _, c := range plan.Channels {
		out = append(out, FreqRange{MinHz: c.CenterHz - c.WidthHz/2, MaxHz: c.CenterHz + c.WidthHz/2, MaxPowerW: c.MaxPowerW, Label: c.Label})
	}
	return out, nil
}
