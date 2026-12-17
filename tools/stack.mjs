#!/usr/bin/env node
// Runs the radio side of the stack: the CI-V emulator and the device
// manager (with the icom-civ C driver), natively when Go is installed,
// otherwise together in the Go image in Docker. Then start the web app
// against it:
//
//   npm run stack          # emulator :50001 (control :50002), device manager :50051
//   DEVICE_MANAGER_URL=http://127.0.0.1:50051 npm run dev
//
// STACK_PORT_BASE moves all three ports (base+1, base+2, base+51).
// STACK_CONFIG picks another device manager config (default
// devicemanager/devicemanager.example.yaml). NO_EMULATOR=1 skips the
// emulator, for a real radio named in that config.
import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = process.env.STACK_CONFIG ?? "devicemanager/devicemanager.example.yaml";
const base = Number(process.env.STACK_PORT_BASE ?? 50000);
const ports = { emulator: base + 1, control: base + 2, dm: base + 51 };
const hasGo = spawnSync("go", ["version"], { stdio: "ignore" }).status === 0;
// Linux binaries built in Docker go to their own folder, apart from the host's.
const out = hasGo ? "build" : "build/linux";
// Inside Docker the ports must listen on every interface to be published.
const host = hasGo ? "127.0.0.1" : "0.0.0.0";
const script = [
  "set -e",
  `make -s -C drivers OUT=$PWD/${out}/drivers`,
  `go build -o ${out}/bin/ ./emulators/civ/cmd/civ-emulator ./devicemanager/cmd/device-manager`,
  process.env.NO_EMULATOR ? "" : `${out}/bin/civ-emulator -seed 7 -tcp ${host}:${ports.emulator} -control ${host}:${ports.control} &`,
  `exec ${out}/bin/device-manager -config ${config} -drivers-dir ${out}/drivers -listen ${host}:${ports.dm}`,
].join("\n");
const env = { EMULATOR_PORT: String(ports.emulator) };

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
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      ...Object.values(ports).flatMap((p) => ["-p", `127.0.0.1:${p}:${p}`]),
      "golang:1-bookworm", "sh", "-c", script,
    ],
    { cwd: root, stdio: "inherit" },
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
