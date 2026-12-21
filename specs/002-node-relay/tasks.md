# Tasks: Node relay and registration

**Input**: Design documents from `specs/002-node-relay/`
**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

## Phase 1: Setup

- [x] T001 Create the `cloud/` Worker project with the cf CLI (TypeScript, `cloudflare.config.ts`, D1 binding `DB`, DO binding `NODE_RELAY` with SQLite migration)
- [x] T002 [P] Write the D1 schema in `cloud/migrations/0001_init.sql` from data-model.md
- [x] T003 [P] Set up Vitest with the Workers pool in `cloud/` (read the DO testing reference first)
- [x] T004 Export `parseSimInput` so `cloud/` imports it from `server/utils/simulator-manager.ts` without pulling Node-only code (move it to `server/utils/sim-input.ts`)

## Phase 2: Foundational - accounts (blocks all stories)

- [x] T005 Tests for signup/login/logout/me, duplicate email, wrong password, token expiry in `cloud/test/auth.test.ts`
- [x] T006 Implement PBKDF2 hashing, hashed bearer tokens, `ocs_session` cookie and auth routes in `cloud/src/auth.ts` and `cloud/src/index.ts`

## Phase 3: User Story 1 - Host puts a Mac online (P1)

**Independent Test**: node with a host token registers and is listed online; disconnect → offline within 10 s.

- [x] T007 [US1] DO tests: node auth, hello → online-free in D1, heartbeat updates last_seen, socket close → offline after 10 s alarm, node id owned by another account rejected, oversized message dropped (`cloud/test/node-relay.test.ts`)
- [x] T008 [US1] Implement `NodeRelay` node side (hibernating socket tag `node`, hello/heartbeat, D1 status writes, alarm) in `cloud/src/node-relay.ts`; route `/relay/node` and `/api/my/nodes`, `/api/nodes/:id` in `cloud/src/index.ts`
- [x] T009 [US1] Node relay mode tests (outbound connect with bearer, hello, heartbeat, reconnect with backoff, JSON-line stdout events) in `tests/node-relay.test.ts`
- [x] T010 [US1] Implement `--relay <url>` mode in `node/main.ts`: stable node id file, `OCS_TOKEN` from env, forward manager broadcasts when a renter is connected, apply relayed input, JSON-line events
- [x] T011 [US1] GUI: sign-in screen storing the token in `flutter_secure_storage`, sign-out, back to sign-in when the token is rejected (401/expired), tests in `gui/test/`
- [x] T012 [US1] GUI: replace the mock with the real node process (start with `OCS_TOKEN` env, parse JSON-line events into the log and status), tests with a fake process

## Phase 4: User Story 2 - Developer uses a remote node (P1)

**Independent Test**: developer opens a node by id, input changes the screen; second developer refused.

- [x] T013 [US2] DO tests: developer cookie auth, accept when free (online-busy, session row started_at), refuse 4409 when busy, 4404 offline, input validated before forwarding, binary forwarded unchanged, ping→pong, developer close → free after 30 s with ended_at, node offline → developer gets node-offline and session ends `node_offline`
- [x] T014 [US2] Implement the developer side of `NodeRelay` and route `/relay/dev/:nodeId`
- [x] T015 [US2] Web client: sign-in/sign-up page and `?node=<id>` mode in `app/stores/simulator.ts` using the relay URL (input on the same socket); show busy/offline/node-offline states
- [x] T016 [US2] Serve the built web client as static assets from the Worker

## Phase 5: User Story 3 and host stop (P2)

- [x] T017 [US3] Node forwards `renter` events to stdout; GUI log shows "renter connected/disconnected" with time (test)
- [x] T018 [US3] GUI Stop while a renter is connected shows a confirmation dialog; on confirm the node sends `bye` and the relay ends the session with `host_stopped` (GUI test + DO test)

## Phase 6: Polish

- [x] T019 Fetch live Workers/DO/D1 pricing and measure one real session to compute relay cost per rented hour (research: Cost check)
- [ ] T020 Measure SC-002 (relay RTT overhead) with the existing `[ocs:net] rtt` and ack logs against the direct path. Synthetic relay result (2026-12-21): developer<->relay ping p50 28 ms, input round trip developer->relay->node->relay->developer p50 59 ms / p95 67 ms. Direct-path comparison on a real Mac still open (no Mac reachable)
- [x] T021 README: cloud setup, deploy with cf, host and developer quickstart
- [x] T022 Run affected tests once: `cloud` vitest, `bun test tests/node-relay.test.ts`, `flutter test`, typecheck, `flutter analyze`

## Dependencies

Setup → Accounts → US1 → US2 → US3/stop → Polish. Within a story, tests come before implementation. T002/T003 parallel.
