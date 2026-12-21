# Implementation Plan: Node relay and registration

**Branch**: `feat/node-relay` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)
**Input**: Feature specification from `specs/002-node-relay/spec.md`

## Summary

A Cloudflare Worker (`cloud/`) becomes the central server: email/password accounts and node registry in D1, and one
`NodeRelay` Durable Object per node that holds the node's outbound WebSocket and at most one developer WebSocket,
forwarding video/state from node to developer and validated input back. The Mac node (`node/main.ts`) gains a relay
mode that dials out with the host's token; the Flutter GUI signs the host in, runs the node and shows its events; the
existing browser client opens a node through the relay with a developer token. Every developer connection is written
to D1 as a session record with millisecond start/end, the raw input for billing later.

## Technical Context

**Language/Version**: TypeScript (Workers, Bun node), Dart 3 / Flutter 3.50 (GUI), Vue 3 / Nuxt 4 (web client)
**Primary Dependencies**: Cloudflare Workers + Durable Objects (SQLite) + D1; `cf` CLI for the project; WebCrypto
(PBKDF2) for passwords; Flutter `flutter_secure_storage` (host token in the macOS Keychain)
**Storage**: D1 (accounts, auth sessions, nodes, session records); DO storage only for relay-local state
**Testing**: Vitest with the Workers pool for the Worker and DO; `bun test` for node relay mode; `flutter test` for GUI
**Target Platform**: Cloudflare edge; macOS 15+ hosts; modern desktop browsers for developers
**Project Type**: Web service + desktop app + CLI node
**Performance Goals**: relay adds ≤ 30 ms to input round trip (SC-002); no relay buffering of video
**Constraints**: one renter per node; node reachable only via its outbound socket; all input validated at the relay;
Worker CPU limits make PBKDF2 iterations bounded (see research)
**Scale/Scope**: first launch: tens of nodes, one developer each

## Constitution Check

- I. Real Devices Only: PASS. The relay forwards real simulator frames and input; no mocks ship (the GUI mock is replaced by the real node process).
- II. Separation of UI and Logic: PASS. Relay, auth and registry live in the Worker/DO; GUI and web client only render and forward intent.
- III. Tested Changes: PASS. Worker tests cover auth, registry status transitions, one-renter lock, input validation and session records; node and GUI get unit tests for relay mode and stop confirmation.
- IV. Measurable Latency: PASS. The existing ping/pong and ack logging keep working through the relay; the relay adds no queue.
- V. Simplicity: PASS with one justified dependency (`flutter_secure_storage`, credentials must not sit in a plain file). Input validation reuses `parseSimInput` from `server/utils` instead of a copy.

Security: passwords hashed with PBKDF2-SHA256 + per-user salt; auth tokens random 32 bytes, stored hashed; node and
developer sockets authenticate before any forwarding; node messages size-capped.

## Project Structure

### Documentation (this feature)

```text
specs/002-node-relay/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── http-api.md
│   └── relay-protocol.md
└── tasks.md
```

### Source Code (repository root)

```text
cloud/                         # new Cloudflare Worker project (cf CLI)
├── cloudflare.config.ts
├── migrations/0001_init.sql   # D1 schema
├── src/
│   ├── index.ts               # router: /api/auth/*, /api/nodes/*, /relay/node, /relay/dev/:nodeId
│   ├── auth.ts                # signup, login, token check (PBKDF2, hashed tokens)
│   └── node-relay.ts          # NodeRelay Durable Object (hibernating WebSockets, alarms)
└── test/                      # vitest workers pool
server/utils/simulator-manager.ts   # parseSimInput shared with cloud/
node/main.ts                   # + --relay mode (outbound socket, JSON-line events on stdout)
gui/lib/                       # sign-in, run node process, stop confirmation, real log
app/stores/simulator.ts        # + relay URL and developer token for ?node=<id>
app/pages or components        # sign-in form for developers
```

**Structure Decision**: A separate `cloud/` Worker keeps the Cloudflare toolchain apart from the Bun/Nuxt server that
still runs the local single-simulator mode on a Mac.

## Complexity Tracking

| Item | Why needed | Simpler alternative rejected because |
|------|------------|--------------------------------------|
| Durable Object per node | holds two sockets and the one-renter lock with strong consistency | a stateless Worker cannot hold sockets or locks |
| D1 alongside DO storage | registry and session records must be queried across nodes (marketplace, billing) | per-DO storage cannot be listed across nodes |
