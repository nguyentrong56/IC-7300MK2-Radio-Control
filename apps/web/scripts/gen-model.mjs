// Builds src/generated/model.json from the v1 contracts: catalog, derived
// capabilities, band plan, safety limits and policy. Run by predev, prebuild,
// pretest and pretypecheck, so the app always matches the contracts.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadContracts, deriveCapabilities, deriveSafetyLimits } from "../../../packages/radio-model/derive.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const { catalog, policy, bandplan, profile } = loadContracts(root);
const capabilities = deriveCapabilities(catalog, profile);
const model = { catalog, capabilities, bandplan, safety_limits: deriveSafetyLimits(capabilities, bandplan), policy };
const out = join(here, "../src/generated/model.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(model, null, 2) + "\n");
console.log(`model.json: ${Object.keys(capabilities.params).length} params for ${capabilities.identity.model}`);
