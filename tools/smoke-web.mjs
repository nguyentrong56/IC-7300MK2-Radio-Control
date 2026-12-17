#!/usr/bin/env node
// End-to-end smoke test of the built web app: starts `next start`, then
// drives the Control API over HTTP and SSE the way the browser does.
// Run after `npm run build`.   Usage: npm run smoke
//
// It runs twice with the same checks: on the mock device manager, then on
// the real one (tools/stack.mjs: CI-V emulator <- icom-civ C driver <- Go
// device manager, over ConnectRPC). SMOKE_MOCK_ONLY=1 skips the second.
//
// Each run starts from an empty database and walks the whole workflow:
// first-run setup, accounts and roles, control, confirmation, an approval
// from an unlicensed operator to a licensed one, presets, audit, history,
// alarms, and a server restart that must keep all of it.
// SMOKE_DATABASE_URL (postgres://.../postgres) runs it on real Postgres in
// a throwaway database; without it, on PGlite in a temporary folder.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.SMOKE_PORT ?? 3123);
const base = `http://127.0.0.1:${port}`;

let failures = 0;
const ok = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => {
  failures++;
  console.error(`  ✗ ${msg}`);
};
const expect = (cond, msg, detail) => (cond ? ok(msg) : fail(`${msg}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`));

const STACK_BASE = 51000; // emulator 51001, its control API 51002, device manager 51051
let server;
let log = "";

function startWeb(env) {
  log = "";
  server = spawn(join(root, "node_modules/.bin/next"), ["start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: join(root, "apps/web"),
    env: { ...process.env, NODE_ENV: "production", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
}

async function stopWeb() {
  if (!server || server.exitCode !== null) return;
  server.kill("SIGTERM");
  await once(server, "exit");
}

/** Starts the emulator and device manager; resolves when the device manager answers. */
async function startStack() {
  const stack = spawn("node", [join(root, "tools/stack.mjs")], {
    cwd: root,
    env: { ...process.env, STACK_PORT_BASE: String(STACK_BASE) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  stack.stdout.on("data", (d) => (out += d));
  stack.stderr.on("data", (d) => (out += d));
  // The first run builds the driver and binaries (in Docker without Go).
  for (let i = 0; i < 900; i++) {
    if (stack.exitCode !== null) throw new Error(`stack exited:\n${out}`);
    try {
      const r = await fetch(`http://127.0.0.1:${STACK_BASE + 51}/healthz`);
      if (r.ok) return stack;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  stack.kill("SIGTERM");
  throw new Error(`device manager did not start:\n${out}`);
}

/** A fresh, empty database for one run: { env, drop }. */
async function freshDatabase() {
  const admin = process.env.SMOKE_DATABASE_URL;
  if (!admin) {
    const dir = mkdtempSync(join(tmpdir(), "rc-smoke-"));
    return { label: "PGlite", env: { PGLITE_DIR: dir }, drop: async () => rmSync(dir, { recursive: true, force: true }) };
  }
  const { default: pg } = await import("pg");
  const name = `rc_smoke_${process.pid}_${Date.now()}`;
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  await c.query(`create database ${name}`);
  await c.end();
  const url = new URL(admin);
  url.pathname = `/${name}`;
  return {
    label: "Postgres",
    env: { DATABASE_URL: url.toString() },
    drop: async () => {
      const d = new pg.Client({ connectionString: admin });
      await d.connect();
      await d.query(`drop database if exists ${name} with (force)`);
      await d.end();
    },
  };
}

async function waitForServer() {
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${base}/api/auth/me?setup=1`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${log}`);
}

const PASSWORD = randomBytes(12).toString("base64url"); // throwaway, this run only

class Client {
  cookie = "";
  /** POST /api/auth/setup or /login; keeps the session cookie. */
  async signIn(path, body) {
    const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) });
    this.cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
    return { status: r.status, body: await r.json(), setCookie: r.headers.get("set-cookie") ?? "" };
  }
  login(username) {
    return this.signIn("/api/auth/login", { username, password: PASSWORD });
  }
  async get(path) {
    const r = await fetch(base + path, { headers: { cookie: this.cookie } });
    return r.json();
  }
  async status(path) {
    return (await fetch(base + path, { headers: { cookie: this.cookie }, redirect: "manual" })).status;
  }
  async send(method, path, body) {
    // Like a browser: same-origin requests carry Origin.
    const r = await fetch(base + path, { method, headers: { "content-type": "application/json", cookie: this.cookie, origin: base }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, body: await r.json() };
  }
  post(path, body) {
    return this.send("POST", path, body);
  }
  async version() {
    return (await this.get("/api/radios/hf-1")).state.version;
  }
  async change(changes, extra = {}) {
    return (await this.post("/api/radios/hf-1/changesets", { changes, expected_version: await this.version(), ...extra })).body;
  }
}

/** Collects SSE events from the stream for `ms` milliseconds. */
async function collectEvents(client, ms, during) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/radios/hf-1/events`, { headers: { cookie: client.cookie }, signal: ac.signal });
  const events = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const type = chunk.match(/^event: (.*)$/m)?.[1];
          const data = chunk.match(/^data: (.*)$/m)?.[1];
          if (type && data) events.push({ type, data: JSON.parse(data) });
        }
      }
    } catch {
      /* aborted */
    }
  })();
  await new Promise((r) => setTimeout(r, 300));
  await during?.();
  await new Promise((r) => setTimeout(r, ms));
  ac.abort();
  await pump;
  return { events, contentType: res.headers.get("content-type") };
}

/** Pretends someone used the radio's own front panel. */
async function panel(mode, a, changes) {
  if (mode === "mock") return a.post("/api/radios/hf-1/dev/panel", { changes });
  await fetch(`http://127.0.0.1:${STACK_BASE + 2}/panel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ freq_hz: changes["rx.freq_hz"] }),
  });
}

async function checks(mode, db) {
  await waitForServer();

  // ---- first run: no accounts, everything asks you to sign in
  expect((await fetch(`${base}/`, { redirect: "manual" })).status === 307, "console redirects to sign-in");
  const loginPage = await fetch(`${base}/login`).then((r) => r.text());
  expect(loginPage.includes("Set up Radio Control"), "sign-in page offers first-run setup");
  const anon = new Client();
  expect((await anon.status("/api/radios/hf-1")) === 401, "API needs a session");

  const admin = new Client();
  let r = await admin.signIn("/api/auth/setup", { username: "admin", name: "Station Admin", callsign: "w1aw", password: PASSWORD });
  expect(r.status === 200 && r.body.user.role === "admin" && r.body.user.callsign === "W1AW", "first run creates the admin", r.body);
  expect(/HttpOnly/i.test(r.setCookie) && /SameSite=Lax/i.test(r.setCookie), "session cookie is HttpOnly and SameSite");
  r = await new Client().signIn("/api/auth/setup", { username: "eve", name: "Eve", callsign: "", password: PASSWORD });
  expect(r.status === 409, "setup works only once", r);

  // ---- accounts and roles
  for (const [username, role, licensed, name] of [
    ["ana", "operator", true, "Ana"],
    ["nick", "operator", false, "Nick"],
    ["vic", "viewer", false, "Vic"],
  ]) {
    r = await admin.post("/api/users", { username, name, callsign: "", role, licensed, password: PASSWORD });
    expect(r.status === 200 && r.body.role === role, `admin adds ${role} ${name}${licensed ? " (licensed)" : ""}`, r);
  }
  const a = new Client(); // Ana, licensed operator
  const novice = new Client(); // Nick, unlicensed operator
  const viewer = new Client();
  expect((await a.login("ana")).status === 200, "operator signs in");
  await novice.login("nick");
  await viewer.login("vic");
  r = await new Client().signIn("/api/auth/login", { username: "ana", password: "wrong password" });
  expect(r.status === 401, "wrong password refused", r);
  expect((await a.status("/api/users")) === 403, "only admins list accounts");
  const evil = await fetch(`${base}/api/radios/hf-1/control`, { method: "POST", headers: { "content-type": "application/json", cookie: a.cookie, origin: "http://evil.example" }, body: "{}" });
  expect(evil.status === 403, "cross-site request refused");

  const page = await fetch(`${base}/`, { headers: { cookie: a.cookie } }).then((x) => x.text());
  expect(page.includes("IC-7300MK2") && page.includes("Hold to talk"), "page renders the radio console when signed in");
  const me = await a.get("/api/auth/me");
  expect(me.user?.username === "ana" && me.holder_id?.startsWith("web-"), "who am I");

  const devices = await a.get("/api/radios");
  expect(devices.length === 1 && devices[0].model === "IC-7300MK2", "lists the radio", devices);
  expect(devices[0].driver_id === (mode === "mock" ? "mock" : "icom-civ"), `talks to the ${mode === "mock" ? "mock" : "real"} device manager`, devices[0].driver_id);

  const snap = await a.get("/api/radios/hf-1");
  expect(snap.capabilities.params["rx.freq_hz"] && snap.state.version >= 1, "snapshot has capabilities and state");
  expect(snap.can_approve === true && snap.presets.some((p) => p.builtin), "snapshot: licensed operator may approve; built-in presets seeded");
  if (mode !== "mock") {
    // The C driver and the web build (packages/radio-model/derive.mjs) read
    // the same profile: they must agree on what the radio can do.
    const derived = JSON.parse(readFileSync(join(root, "apps/web/src/generated/model.json"), "utf8")).capabilities;
    const sorted = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])])) : Array.isArray(o) ? o.map(sorted) : o);
    const strip = (c) => sorted({ ...c, identity: { ...c.identity, driver_version: undefined } });
    const same = JSON.stringify(strip(snap.capabilities)) === JSON.stringify(strip(derived));
    expect(same, "driver capabilities match the profile as the web app reads it");
  }

  // ---- operating
  r = await a.change({ "rx.freq_hz": 7074000, mode: "LSB" });
  expect(r.result.status === "applied", "rx changeset applied", r);

  r = await a.change({ "tx.power_w": 40 });
  expect(r.confirmation_required === true && r.result.status === "validated", "tx change asks for confirmation", r);
  r = await a.change({ "tx.power_w": 40 }, { confirm: true });
  expect(r.result.status === "applied", "confirmed tx change applied", r);

  await a.change({ "rx.freq_hz": 7350000 });
  r = await a.change({ ptt: true }, { confirm: true });
  expect(r.result.status === "rejected" && r.result.violations[0]?.code === "BAND_PLAN", "PTT outside the band plan refused", r);

  r = await a.change({ "rx.freq_hz": 7074000 }, { expected_version: 0 });
  expect(r.result.violations?.[0]?.code === "VERSION_CONFLICT", "stale version refused", r);

  r = await novice.change({ "rx.freq_hz": 7075000 });
  expect(r.result.violations?.[0]?.code === "NO_CONTROL" && r.result.violations[0].message.startsWith("Ana has control"), "another user cannot change the radio, and is told who has it", r);
  r = await viewer.change({ "rx.freq_hz": 7075000 });
  expect(r.result.violations?.[0]?.code === "FORBIDDEN", "viewers change nothing", r);

  const op = await a.post("/api/radios/hf-1/actions", { action: "radio.power_off", confirm: true });
  expect(op.body.result.violations?.[0]?.code === "FORBIDDEN", "operators cannot power off", op.body);

  const bad = await a.post("/api/radios/hf-1/changesets", { changes: {}, expected_version: 1 });
  expect(bad.status === 400, "malformed changeset gets 400", bad);

  const recall = await a.post("/api/radios/hf-1/presets/preset_cw_40m/recall", { expected_version: await a.version() });
  expect(recall.body.result?.status === "applied", "recalls a preset", recall.body);

  const saved = await a.post("/api/radios/hf-1/presets", { name: "Smoke test", groups: ["tuning", "mode"] });
  expect(saved.body.values?.mode === "CW", "saves a preset", saved.body);
  const del = await novice.send("DELETE", `/api/radios/hf-1/presets/${saved.body.id}`);
  expect(del.status === 403, "only the author or an admin deletes a preset", del);

  const { events, contentType } = await collectEvents(a, 1200, () => panel(mode, a, { "rx.freq_hz": 14074000 }));
  expect(contentType?.startsWith("text/event-stream"), "events stream is SSE");
  expect(events[0]?.type === "snapshot", "stream starts with a snapshot");
  expect(events.some((e) => e.type === "telemetry" && typeof e.data.meters["meter.signal_dbm"] === "number"), "stream carries meters");
  expect(events.some((e) => e.type === "state_changed" && e.data.source === "radio_panel"), "stream carries front-panel changes");

  // ---- approvals: an unlicensed operator asks, a licensed one applies it
  await a.send("DELETE", "/api/radios/hf-1/control"); // Ana steps away; Nick takes over
  r = await novice.change({ ptt: true }, { confirm: true });
  expect(r.result.violations?.[0]?.code === "FORBIDDEN", "unlicensed operator cannot transmit", r);
  r = await novice.change({ "tx.power_w": 25 });
  expect(r.confirmation_required && r.approval_required && r.result.required_approval, "unlicensed tx change offers approval", r);
  let request;
  const seen = await collectEvents(a, 600, async () => {
    request = await novice.change({ "tx.power_w": 25 }, { confirm: true, reason: "Evening net" });
  });
  expect(request.result.status === "pending_approval" && request.approval?.status === "pending", "request is pending approval", request);
  expect(seen.events.some((e) => e.type === "approval" && e.data.approval.id === request.approval?.id), "approvers hear about it live");
  expect((await a.get("/api/radios/hf-1")).state.values["tx.power_w"] === 40, "nothing changes until approved");
  const pending = await a.get("/api/radios/hf-1/approvals");
  expect(pending.length === 1 && pending[0].requested_by_name === "Nick", "approver sees the request", pending);
  expect((await viewer.get("/api/radios/hf-1/approvals")).length === 0, "viewers do not see others' requests");
  r = await novice.post(`/api/radios/hf-1/approvals/${request.approval.id}`, { decision: "approve" });
  expect(r.status === 403, "cannot approve your own request", r);
  r = await a.post(`/api/radios/hf-1/approvals/${request.approval.id}`, { decision: "approve", note: "ok" });
  expect(r.body.status === "applied" && r.body.decided_by_name === "Ana", "licensed operator approves and it is applied", r.body);
  expect((await a.get("/api/radios/hf-1")).state.values["tx.power_w"] === 25, "the radio has the approved setting");
  r = await a.post(`/api/radios/hf-1/approvals/${request.approval.id}`, { decision: "reject" });
  expect(r.status === 409, "a decided request cannot be decided again", r);
  const second = await novice.change({ "tx.power_w": 30 }, { confirm: true });
  r = await admin.post(`/api/radios/hf-1/approvals/${second.approval.id}`, { decision: "reject", note: "Not now" });
  expect(r.body.status === "rejected", "requests can be rejected with a note", r.body);

  // ---- audit and history
  const audit = await a.get("/api/radios/hf-1/audit?limit=200");
  const applied = audit.find((e) => e.approval_id === request.approval.id && e.kind === "changeset");
  expect(applied?.actor_name === "Nick" && applied?.approved_by_name === "Ana" && applied?.status === "applied", "audit records who asked and who approved", applied);
  expect(audit.some((e) => e.status === "rejected" && e.violations?.[0]?.code === "BAND_PLAN"), "audit keeps refused attempts");

  if (mode !== "mock") {
    // A weak supply on the emulator raises LOW_SUPPLY_VOLTAGE in the device manager.
    await fetch(`http://127.0.0.1:${STACK_BASE + 2}/faults`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ supply_v: 11 }) });
    let raised = false;
    for (let i = 0; i < 40 && !raised; i++) {
      await new Promise((x) => setTimeout(x, 250));
      raised = (await a.get("/api/radios/hf-1/history?hours=1")).alarms.some((al) => al.code === "LOW_SUPPLY_VOLTAGE" && !al.cleared_at);
    }
    expect(raised, "an alarm is recorded in history");
    await fetch(`http://127.0.0.1:${STACK_BASE + 2}/faults`, { method: "DELETE" });
  }
  const hist = await a.get("/api/radios/hf-1/history?hours=1");
  expect(hist.telemetry.length >= 1 && typeof hist.telemetry[0].meters["meter.signal_dbm"] === "number", "history has telemetry samples", hist.telemetry.length);
  expect(hist.changes.some((c) => c.source === "radio_panel") && hist.changes.some((c) => c.actor?.id === me.user.id), "history has state changes from the panel and from users");

  // ---- disable an account: its sessions end
  const vicId = (await admin.get("/api/users")).users.find((u) => u.username === "vic").id;
  await admin.send("PATCH", `/api/users/${vicId}`, { disabled: true });
  expect((await viewer.status("/api/radios/hf-1")) === 401, "disabling an account signs it out");
  r = await admin.send("PATCH", `/api/users/${(await admin.get("/api/auth/me")).user.id}`, { role: "operator" });
  expect(r.status === 409, "the last admin cannot be demoted", r);

  return { a, novice, auditCount: audit.length, presetId: saved.body.id };
}

/** After a restart on the same database: sessions, accounts, presets and audit are still there. */
async function afterRestart(state) {
  await waitForServer();
  const me = await state.a.get("/api/auth/me");
  expect(me.user?.username === "ana", "sessions survive a restart");
  const snap = await state.a.get("/api/radios/hf-1");
  expect(snap.presets.some((p) => p.id === state.presetId), "presets survive a restart");
  const audit = await state.a.get("/api/radios/hf-1/audit?limit=500");
  expect(audit.length >= state.auditCount, "audit survives a restart", { before: state.auditCount, after: audit.length });
  const out = await state.a.post("/api/auth/logout", {});
  expect(out.status === 200 && (await state.a.status("/api/radios/hf-1")) === 401, "signing out ends the session");
}

for (const mode of process.env.SMOKE_MOCK_ONLY ? ["mock"] : ["mock", "device-manager"]) {
  let stack = null;
  let db = null;
  try {
    let env = {};
    if (mode === "device-manager") {
      console.log("\nStarting the CI-V emulator and the device manager…");
      stack = await startStack();
      env = { DEVICE_MANAGER_URL: `http://127.0.0.1:${STACK_BASE + 51}` };
    }
    db = await freshDatabase();
    console.log(`Smoke test (${mode}, ${db.label}) against next start on ${base}`);
    startWeb({ ...env, ...db.env });
    const state = await checks(mode, db);
    await stopWeb();
    console.log("  … restarting the web server on the same database");
    startWeb({ ...env, ...db.env });
    await afterRestart(state);
  } catch (e) {
    fail(e.stack ?? e.message);
  } finally {
    await stopWeb();
    await db?.drop().catch((e) => fail(`dropping the smoke database: ${e.message}`));
    if (stack && stack.exitCode === null) {
      stack.kill("SIGTERM");
      await once(stack, "exit");
    }
  }
}

console.log(failures ? `\n${failures} smoke check(s) failed.` : "\nSmoke test passed.");
process.exit(failures ? 1 : 0);
