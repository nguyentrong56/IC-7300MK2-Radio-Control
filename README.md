# Radio Control

Web control for HF radios, starting with the Icom IC-7300MK2.

- **UI and Control API:** Next.js + Postgres
- **Device manager:** Go daemon that owns live radio state and enforces safety limits
- **Drivers:** C shared libraries behind a stable ABI, one per protocol, with per-model profiles
- **Emulator:** a fake radio for tests and development

The design is in [docs/architecture.md](docs/architecture.md).

## Status

- Milestone 0: contracts (draft v1, under review).
- Milestone 1: clickable UI against an in-memory mock of the device manager (ready for the first feedback round).
- Milestone 2: IC-7300MK2 CI-V emulator with physics and fault injection. Hamlib `rigctl` drives it; the profile conformance suite passes against it. Our own driver comes in Milestone 3.

## Running the emulator

```bash
npm run emulator
```

This uses Go if it is installed, otherwise the official Go image in Docker. The emulator listens for CI-V over TCP on port 50001 and serves its control API on http://localhost:50002. Pass flags after `--`, for example `npm run emulator -- -faults '{"drop_rate":0.05}'`; `-help` lists them.

On Linux it can also create a virtual serial port that serial programs open like the radio's USB port:

```bash
go run ./emulators/civ/cmd/civ-emulator -pty /tmp/ic7300
rigctl -m 3073 -r /tmp/ic7300 -s 115200 -c 0xB6 f      # Hamlib: read the frequency
```

The control API is for tests and for playing the part of someone at the radio:

```bash
curl localhost:50002/state                                                     # state and meters
curl -X POST localhost:50002/panel -d '{"freq_hz": 7185000, "mode": "LSB"}'    # turn the dial
curl -X PUT localhost:50002/faults -d '{"ng_rate": 0.1, "delay_ms": 50}'       # misbehave
curl -X DELETE localhost:50002/faults
curl 'localhost:50002/frames?n=20'                                             # recent CI-V traffic
```

Faults: `offline`, `drop_rate`, `ng_rate`, `corrupt_rate`, `garbage_rate`, `collision_rate`, `delay_ms`, `jitter_ms`, `swr` (force the antenna SWR) and `supply_v` (force the supply voltage).

## Running the UI

Needs Node 22+.

```bash
npm install
npm run dev
```

Then open http://localhost:3000. The radio is simulated: it has VFOs, memories, an S-meter with band activity (try 7.185, 14.200 or 10.000 MHz), TX meters, antenna SWR and a tuner. Nothing is saved yet: presets and the activity log live in memory until Milestone 4.

What to try:

- Scroll over a digit of the frequency to tune it, use the arrow keys, or double-click to type `7.074`.
- Press <kbd>⌘K</kbd> (or <kbd>/</kbd>) and type `14.074 usb`, `40m`, `power 30`, `nb`, `agc fast` or a preset name.
- Recall a preset. Changes that affect transmitting (power, split, VOX, tuner) ask you to confirm first.
- Tune to 7.350 MHz and press **Hold to talk**: the band plan refuses it.
- Tune to 1.990 MHz, hold to talk (high SWR alarm), then **Hold to tune** and try again.
- Open a second browser window: only one session has control at a time.

Until Milestone 4 adds accounts, the app runs as one local user. Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `LOCAL_USER_ROLE` | `operator` | `viewer`, `operator` or `admin`. Admins can switch the radio on and off and store memories. |
| `LOCAL_USER_ID` | `op1` | Shown in the activity log and control lease. |
| `LOCAL_USER_LICENSED` | `true` | `false` blocks every transmit setting. |

To pretend someone used the radio's front panel (the UI follows it):

```bash
curl -X POST localhost:3000/api/radios/hf-1/dev/panel -H 'content-type: application/json' -d '{"changes":{"rx.freq_hz":14074000}}'
```

## Layout

```
apps/web/               Next.js UI and Control API
  src/server/           Control API core, device manager interface, mock device manager
  src/app/api/          HTTP + SSE routes (thin wrappers)
  src/components/       the radio console
packages/radio-model/   parameter catalog, JSON schemas, policy, band plans, examples
proto/radio/v1/         device manager API (protobuf / ConnectRPC)
drivers/include/        radio_driver.h, the C driver ABI
drivers/profiles/       per-radio driver profiles (icom/ic7300mk2.yaml)
emulators/civ/          IC-7300MK2 CI-V emulator (Go); cmd/civ-emulator is the program
conformance/            driver profile conformance suite (Go), against the emulator or a radio
tools/                  contract checks, Go runner, smoke test, Linux test container
docs/                   architecture and decisions
```

## Testing

Linux is the reference platform: everything must pass on Linux. CI runs it on Ubuntu 24.04 (`.github/workflows/checks.yml`).

On any machine with Docker, run everything in the Linux test container (Debian 12, GCC, Node 22, Go, Hamlib):

```bash
npm run check:linux
```

That runs `npm run verify`, which you can also run directly. It needs Node 22+, a C compiler, and Go or Docker. Without Hamlib's `rigctl` the Hamlib check is skipped; the Linux container and CI require it.

```bash
npm run verify
```

`verify` is these steps, which also run on their own:

| Command | What it checks |
|---|---|
| `npm run check` | Contracts agree with each other; the C ABI compiles; protobuf lints |
| `npm run typecheck` | TypeScript |
| `npm test` | Unit tests: safety kernel, policy, presets, command palette, helpers |
| `npm run test:go` | Go vet and tests (race detector on): the emulator's CI-V framing, commands, physics, faults, transports and control API; Hamlib `rigctl` driving the emulator (Linux); the profile conformance suite |
| `npm run build` | Production build |
| `npm run smoke` | Starts the built app and drives the Control API over HTTP and SSE |

### Conformance suite

`conformance/` reads `drivers/profiles/icom/ic7300mk2.yaml` the way the driver will, sends every param, action and meter command with the profile's encoding, and checks the answers, the band edges and the meter calibration. By default it runs against an emulator in the same process. To run it against another target over CI-V/TCP (a running emulator, or the real radio behind a serial-to-TCP bridge):

```bash
CIV_TARGET=localhost:50001 node tools/go.mjs test -count=1 -v ./conformance
```

Against a real radio it skips transmitting and switching the radio off unless you set `CIV_ALLOW_TX=1` (use a dummy load) or `CIV_ALLOW_POWER=1`.
