#!/usr/bin/env node
// Runs the radio side of the stack: both emulators (the IC-7300MK2 on CI-V
// and radio B on SNMP) and the device manager with the C drivers, natively
// when Go is installed, otherwise together in the Go image in Docker. Then
// start the web app against it:
//
//   npm run stack          # CI-V emulator :50001 (control :50002),
//                          # SNMP emulator udp :50161 (control :50162),
//                          # device manager :50051
//   DEVICE_MANAGER_URL=http://127.0.0.1:50051 npm run dev
//
// The device manager requires a token. The stack makes a new one each run
// (unless DEVICE_MANAGER_TOKEN is set) and writes it to
// apps/web/.data/device-manager-token, where the web app finds it. Radio B's
// SNMP write community is made the same way (RADIO_B_WRITE_COMMUNITY).
//
// STACK_PORT_BASE moves every port (base+1, +2, +51, +161, +162).
// STACK_CONFIG picks another device manager config (default
// devicemanager/devicemanager.example.yaml). NO_EMULATOR=1 skips the
// emulators, for real radios named in that config.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = process.env.STACK_CONFIG ?? "devicemanager/devicemanager.example.yaml";
const base = Number(process.env.STACK_PORT_BASE ?? 50000);
const ports = { emulator: base + 1, control: base + 2, dm: base + 51, snmpControl: base + 162 };
const udpPorts = { snmp: base + 161 };
const token = process.env.DEVICE_MANAGER_TOKEN || randomBytes(32).toString("base64url");
const community = process.env.RADIO_B_WRITE_COMMUNITY || randomBytes(18).toString("base64url");
const tokenFile = resolve(root, "apps/web/.data/device-manager-token");
mkdirSync(dirname(tokenFile), { recursive: true });
writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
const hasGo = spawnSync("go", ["version"], { stdio: "ignore" }).status === 0;
// Linux binaries built in Docker go to their own folder, apart from the host's.
const out = hasGo ? "build" : "build/linux";
// Inside Docker the ports must listen on every interface to be published.
const host = hasGo ? "127.0.0.1" : "0.0.0.0";
const script = [
  "set -e",
  `make -s -C drivers OUT=$PWD/${out}/drivers`,
  `go build -o ${out}/bin/ ./emulators/civ/cmd/civ-emulator ./emulators/snmp/cmd/snmp-emulator ./devicemanager/cmd/device-manager`,
  process.env.NO_EMULATOR ? "" : `${out}/bin/civ-emulator -seed 7 -tcp ${host}:${ports.emulator} -control ${host}:${ports.control} &`,
  process.env.NO_EMULATOR
    ? ""
    : `SNMP_WRITE_COMMUNITY="$RADIO_B_WRITE_COMMUNITY" ${out}/bin/snmp-emulator -seed 7 -udp ${host}:${udpPorts.snmp} -control ${host}:${ports.snmpControl} &`,
  `exec ${out}/bin/device-manager -config ${config} -drivers-dir ${out}/drivers -listen ${host}:${ports.dm}`,
].join("\n");
// Secrets go through the environment, never the command line (ps shows that).
const env = {
  EMULATOR_PORT: String(ports.emulator),
  SNMP_EMULATOR_PORT: String(udpPorts.snmp),
  DEVICE_MANAGER_TOKEN: token,
  RADIO_B_WRITE_COMMUNITY: community,
};
console.log(`device manager token written to ${tokenFile}`);

let child;
if (hasGo) {
  // Its own process group, so stopping the stack stops the emulator too.
  child = spawn("sh", ["-c", script], { cwd: root, stdio: "inherit", detached: true, env: { ...process.env, ...env } });
} else {
  child = spawn(
    "docker",
    [
      "run", "--rm", "-i", "--init",
      "-v", `${root}:/src`, "-w", "/src",
      "-v", "radio-control-gomod:/go/pkg/mod",
      "-v", "radio-control-gobuild:/root/.cache/go-build",
      // "-e NAME" passes the value from this process's environment, not the command line.
      ...Object.keys(env).flatMap((k) => ["-e", k]),
      ...Object.values(ports).flatMap((p) => ["-p", `127.0.0.1:${p}:${p}`]),
      ...Object.values(udpPorts).flatMap((p) => ["-p", `127.0.0.1:${p}:${p}/udp`]),
      "golang:1-bookworm", "sh", "-c", script,
    ],
    { cwd: root, stdio: "inherit", env: { ...process.env, ...env } },
  );
}
const stop = (sig) => {
  try {
    if (hasGo) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    /* already gone */
  }
};
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => stop(sig));
child.on("exit", (code) => {
  if (hasGo) stop("SIGTERM"); // the emulator, if the device manager stopped on its own
  process.exit(code ?? 1);
});
