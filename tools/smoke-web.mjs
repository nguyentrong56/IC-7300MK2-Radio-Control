#!/usr/bin/env node
// End-to-end smoke test of the built web app: starts `next start`, then
// drives the Control API over HTTP and SSE the way the browser does.
// Run after `npm run build`.   Usage: npm run smoke
//
// It runs twice with the same checks: on the mock device manager, then on
// the real one (tools/stack.mjs: CI-V emulator <- icom-civ C driver <- Go
// device manager, over ConnectRPC). SMOKE_MOCK_ONLY=1 skips the second.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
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

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/radios`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${log}`);
}

class Client {
  cookie = "";
  async session() {
    const r = await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    this.cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
    return r.json();
  }
  async get(path) {
    const r = await fetch(base + path, { headers: { cookie: this.cookie } });
    return r.json();
  }
  async post(path, body) {
    const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", cookie: this.cookie }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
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

async function checks(mode) {
  await waitForServer();

  const page = await fetch(`${base}/`).then((r) => r.text());
  expect(page.includes("IC-7300MK2") && page.includes("Hold to talk"), "page renders the radio console");

  const a = new Client();
  const s = await a.session();
  expect(a.cookie.startsWith("rc_session=") && s.holder_id?.startsWith("web-"), "session cookie issued");

  const devices = await a.get("/api/radios");
  expect(devices.length === 1 && devices[0].model === "IC-7300MK2", "lists the radio", devices);
  expect(devices[0].driver_id === (mode === "mock" ? "mock" : "icom-civ"), `talks to the ${mode === "mock" ? "mock" : "real"} device manager`, devices[0].driver_id);

  const snap = await a.get("/api/radios/hf-1");
  expect(snap.capabilities.params["rx.freq_hz"] && snap.state.version >= 1, "snapshot has capabilities and state");
  if (mode !== "mock") {
    // The C driver and the web build (packages/radio-model/derive.mjs) read
    // the same profile: they must agree on what the radio can do.
    const derived = JSON.parse(readFileSync(join(root, "apps/web/src/generated/model.json"), "utf8")).capabilities;
    const sorted = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])])) : Array.isArray(o) ? o.map(sorted) : o);
    const strip = (c) => sorted({ ...c, identity: { ...c.identity, driver_version: undefined } });
    const same = JSON.stringify(strip(snap.capabilities)) === JSON.stringify(strip(derived));
    expect(same, "driver capabilities match the profile as the web app reads it");
  }

  let r = await a.change({ "rx.freq_hz": 7074000, mode: "LSB" });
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

  const b = new Client();
  await b.session();
  r = await b.change({ "rx.freq_hz": 7075000 });
  expect(r.result.violations?.[0]?.code === "NO_CONTROL", "second session cannot change the radio", r);

  const op = await a.post("/api/radios/hf-1/actions", { action: "radio.power_off", confirm: true });
  expect(op.body.result.violations?.[0]?.code === "FORBIDDEN", "operators cannot power off", op.body);

  const bad = await a.post("/api/radios/hf-1/changesets", { changes: {}, expected_version: 1 });
  expect(bad.status === 400, "malformed changeset gets 400", bad);
  const noSession = await fetch(`${base}/api/radios/hf-1/changesets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ changes: { "rx.freq_hz": 7074000 }, expected_version: 1 }) });
  expect(noSession.status === 401, "requests without a session get 401");

  const recall = await a.post("/api/radios/hf-1/presets/preset_cw_40m/recall", { expected_version: await a.version() });
  expect(recall.body.result?.status === "applied", "recalls a preset", recall.body);

  const saved = await a.post("/api/radios/hf-1/presets", { name: "Smoke test", groups: ["tuning", "mode"] });
  expect(saved.body.values?.mode === "CW", "saves a preset", saved.body);
  await fetch(`${base}/api/radios/hf-1/presets/${saved.body.id}`, { method: "DELETE", headers: { cookie: a.cookie } });

  const { events, contentType } = await collectEvents(a, 1200, () => panel(mode, a, { "rx.freq_hz": 14074000 }));
  expect(contentType?.startsWith("text/event-stream"), "events stream is SSE");
  expect(events[0]?.type === "snapshot", "stream starts with a snapshot");
  expect(events.some((e) => e.type === "telemetry" && typeof e.data.meters["meter.signal_dbm"] === "number"), "stream carries meters");
  expect(events.some((e) => e.type === "state_changed" && e.data.source === "radio_panel"), "stream carries front-panel changes");
}

for (const mode of process.env.SMOKE_MOCK_ONLY ? ["mock"] : ["mock", "device-manager"]) {
  let stack = null;
  try {
    let env = {};
    if (mode === "device-manager") {
      console.log("\nStarting the CI-V emulator and the device manager…");
      stack = await startStack();
      env = { DEVICE_MANAGER_URL: `http://127.0.0.1:${STACK_BASE + 51}` };
    }
    console.log(`Smoke test (${mode}) against next start on ${base}`);
    startWeb(env);
    await checks(mode);
  } catch (e) {
    fail(e.message);
  } finally {
    await stopWeb();
    if (stack && stack.exitCode === null) {
      stack.kill("SIGTERM");
      await once(stack, "exit");
    }
  }
}

console.log(failures ? `\n${failures} smoke check(s) failed.` : "\nSmoke test passed.");
process.exit(failures ? 1 : 0);
