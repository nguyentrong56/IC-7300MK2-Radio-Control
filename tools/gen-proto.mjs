#!/usr/bin/env node
// Generates the device manager API code from proto/radio/v1/radio.proto:
//   Go (gen/radio/v1) for the device manager, through tools/go.mjs (Docker
//   when Go is not installed), and TypeScript
//   (apps/web/src/generated/radio/v1) for the web app's client.
// The generated code is committed; run this after changing the proto.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUF_VERSION = "1.76.0"; // keep in step with @bufbuild/buf in package.json
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: "inherit" });

run(resolve(root, "node_modules/.bin/buf"), ["generate", "proto", "--template", "proto/buf.gen.es.yaml"]);
run("node", ["tools/go.mjs", "run", `github.com/bufbuild/buf/cmd/buf@v${BUF_VERSION}`, "generate", "proto", "--template", "proto/buf.gen.go.yaml"]);
console.log("Generated gen/radio/v1 and apps/web/src/generated/radio/v1.");
