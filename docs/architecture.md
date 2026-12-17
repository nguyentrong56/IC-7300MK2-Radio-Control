# Architecture

A web application for controlling HF radios. The first radio is the Icom IC-7300MK2. Local control comes first; the system is built so that an AI layer can be added later without changing the core.

## Components

```
Browser (Next.js UI, ⌘K palette)
   │  HTTPS commands, SSE live state
Control API (Next.js) ── Postgres         users, presets, audit, history, band plans
   │  policy · approvals · audit           (one path for every client: UI, scripts, future AI)
   │  ConnectRPC  proto/radio/v1/radio.proto
Device manager (Go) ── Recorder worker     telemetry and alarms → Postgres
   │  safety kernel: capabilities, band plan, max power, rate limits, control lease
   │  dry-run · version check · read-back verify · rollback
   │  C ABI  drivers/include/radio_driver.h
Drivers (C .so)  icom-civ + profiles/icom/*.yaml   (later: snmp-generic, hamlib, ...)
   │
IC-7300MK2 (CI-V over USB-C)   or   Radio emulator (CI-V over TCP / virtual serial)

Future, dashed: Agent service ↔ model (Claude by default) → radio tools (MCP) → Control API
```

## Contracts (Milestone 0)

| Contract | File | Used by |
|---|---|---|
| Parameter catalog | `packages/radio-model/catalog.yaml` | Everything. Every parameter, meter, action and alarm, with description, unit, type and risk tier. |
| Catalog schema | `packages/radio-model/schema/catalog.schema.json` | Checks the catalog. |
| Capabilities | `packages/radio-model/schema/capabilities.schema.json` | What a driver reports a radio supports. The UI shows only those controls. |
| Changesets | `packages/radio-model/schema/changeset.schema.json` | The only way to change a radio: a declarative diff with `expected_version`, `actor` and `reason`, plus its result (diff, violations, verification). |
| Access policy | `packages/radio-model/policy/default-policy.yaml` | Who may do what per risk tier, including the future AI. |
| Band plan format | `packages/radio-model/bandplans/example-us-extra.yaml` | Where transmitting is allowed. Example only. |
| Device manager API | `proto/radio/v1/radio.proto` | Control API and recorder → device manager. |
| Driver ABI | `drivers/include/radio_driver.h` | Device manager → C drivers. |
| IC-7300MK2 profile | `drivers/profiles/icom/ic7300mk2.yaml` | icom-civ driver: CI-V commands and meter calibration. |

`npm run check` validates all of these and checks that they agree with each other.

## Milestone 1: UI against a mock device manager

The Next.js app in `apps/web` is the UI and the Control API. The Control API talks to the device manager through one TypeScript interface, `DeviceManager` (`apps/web/src/server/device-manager.ts`), with one method per RPC in `radio.proto`. Milestone 1 implements it with `MockDeviceManager`, an in-memory simulation of the IC-7300MK2 with the same safety kernel the Go service will have. Milestone 3 adds a ConnectRPC client that implements the same interface, and nothing above it changes.

| Piece | Where | Notes |
|---|---|---|
| Model | `apps/web/scripts/gen-model.mjs` | Builds `src/generated/model.json` from the contracts (catalog, derived capabilities, band plan, safety limits, policy) before every dev, build, test and typecheck. Shares `packages/radio-model/derive.mjs` with the contract checker. |
| Mock device manager | `src/server/mock/` | Capabilities, band plan, power limits (including per mode), version check, control lease, rate limit, read-back and rollback, TX timeout, simulated meters, SWR and tuner. |
| Control API core | `src/server/control-api.ts` | Policy per risk tier, confirmation for transmit changes, one control lease per browser session, presets, audit log, event fan-out. Presets and audit are in memory until Milestone 4. |
| HTTP and SSE | `src/app/api/` | `POST /api/session`; `GET /api/radios[/:id]`; `POST .../changesets`, `.../actions`, `.../control`; `GET .../events` (SSE); presets CRUD and recall; `POST .../dev/panel` (mock only). |
| UI | `src/components/` | Controls are drawn from the catalog plus the radio's capabilities. A parameter this radio lacks does not appear; one a future radio adds appears without UI changes. |

Write path in the browser: changes go through a queue that merges rapid receive-side changes (tuning, sliders) into one changeset, shows the new value at once, and sends the version it last saw. A transmit-tier change first comes back as a dry run with `confirmation_required`; the UI shows the diff (inline next to the control, or in a dialog for presets and palette commands) and resends with `confirm: true`. PTT and Tune need a press and hold.

## Rules

1. **One path.** Every client uses the Control API. Nothing else calls the device manager.
2. **Safety at the bottom.** The device manager enforces hard limits for every client.
3. **Declarative changes.** Every change is a changeset: dry-run, version check, batch write, read-back, verify, roll back on failure. Presets are saved configs.
4. **Built from capabilities.** The UI, validation and (later) AI tool schemas all come from the catalog plus the radio's capabilities.
5. **Every change has an actor.** `user`, `ai_agent`, `script` or `system`, recorded in the audit log.
6. **The AI proposes, a human decides.** Transmitting changes from an AI always need a licensed operator's approval. The AI never keys PTT and never gets system actions.
7. **Linux is the reference platform.** The whole application is built and tested on Linux: Debian 12 in `tools/linux/Dockerfile`, and Ubuntu 24.04 in CI. A change is done only when it passes there, whatever machine it was written on. Code must be portable to Linux: GCC, `.so` drivers loaded with `dlopen`, serial ports such as `/dev/ttyUSB0`, and case-sensitive file names.

## Risk tiers

| Tier | Examples | Operator | Future AI |
|---|---|---|---|
| `read` | state, meters | anyone signed in | allowed |
| `rx` | frequency, mode, filter, AGC | operator | allowed if enabled |
| `tx` | power, split, ATU tune, PTT | operator with confirmation | human approval |
| `system` | power on/off, write memory | admin | never |

## Milestone 2: CI-V emulator

`emulators/civ` is an IC-7300MK2 on CI-V, written in Go. It is written from the CI-V command set and checked with Hamlib, not derived from our driver profile, so that the conformance suite can find mistakes in the profile.

| Piece | Where | Notes |
|---|---|---|
| Framing and codecs | `frame.go`, `bcd.go` | `FE FE to from cmd … FD`; skips noise, drops jammed (`FC`) and overlong frames; BCD frequencies, levels, numbers. |
| Radio | `radio.go`, `commands.go` | VFO A/B, memories 1–99, split, RIT/⊿TX, modes and data mode, filters and widths, levels (`14`), functions (`16`), attenuator, PTT, tuner, power, ID, band edges, selected/unselected VFO (`25`, `26`). Refuses what the radio refuses (out of range, TX outside the bands, tuning while keyed). |
| Physics | `physics.go` | Band noise and stations (S-meter, squelch), preamp, attenuator and RF gain; antenna SWR per band and a tuner that takes time; Po (AM limited to 25 W), ALC, COMP, Vd, Id, PA temperature; meters scaled with Icom's raw 0–255 curves. |
| Transports | `server.go`, `pty.go` | CI-V over TCP; a virtual serial port (Linux/macOS pty) for serial programs; optional echo; transceive announcements to the other ports; simulated baud rate. |
| Faults | `control.go` | Offline, dropped, refused (`FA`), corrupted, garbage-prefixed and collided replies, delay and jitter, forced SWR and supply voltage. |
| Control API | `control.go` | HTTP: state and meters, front-panel changes (announced over CI-V), faults, reset, recent frames. |

Checks:

- **Unit tests** for every command, the physics and the faults.
- **Hamlib:** `rigctl -m 3073` (Hamlib's IC-7300 model, CI-V address `0xB6`) drives the emulator through the virtual serial port. It checks frequency, mode, data mode, RIT, levels, preamp/attenuator, split, PTT with TX meters, TX lockout outside the bands, S-meter, tuner and VFO swap, comparing rigctl's output with the emulator's state. This runs on Linux, where it is required.
- **Profile conformance suite** (`conformance/`): every param, action and meter in the profile, plus band edges, meter calibration and transceive. It runs against the in-process emulator and can target a real radio over a serial-to-TCP bridge (Milestone 6).

The suite found two errors in the draft profile, and the CI-V traffic captured from Hamlib confirmed both:

- `rit_offset`: the sign byte comes after the two BCD bytes, not before (−500 Hz is `00 05 01`).
- `mode.data` (`1A 06`): it takes the data flag and the filter (`01 01`–`01 03`, or `00 00` for off), not a single on/off byte. The new encoding is `data_filter`.

Still to check on the real radio, and marked VERIFY in the code:

- Whether `08 <channel>` only selects a memory channel, or also enters memory mode. The emulator only selects; `memory.write` (`08 ch`, then `09`) relies on this.
- How the `1A 03` filter-width index maps to hertz. The emulator uses 50 Hz steps up to 500 Hz and 100 Hz steps up to 3600 Hz (AM: 200 Hz steps); the profile does not define this yet.

## Decisions

| # | Decision | Status |
|---|---|---|
| 1 | Next.js + Postgres for UI and Control API | decided |
| 2 | Device manager in Go, drivers in C behind a stable ABI | proposed default |
| 3 | First radio: Icom IC-7300MK2 over CI-V (USB-C) | decided |
| 4 | Local control first; AI layer in a later milestone, seams built now | decided |
| 5 | Audio (listen/talk in the browser) in a later milestone | decided |
| 6 | Local accounts now, OIDC later | proposed default |
| 7 | Emulator A speaks CI-V; emulator B speaks SNMP to prove protocol swap | proposed |
| 8 | Linux is the reference platform for builds and all tests | decided |
| 9 | Only writable settings move the state version; status and meters do not, so they never cause `VERSION_CONFLICT` | decided (M1) |
| 10 | Safety-kernel actions (TX timeout, lease expiry) are reported with change source `SAFETY` | decided (M1) |
| 11 | The CI-V emulator and the conformance suite are in Go, in one module at the repository root (`radiocontrol`), which the Go device manager will join | proposed (M2) |
| 12 | Hamlib `rigctl` is the outside check that the emulator behaves like the radio | decided (M2) |

## Milestones

| # | Milestone | Done when |
|---|---|---|
| 0 | Contracts | Reviewed and frozen at v1; `npm run check` passes; profile entries verified against Icom's CI-V Reference Guide |
| 1 | Clickable UI against an in-memory mock of the device manager | Operators can tune, change mode, use presets; first feedback round (built; feedback pending) |
| 2 | CI-V emulator with physics and fault injection | Hamlib `rigctl` and our driver both work against it (built; rigctl and the profile conformance suite pass, our driver is Milestone 3) |
| 3 | icom-civ driver + device manager core (safety kernel, dry-run, verify) | Conformance suite passes on the emulator; UI swaps mock for real with no UI changes |
| 4 | Platform: auth, roles, Postgres, presets, audit, alarms, history, approvals | Full workflow tested end to end |
| 5 | Emulator B (SNMP) + snmp-generic driver; hardening | Radio B works by adding a profile only |
| 6 | Real IC-7300MK2 on the bench | Conformance suite passes on hardware |
| 7 | AI layer (later) | Agent proposes changesets through the Control API; evals pass on the emulator |
| 8 | Audio over WebRTC (later) | Listen and talk from the browser |

## Open items for freezing v1

- Verify the 13 profile entries marked `verify: true` against the IC-7300MK2 CI-V Reference Guide and the real radio, plus the two emulator VERIFY items (memory select, filter-width table).
- Define the `1A 03` index-to-hertz table in the profile (`filter_width_index`).
- Replace the example band plan with your country and license class.
- Confirm decision 2 (Go device manager).
