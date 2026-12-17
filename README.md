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
- Milestone 2: IC-7300MK2 CI-V emulator with physics and fault injection. Hamlib `rigctl` drives it; the profile conformance suite passes against it.
- Milestone 3: the `icom-civ` C driver and the Go device manager (safety kernel, dry run, read-back verify, rollback) behind ConnectRPC. The UI runs on it unchanged.
- Milestone 4: the platform. Accounts and roles, sign-in, Postgres, presets and audit log in the database, alarm and telemetry history, and approvals: an unlicensed operator's transmit settings wait for a licensed operator to approve them.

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

## Running the whole stack

The web app on the real device manager, C driver and emulator:

```bash
npm run stack                                              # terminal 1: emulator + device manager
DEVICE_MANAGER_URL=http://127.0.0.1:50051 npm run dev      # terminal 2: the web app
```

`npm run stack` builds the driver and starts the CI-V emulator (ports 50001 and 50002) and the device manager (port 50051). It uses Go and a C compiler if installed, otherwise Docker. Turn the emulator's dial (`curl -X POST localhost:50002/panel -d '{"freq_hz": 7185000}'`) or inject faults to watch the UI follow, raise alarms and recover.

The device manager is configured in `devicemanager/devicemanager.example.yaml`: radios, driver, profile, connection and safety limits (band plan, maximum power, SWR alarm, TX timeout). For the real radio on USB, copy it, set `connection: { transport: serial, port: /dev/ttyUSB0, baud: 115200 }` and run it with `STACK_CONFIG=your.yaml NO_EMULATOR=1 npm run stack`. That needs Go and a C compiler on the machine the radio is plugged into (Docker on macOS cannot reach USB devices); Linux is the reference. Replace the example band plan with your own first.

## Running the UI

Needs Node 22+.

```bash
npm install
npm run dev
```

Then open http://localhost:3000. The first visit asks you to create the admin account; add operators under **Users** in the menu at the top right. Without `DEVICE_MANAGER_URL` the app runs on an in-memory mock radio: it has VFOs, memories, an S-meter with band activity (try 7.185, 14.200 or 10.000 MHz), TX meters, antenna SWR and a tuner.

Data (accounts, presets, audit log, history) goes to Postgres when `DATABASE_URL` is set. Without it the app keeps it in PGlite, Postgres compiled to WebAssembly, in `apps/web/.data/pglite`, so development needs no database server. Delete that folder to start over.

What to try:

- Scroll over a digit of the frequency to tune it, use the arrow keys, or double-click to type `7.074`.
- Press <kbd>⌘K</kbd> (or <kbd>/</kbd>) and type `14.074 usb`, `40m`, `power 30`, `nb`, `agc fast` or a preset name.
- Recall a preset. Changes that affect transmitting (power, split, VOX, tuner) ask you to confirm first.
- Tune to 7.350 MHz and press **Hold to talk**: the band plan refuses it.
- Tune to 1.990 MHz, hold to talk (high SWR alarm), then **Hold to tune** and try again.
- Open a second browser (or a private window) as another user: only one session has control at a time, and the banner says who has it.
- Add an operator who is not licensed and change TX power as them: it goes to **Waiting for your approval** for licensed operators, and is applied when one approves.
- **History** in the menu: meters over time, alarms, every setting change and the audit log.

### Accounts and roles

| Role | Can |
|---|---|
| viewer | See the radio. Changes nothing. |
| operator | Operate the radio: tuning, modes, receive settings, presets. Licensed operators also transmit, change transmit settings and approve requests. Unlicensed operators' transmit settings need approval; they never key PTT or tune. |
| admin | Everything an operator can, plus power on/off, storing memories and managing accounts. |

The rules are in `packages/radio-model/policy/default-policy.yaml`. Passwords are hashed with scrypt; sessions are random tokens in an HttpOnly cookie, stored only as a hash, and last 30 days from the last use. Five wrong passwords in 10 minutes lock sign-in for that user and address for a while. Accounts are disabled, never deleted, so the audit log keeps its names.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | none | `postgres://user:pass@host:5432/db`. The schema is created and migrated on start. |
| `PGLITE_DIR` | `.data/pglite` | Where PGlite keeps its data when there is no `DATABASE_URL`. |
| `DEVICE_MANAGER_URL` | none | The Go device manager. Without it, the mock radio. |
| `HISTORY_DAYS` | `30` | Telemetry and setting changes older than this are deleted. Audit, alarms and approvals are kept. |

Behind a reverse proxy with HTTPS, pass `X-Forwarded-Proto: https` so the session cookie is marked `Secure`, and `X-Forwarded-Host` if the proxy changes the host name.

To pretend someone used the radio's front panel on the mock (the UI follows it; on the real stack use the emulator's `/panel` instead):

```bash
curl -X POST localhost:3000/api/radios/hf-1/dev/panel -H 'content-type: application/json' -d '{"changes":{"rx.freq_hz":14074000}}'
```

## Layout

```
apps/web/               Next.js UI and Control API
  src/server/           Control API core, accounts and sessions, recorder, device manager interface, mock and ConnectRPC device managers
  src/server/db/        Postgres/PGlite access, migrations, queries
  src/app/api/          HTTP + SSE routes (thin wrappers)
  src/components/       the radio console
  src/app/              pages: console, sign-in, history, users, account
packages/radio-model/   parameter catalog, JSON schemas, policy, band plans, examples
proto/radio/v1/         device manager API (protobuf / ConnectRPC)
drivers/include/        radio_driver.h, the C driver ABI
drivers/icom-civ/       the CI-V driver (C), driven by the profile
drivers/profiles/       per-radio driver profiles (icom/ic7300mk2.yaml)
devicemanager/          Go device manager: driver loader, safety kernel, API server, cmd/device-manager
gen/radio/v1/           generated Go for the API (npm run gen:proto; TypeScript in apps/web/src/generated)
emulators/civ/          IC-7300MK2 CI-V emulator (Go); cmd/civ-emulator is the program
conformance/            driver profile conformance suite (Go), against the emulator or a radio
tools/                  contract checks, Go runner, stack launcher, code generation, smoke test, Linux test container
docs/                   architecture and decisions
```

## Testing

Linux is the reference platform: everything must pass on Linux. CI runs it on Ubuntu 24.04 (`.github/workflows/checks.yml`).

On any machine with Docker, run everything in the Linux test container (Debian 12, GCC, Node 22, Go, Hamlib, PostgreSQL):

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
| `npm run check` | Contracts agree with each other; the C ABI compiles; protobuf lints; the generated TypeScript client is current |
| `npm run typecheck` | TypeScript |
| `npm test` | Unit tests: mock safety kernel, policy, approvals, accounts and sign-in, presets, audit, the recorder, the database layer (on PGlite in memory), command palette, the ConnectRPC client's mapping, helpers |
| `npm run test:go` | Go vet and tests (race detector on): the emulator; Hamlib `rigctl` driving the emulator (Linux); the profile conformance suite; the C driver against the emulator (built with `-Werror`); the safety kernel and the API end to end |
| `npm run build` | Production build |
| `npm run smoke` | Starts the built app on an empty database and walks the whole workflow over HTTP and SSE: first-run setup, accounts and roles, control, confirmation, an approval from an unlicensed to a licensed operator, presets, audit, history, an alarm, and a restart that keeps it all. First on the mock, then on the real stack (`SMOKE_MOCK_ONLY=1` skips that). `SMOKE_DATABASE_URL=postgres://…/postgres` runs it on real Postgres in a throwaway database; otherwise on PGlite |

After changing `proto/radio/v1/radio.proto`, regenerate the Go and TypeScript code with `npm run gen:proto`.

### Conformance suite

`conformance/` reads `drivers/profiles/icom/ic7300mk2.yaml` the way the driver will, sends every param, action and meter command with the profile's encoding, and checks the answers, the band edges and the meter calibration. By default it runs against an emulator in the same process. To run it against another target over CI-V/TCP (a running emulator, or the real radio behind a serial-to-TCP bridge):

```bash
CIV_TARGET=localhost:50001 node tools/go.mjs test -count=1 -v ./conformance
```

Against a real radio it skips transmitting and switching the radio off unless you set `CIV_ALLOW_TX=1` (use a dummy load) or `CIV_ALLOW_POWER=1`.
