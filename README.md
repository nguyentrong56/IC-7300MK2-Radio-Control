# Radio Control

Web control for HF radios, starting with the Icom IC-7300MK2.

- **UI and Control API:** Next.js + Postgres
- **Device manager:** Go daemon that owns live radio state and enforces safety limits
- **Drivers:** C shared libraries behind a stable ABI, one per protocol, with per-model profiles
- **Emulator:** a fake radio for tests and development

The design is in [docs/architecture.md](docs/architecture.md).

## Status

Milestone 0: contracts (draft v1, under review).

## Layout

```
packages/radio-model/   parameter catalog, JSON schemas, policy, band plans, examples
proto/radio/v1/         device manager API (protobuf / ConnectRPC)
drivers/include/        radio_driver.h, the C driver ABI
drivers/profiles/       per-radio driver profiles (icom/ic7300mk2.yaml)
tools/                  contract checks
docs/                   architecture and decisions
```

## Checking the contracts

Needs Node 22+ and a C compiler.

```bash
npm install
npm run check
```
