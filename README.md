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
tools/                  contract checks, smoke test, Linux test container
docs/                   architecture and decisions
```

## Testing

Linux is the reference platform: everything must pass on Linux. CI runs it on Ubuntu 24.04 (`.github/workflows/checks.yml`).

On any machine with Docker, run everything in the Linux test container (Debian 12, GCC, Node 22):

```bash
npm run check:linux
```

That runs `npm run verify`, which you can also run directly (needs Node 22+ and a C compiler):

```bash
npm run verify
```

`verify` is these steps, which also run on their own:

| Command | What it checks |
|---|---|
| `npm run check` | Contracts agree with each other; the C ABI compiles; protobuf lints |
| `npm run typecheck` | TypeScript |
| `npm test` | Unit tests: safety kernel, policy, presets, command palette, helpers |
| `npm run build` | Production build |
| `npm run smoke` | Starts the built app and drives the Control API over HTTP and SSE |
