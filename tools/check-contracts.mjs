#!/usr/bin/env node
// Checks that the Milestone 0 contracts are valid and agree with each other:
//   catalog <-> schemas <-> policy <-> driver profile <-> band plan <-> examples
//   C ABI header compiles and a smoke driver runs
//   protobuf API lints and builds, and the generated client is current
// Usage: npm run check

import { readFileSync, readdirSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import YAML from "yaml";
import Ajv2020 from "ajv/dist/2020.js";
import { deriveCapabilities, bandplanRanges } from "../packages/radio-model/derive.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const p = (...parts) => join(root, ...parts);
const yaml = (f) => YAML.parse(readFileSync(p(f), "utf8"));
const json = (f) => JSON.parse(readFileSync(p(f), "utf8"));

let failures = 0;
const fail = (where, msg) => { failures++; console.error(`  ✗ ${where}: ${msg}`); };
const section = (name) => console.log(`\n${name}`);
const ok = (msg) => console.log(`  ✓ ${msg}`);

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
const validate = (schemaFile, data, where) => {
  const v = ajv.getSchema(json(schemaFile).$id) ?? ajv.compile(json(schemaFile));
  if (!v(data)) {
    for (const e of v.errors) fail(where, `${e.instancePath || "/"} ${e.message}`);
    return false;
  }
  return true;
};

// ---------------------------------------------------------------- catalog
section("Catalog");
const catalog = yaml("packages/radio-model/catalog.yaml");
if (validate("packages/radio-model/schema/catalog.schema.json", catalog, "catalog.yaml")) ok("matches catalog.schema.json");

const params = new Map(catalog.params.map((x) => [x.key, x]));
const meters = new Map(catalog.meters.map((x) => [x.key, x]));
const actions = new Map(catalog.actions.map((x) => [x.name, x]));
const allNames = [...catalog.params.map((x) => x.key), ...catalog.meters.map((x) => x.key), ...catalog.actions.map((x) => x.name)];
const dupes = allNames.filter((k, i) => allNames.indexOf(k) !== i);
dupes.length ? fail("catalog.yaml", `duplicate names: ${dupes.join(", ")}`) : ok(`${params.size} params, ${meters.size} meters, ${actions.size} actions, all unique`);
for (const x of catalog.params) {
  if (x.access === "ro" && x.risk !== "read") fail("catalog.yaml", `${x.key} is read-only but risk is ${x.risk}`);
  if (x.access === "rw" && x.risk === "read") fail("catalog.yaml", `${x.key} is writable but risk is read`);
}
for (const a of catalog.actions) if (a.transmits && a.risk !== "tx") fail("catalog.yaml", `action ${a.name} transmits but risk is ${a.risk}`);
ok("risk tiers consistent with access and transmitting");

// ----------------------------------------------------------------- policy
section("Policy");
const policy = yaml("packages/radio-model/policy/default-policy.yaml");
const risks = new Set([...catalog.params, ...catalog.actions].map((x) => x.risk));
for (const r of risks) if (!policy.tiers[r]) fail("default-policy.yaml", `no rules for risk tier "${r}"`);
for (const k of policy.ai.never) if (!params.has(k) && !actions.has(k)) fail("default-policy.yaml", `ai.never lists unknown key ${k}`);
if (policy.tiers.system.ai_agent !== "deny") fail("default-policy.yaml", "the AI must never get system actions");
if (policy.tiers.tx.ai_agent !== "require_human_approval") fail("default-policy.yaml", "tx changes from the AI must need human approval");
if (!policy.ai.never.includes("ptt")) fail("default-policy.yaml", "ptt must be in ai.never");
if (!["require_approval", "deny"].includes(policy.tiers.tx.unlicensed)) fail("default-policy.yaml", "tiers.tx.unlicensed must be require_approval or deny");
if (!policy.approvals?.never?.includes("ptt")) fail("default-policy.yaml", "ptt must be in approvals.never");
for (const k of policy.approvals?.never ?? []) if (!params.has(k) && !actions.has(k)) fail("default-policy.yaml", `approvals.never lists unknown key ${k}`);
if (!(policy.approvals?.ttl_seconds > 0)) fail("default-policy.yaml", "approvals.ttl_seconds must be positive");
for (const r of policy.tiers.tx.approver_roles ?? []) if (!policy.tiers.tx.user_roles.includes(r)) fail("default-policy.yaml", `approver role ${r} cannot change tx settings itself`);
ok(`covers tiers: ${[...risks].join(", ")}; AI limits in place`);

// ---------------------------------------------------------------- profile
section("Driver profile: icom/ic7300mk2.yaml");
const profile = yaml("drivers/profiles/icom/ic7300mk2.yaml");
const profileParams = profile.params ?? {};
for (const [key, m] of Object.entries(profileParams)) {
  const c = params.get(key);
  if (!c) { fail("ic7300mk2.yaml", `unknown catalog key ${key}`); continue; }
  if (m.write && c.access === "ro") fail("ic7300mk2.yaml", `${key} is read-only in the catalog but has a write command`);
  if (c.type === "enum" && m.codes) {
    for (const v of Object.keys(m.codes)) if (!c.values.includes(v)) fail("ic7300mk2.yaml", `${key}: value ${v} is not in the catalog`);
  }
}
for (const key of Object.keys(profile.actions ?? {})) if (!actions.has(key)) fail("ic7300mk2.yaml", `unknown action ${key}`);
for (const [key, m] of Object.entries(profile.meters ?? {})) {
  if (!meters.has(key)) fail("ic7300mk2.yaml", `unknown meter ${key}`);
  const raws = m.calibration.map(([raw]) => raw);
  if (raws.some((r, i) => i > 0 && r <= raws[i - 1]) || raws.some((r) => r < 0 || r > 255))
    fail("ic7300mk2.yaml", `${key}: calibration raw values must increase within 0..255`);
}
for (const key of Object.keys(profile.capabilities.limits ?? {})) if (!profileParams[key]) fail("ic7300mk2.yaml", `limits for unmapped key ${key}`);
const unverified = [
  ...Object.entries(profileParams), ...Object.entries(profile.actions ?? {}), ...Object.entries(profile.meters ?? {}),
].filter(([, m]) => m.verify).map(([k]) => k);
ok(`${Object.keys(profileParams).length} params, ${Object.keys(profile.actions).length} actions, ${Object.keys(profile.meters).length} meters map to the catalog`);
console.log(`  ! ${unverified.length} entries still marked verify: true (check against the CI-V Reference Guide)`);

// What the icom-civ driver's describe() will return for this profile.
const caps = deriveCapabilities(catalog, profile);
if (validate("packages/radio-model/schema/capabilities.schema.json", caps, "derived capabilities")) ok("derived capabilities document matches capabilities.schema.json");
for (const r of caps.tx_ranges_hz) {
  if (r.min_hz >= r.max_hz) fail("ic7300mk2.yaml", `bad TX range ${r.label}`);
  if (!caps.rx_ranges_hz.some((x) => r.min_hz >= x.min_hz && r.max_hz <= x.max_hz)) fail("ic7300mk2.yaml", `TX range ${r.label} outside RX coverage`);
}

// -------------------------------------------------------------- band plan
section("Band plan: example-us-extra.yaml");
const plan = yaml("packages/radio-model/bandplans/example-us-extra.yaml");
const planRanges = bandplanRanges(plan);
for (const b of planRanges) {
  if (b.min_hz >= b.max_hz) fail("bandplan", `${b.label}: min >= max`);
  if (!caps.tx_ranges_hz.some((r) => b.min_hz >= r.min_hz && b.max_hz <= r.max_hz))
    console.log(`  ! ${b.label} is outside the IC-7300MK2's TX ranges (the radio will refuse it anyway)`);
}
ok(`${planRanges.length} TX ranges well formed`);
const inPlan = (hz) => planRanges.some((b) => hz >= b.min_hz && hz <= b.max_hz);

// --------------------------------------------------------------- examples
section("Examples");
const typeOk = (c, v) =>
  ({ int: Number.isInteger(v), real: typeof v === "number", bool: typeof v === "boolean", enum: typeof v === "string" && c.values.includes(v), string: typeof v === "string" })[c.type];
for (const f of readdirSync(p("packages/radio-model/examples")).sort()) {
  const doc = json(`packages/radio-model/examples/${f}`);
  if (!validate("packages/radio-model/schema/changeset.schema.json", doc, f)) continue;
  const values = doc.changes ?? Object.fromEntries(doc.diff.map((d) => [d.key, d.after]));
  for (const [key, v] of Object.entries(values)) {
    const c = params.get(key);
    if (!c) { fail(f, `unknown key ${key}`); continue; }
    if (c.access !== "rw") fail(f, `${key} is read-only`);
    if (!typeOk(c, v)) fail(f, `${key}: ${JSON.stringify(v)} is not a valid ${c.type}`);
    const cap = caps.params[key];
    if (!cap) fail(f, `${key} is not supported by the IC-7300MK2`);
    else if (cap.values && !cap.values.includes(String(v))) fail(f, `${key}: ${v} not offered by the IC-7300MK2`);
    else if (typeof v === "number" && ((cap.min !== undefined && v < cap.min) || (cap.max !== undefined && v > cap.max))) fail(f, `${key}: ${v} out of range`);
  }
  for (const d of doc.diff ?? []) if (d.risk !== params.get(d.key)?.risk) fail(f, `${d.key}: diff risk ${d.risk} disagrees with catalog`);
  if (doc.status === "rejected") {
    const bp = doc.violations.find((x) => x.code === "BAND_PLAN");
    if (bp && inPlan(values[bp.key])) fail(f, `example claims ${values[bp.key]} Hz is outside the band plan, but it is inside`);
  }
  ok(f);
}

// ------------------------------------------------------------------ C ABI
section("C driver ABI");
try {
  const out = join(mkdtempSync(join(tmpdir(), "abi-")), "abi-smoke");
  execFileSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-fvisibility=hidden",
    "-I", p("drivers/include"), p("tools/abi-smoke.c"), "-o", out], { stdio: "pipe" });
  ok("radio_driver.h compiles cleanly with -Wall -Wextra -Wpedantic -Werror");
  ok(execFileSync(out, { encoding: "utf8" }).trim());
  execFileSync("c++", ["-std=c++17", "-Wall", "-Werror", "-fsyntax-only", "-x", "c++", "-I", p("drivers/include"), "-"],
    { input: '#include "radio_driver.h"\nint main() { return RD_OK; }\n', stdio: ["pipe", "pipe", "pipe"] });
  ok("radio_driver.h also compiles as C++");
} catch (e) {
  fail("radio_driver.h", (e.stderr?.toString() || e.message).trim());
}

// ------------------------------------------------------------------ proto
section("Device manager API (protobuf)");
const buf = p("node_modules/.bin/buf");
for (const cmd of [["lint"], ["build"]]) {
  try {
    execFileSync(buf, cmd, { cwd: p("proto"), stdio: "pipe" });
    ok(`buf ${cmd[0]} passes`);
  } catch (e) {
    fail(`buf ${cmd[0]}`, (e.stdout?.toString() + e.stderr?.toString()).trim() || e.message);
  }
}

// The committed TypeScript client must match the proto (npm run gen:proto).
try {
  const out = mkdtempSync(join(tmpdir(), "rc-proto-"));
  execFileSync(buf, ["generate", "proto", "--template", "proto/buf.gen.es.yaml", "-o", out], { cwd: root, stdio: "pipe" });
  const rel = "apps/web/src/generated/radio/v1/radio_pb.ts";
  if (readFileSync(join(out, rel), "utf8") === readFileSync(p(rel), "utf8")) ok("generated TypeScript is up to date");
  else fail(rel, "out of date: run npm run gen:proto");
} catch (e) {
  fail("buf generate", (e.stdout?.toString() + e.stderr?.toString()).trim() || e.message);
}

console.log(failures ? `\n${failures} problem(s) found.` : "\nAll contracts consistent.");
process.exit(failures ? 1 : 0);
