#!/usr/bin/env node
// Runs the Go toolchain: the local `go` if it is installed, otherwise the
// official Go image in Docker, so nothing has to be installed to build and
// test the Go parts (emulator, conformance suite, later the device manager).
//
//   node tools/go.mjs test ./...
//   node tools/go.mjs --publish 50001,50002 run ./emulators/civ/cmd/civ-emulator
//
// --publish only matters in Docker: it publishes those TCP ports on localhost.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = "golang:1-bookworm";

let args = process.argv.slice(2);
let ports = [];
if (args[0] === "--publish") {
  ports = args[1].split(",").filter(Boolean);
  args = args.slice(2);
}
if (args.length === 0) {
  console.error("usage: node tools/go.mjs [--publish p1,p2] <go args>");
  process.exit(2);
}

const hasGo = spawnSync("go", ["version"], { stdio: "ignore" }).status === 0;
let res;
if (hasGo) {
  res = spawnSync("go", args, { cwd: root, stdio: "inherit" });
} else {
  const hasDocker = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
  if (!hasDocker) {
    console.error("Go is not installed and Docker is not running: install one of them.");
    process.exit(1);
  }
  const docker = [
    "run", "--rm", "-i", "--init",
    ...(process.stdin.isTTY ? ["-t"] : []),
    "-v", `${root}:/src`, "-w", "/src",
    // Caches survive between runs.
    "-v", "radio-control-gomod:/go/pkg/mod",
    "-v", "radio-control-gobuild:/root/.cache/go-build",
    ...ports.flatMap((p) => ["-p", `127.0.0.1:${p}:${p}`]),
    IMAGE, "go", ...args,
  ];
  res = spawnSync("docker", docker, { stdio: "inherit" });
}
process.exit(res.status ?? 1);
