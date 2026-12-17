// Loads the v1 contracts and derives the documents other layers need from them.
// Used by tools/check-contracts.mjs and by the web app's model generator, so
// both see exactly the same capabilities and safety limits.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";

export const CONTRACT_FILES = {
  catalog: "packages/radio-model/catalog.yaml",
  policy: "packages/radio-model/policy/default-policy.yaml",
  bandplan: "packages/radio-model/bandplans/example-us-extra.yaml",
  profile: "drivers/profiles/icom/ic7300mk2.yaml",
};

export function loadContracts(root) {
  const yaml = (f) => YAML.parse(readFileSync(join(root, f), "utf8"));
  return Object.fromEntries(Object.entries(CONTRACT_FILES).map(([name, file]) => [name, yaml(file)]));
}

// What the icom-civ driver's describe() will return for a profile.
export function deriveCapabilities(catalog, profile) {
  const params = new Map(catalog.params.map((x) => [x.key, x]));
  const profileParams = profile.params ?? {};
  return {
    catalog_version: catalog.catalog_version,
    identity: {
      vendor: profile.model.vendor,
      model: profile.model.name,
      driver_id: profile.driver,
      driver_version: "0.0.0",
      profile_id: profile.profile_id,
    },
    rx_ranges_hz: profile.capabilities.rx_ranges_hz,
    tx_ranges_hz: profile.capabilities.tx_ranges_hz,
    params: Object.fromEntries(
      Object.entries(profileParams)
        .filter(([key]) => params.has(key))
        .map(([key, m]) => {
          const c = params.get(key);
          const entry = { access: m.write && c.access === "rw" ? "rw" : "ro", ...(profile.capabilities.limits?.[key] ?? {}) };
          if (c.type === "enum") entry.values = m.codes ? Object.keys(m.codes) : c.values;
          if (c.min !== undefined && entry.min === undefined) entry.min = c.min;
          if (c.max !== undefined && entry.max === undefined) entry.max = c.max;
          return [key, entry];
        }),
    ),
    meters: Object.keys(profile.meters ?? {}),
    actions: Object.keys(profile.actions ?? {}),
    memory_channels: profile.capabilities.memory_channels,
  };
}

// Every range the band plan allows transmitting in (bands plus channels).
export function bandplanRanges(plan) {
  return [
    ...plan.bands.map((b) => ({ label: b.label, min_hz: b.min_hz, max_hz: b.max_hz, max_power_w: b.max_power_w })),
    ...(plan.channels ?? []).map((c) => ({
      label: c.label,
      min_hz: c.center_hz - c.width_hz / 2,
      max_hz: c.center_hz + c.width_hz / 2,
      max_power_w: c.max_power_w,
    })),
  ];
}

// SafetyLimits (radio.proto) that the Control API hands the device manager.
export function deriveSafetyLimits(caps, plan) {
  return {
    tx_allowed: bandplanRanges(plan),
    max_tx_power_w: caps.params["tx.power_w"]?.max ?? 0,
    max_commands_per_second: 20,
    swr_alarm: 3.0,
  };
}
