# Feature Specification: Session metering

**Feature Branch**: `feat/metering`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Stage 3: millisecond metering. A rented session is billable while the host's node is online (host pressed Start) and a developer is connected. Snapshot the price when the session starts, compute cost from billable milliseconds, split 60% platform / 40% host, show the running cost to the developer, and give developers and hosts usage summaries. Credits, charging and payouts are out of scope."

## Clarifications

### Session 2026-12-21

- Q: Is idle time (connected, no input) billable? → A: Yes. Connected = billed; no idle detection.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Every session gets an exact cost (Priority: P1)

When a developer's session ends, the platform records how many milliseconds were billable and what that cost at the price that applied when the session started, with the host's 40% and the platform's 60% shares.

**Why this priority**: Credits (stage 4) and payouts (stage 5) are computed from these records.

**Independent Test**: Run a session on a node priced 0.50 credits/hour for a known time, end it, and confirm billable ms, cost and both shares match the formula exactly.

**Acceptance Scenarios**:

1. **Given** a session at 0.50 credits/hour lasting 72,000 ms with no interruption, **When** it ends, **Then** billable ms is 72,000, cost is 10,000 micro-credits (0.01), host share 4,000 and platform share 6,000.
2. **Given** the platform changes the price during a session, **When** it ends, **Then** the cost uses the price from the session's start.
3. **Given** the host's node drops for 6 seconds mid-session and comes back, **When** the session ends, **Then** those 6 seconds are not billable.
4. **Given** the node drops and does not come back, **When** the session is closed by the system, **Then** billing stops at the moment the node dropped, not when the system gave up waiting.
5. **Given** the host stops the node, **When** the session ends, **Then** billing stops at that moment.

---

### User Story 2 - Developer sees the running cost (Priority: P2)

While connected, the developer sees the price per hour, elapsed billable time and running cost, which pauses while the node is unreachable.

**Why this priority**: Trust: developers must see what they are spending; billing works without it.

**Independent Test**: Open a session and watch the counter rise; drop the node and confirm the counter pauses; end the session and confirm the final number equals the recorded cost.

**Acceptance Scenarios**:

1. **Given** a connected session, **Then** the developer sees price/hour, billable time and cost, updating at least every second.
2. **Given** the node becomes unreachable, **Then** the counter shows paused and stops rising, and resumes when the node returns.
3. **Given** the session ends, **Then** the last shown cost is within 0.0001 credits of the recorded cost.

---

### User Story 3 - Usage summaries (Priority: P2)

A developer sees their past sessions (node, start, billable time, cost) and totals for this month and all time. A host sees, per node history, billable time and their 40% earnings, plus earning totals for this month and all time.

**Why this priority**: Needed before credits and payouts so both sides can check numbers.

**Independent Test**: Run sessions as one developer on another account's node; confirm the developer's list and totals and the host's earnings match the recorded sessions.

**Acceptance Scenarios**:

1. **Given** finished sessions, **When** a developer opens Usage, **Then** they see each session newest first with node name, start, billable time, cost, and totals.
2. **Given** finished sessions on their nodes, **When** a host opens Usage or a node's history, **Then** they see billable time and their share per session, and earning totals.
3. **Given** a session still running, **Then** it is listed as ongoing and is not in totals yet.
4. A developer never sees the host's identity and a host never sees the developer's identity.

### Edge Cases

- Session shorter than the smallest unit: cost rounds down to whole micro-credits; the host share rounds down and the platform gets the remainder, so shares always sum to cost.
- A node reconnects several times: every gap is excluded.
- A session that is still open when the Worker restarts keeps its start and pause state.
- Price missing for a model: such nodes are not listed (stage 2), so sessions always have a price.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Each session MUST store the hourly price (micro-credits) that applied when it started.
- **FR-002**: Billable time MUST be measured in milliseconds from session start to session end minus every interval in which the host's node was disconnected.
- **FR-003**: When a session ends because the node was lost, the end used for billing MUST be the moment the node disconnected.
- **FR-004**: Cost MUST be `floor(billable_ms × price_per_hour / 3,600,000)` micro-credits; host share `floor(cost × 40 / 100)`; platform share `cost − host share`.
- **FR-005**: The developer MUST receive the session's price and billable state at start and on every pause/resume so their client can show the running cost.
- **FR-006**: Developers MUST be able to list their sessions (newest first, paged) and see month and all-time totals of billable time and cost.
- **FR-007**: Hosts MUST see per-session billable time and host share in node history, and month and all-time earning totals.
- **FR-008**: Summaries MUST NOT expose the other party's identity.

### Key Entities

- **Node session** (existing): gains price at start, paused time, billable ms, cost, host share, platform share.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of ended sessions have billable ms, cost and shares that match the formula exactly.
- **SC-002**: Billable time never includes node outages longer than 1 second.
- **SC-003**: The developer's live counter ends within 0.0001 credits of the recorded cost.
- **SC-004**: Host share + platform share = cost for every session.

## Assumptions

- "Host pressed Start" equals the node being connected to the relay; a developer can only be connected while that holds.
- Months are calendar months in UTC.
- No charging happens yet; the cost is recorded only (stage 4 debits credits).
