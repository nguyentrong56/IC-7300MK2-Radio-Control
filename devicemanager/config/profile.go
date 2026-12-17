// Package config reads the device manager's configuration and the driver
// profiles it hands to drivers.
package config

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"

	"gopkg.in/yaml.v3"
)

// Profile is a driver profile (drivers/profiles/...), kept as a generic
// document: only the driver interprets it.
type Profile struct {
	Path string
	Doc  map[string]any
	// JSON is the profile as JSON with the YAML's key order kept: code
	// tables are listed in the order the radio presents them.
	JSON json.RawMessage
}

// ID is the profile's profile_id.
func (p *Profile) ID() string { s, _ := p.Doc["profile_id"].(string); return s }

// Driver is the driver the profile is written for.
func (p *Profile) Driver() string { s, _ := p.Doc["driver"].(string); return s }

// LoadProfile reads a YAML profile.
func LoadProfile(path string) (*Profile, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var doc map[string]any
	if err := yaml.Unmarshal(b, &doc); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if doc == nil {
		return nil, fmt.Errorf("%s: empty profile", path)
	}
	var node yaml.Node
	if err := yaml.Unmarshal(b, &node); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	var buf bytes.Buffer
	if err := writeJSON(&buf, &node); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &Profile{Path: path, Doc: doc, JSON: buf.Bytes()}, nil
}

// writeJSON converts a YAML node to JSON, keeping mapping order.
func writeJSON(w *bytes.Buffer, n *yaml.Node) error {
	switch n.Kind {
	case yaml.DocumentNode:
		if len(n.Content) == 0 {
			w.WriteString("null")
			return nil
		}
		return writeJSON(w, n.Content[0])
	case yaml.AliasNode:
		return writeJSON(w, n.Alias)
	case yaml.MappingNode:
		w.WriteByte('{')
		for i := 0; i+1 < len(n.Content); i += 2 {
			if i > 0 {
				w.WriteByte(',')
			}
			k, _ := json.Marshal(n.Content[i].Value)
			w.Write(k)
			w.WriteByte(':')
			if err := writeJSON(w, n.Content[i+1]); err != nil {
				return err
			}
		}
		w.WriteByte('}')
	case yaml.SequenceNode:
		w.WriteByte('[')
		for i, c := range n.Content {
			if i > 0 {
				w.WriteByte(',')
			}
			if err := writeJSON(w, c); err != nil {
				return err
			}
		}
		w.WriteByte(']')
	case yaml.ScalarNode:
		var v any
		if err := n.Decode(&v); err != nil {
			return fmt.Errorf("line %d: %w", n.Line, err)
		}
		b, err := json.Marshal(v)
		if err != nil {
			return fmt.Errorf("line %d: %w", n.Line, err)
		}
		w.Write(b)
	}
	return nil
}

// DriverConfig builds the JSON a driver's open() takes: the profile and the
// connection settings.
func DriverConfig(p *Profile, connection map[string]any) (string, error) {
	b, err := json.Marshal(struct {
		Profile    json.RawMessage `json:"profile"`
		Connection map[string]any  `json:"connection"`
	}{p.JSON, connection})
	if err != nil {
		return "", fmt.Errorf("profile %s cannot be sent as JSON: %w", p.Path, err)
	}
	return string(b), nil
}
