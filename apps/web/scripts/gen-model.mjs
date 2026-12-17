// Builds src/generated/model.json from the v1 contracts: catalog, derived
// capabilities, band plan, safety limits and policy. Run by predev, prebuild,
// pretest and pretypecheck, so the app always matches the contracts.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadContracts, deriveCapabilities, deriveSafetyLimits } from "../../../packages/radio-model/derive.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const { catalog, policy, bandplan, profile, profiles } = loadContracts(root);
const capabilities = deriveCapabilities(catalog, profile);
// Every radio profile, for the mock device manager (npm run dev without a
// device manager runs one mock radio per entry in MOCK_RADIOS).
const profileCaps = Object.fromEntries(profiles.map(({ doc }) => [doc.profile_id, deriveCapabilities(catalog, doc)]));
const model = { catalog, capabilities, profiles: profileCaps, bandplan, safety_limits: deriveSafetyLimits(capabilities, bandplan), policy };
const out = join(here, "../src/generated/model.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(model, null, 2) + "\n");
console.log(`model.json: ${Object.values(profileCaps).map((c) => `${c.identity.model} (${Object.keys(c.params).length} params)`).join(", ")}`);
