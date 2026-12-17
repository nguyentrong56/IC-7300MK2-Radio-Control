#!/usr/bin/env node
// End-to-end smoke test of the built web app: starts `next start`, then
// drives the Control API over HTTP and SSE the way the browser does.
// Run after `npm run build`.   Usage: npm run smoke

import { spawn } from "node:child_process";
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

const server = spawn(join(root, "node_modules/.bin/next"), ["start", "-p", String(port), "-H", "127.0.0.1"], {
  cwd: join(root, "apps/web"),
  env: { ...process.env, NODE_ENV: "production" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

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

try {
  console.log(`Smoke test against next start on ${base}`);
  await waitForServer();

  const page = await fetch(`${base}/`).then((r) => r.text());
  expect(page.includes("IC-7300MK2") && page.includes("Hold to talk"), "page renders the radio console");

  const a = new Client();
  const s = await a.session();
  expect(a.cookie.startsWith("rc_session=") && s.holder_id?.startsWith("web-"), "session cookie issued");

  const devices = await a.get("/api/radios");
  expect(devices.length === 1 && devices[0].model === "IC-7300MK2", "lists the radio", devices);

  const snap = await a.get("/api/radios/hf-1");
  expect(snap.capabilities.params["rx.freq_hz"] && snap.state.version >= 1, "snapshot has capabilities and state");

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

  const { events, contentType } = await collectEvents(a, 900, () => a.post("/api/radios/hf-1/dev/panel", { changes: { "rx.freq_hz": 14074000 } }));
  expect(contentType?.startsWith("text/event-stream"), "events stream is SSE");
  expect(events[0]?.type === "snapshot", "stream starts with a snapshot");
  expect(events.some((e) => e.type === "telemetry" && typeof e.data.meters["meter.signal_dbm"] === "number"), "stream carries meters");
  expect(events.some((e) => e.type === "state_changed" && e.data.source === "radio_panel"), "stream carries front-panel changes");
} catch (e) {
  fail(e.message);
} finally {
  server.kill("SIGTERM");
}

console.log(failures ? `\n${failures} smoke check(s) failed.` : "\nSmoke test passed.");
process.exit(failures ? 1 : 0);
