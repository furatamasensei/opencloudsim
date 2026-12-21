# Feature Specification: Node marketplace

**Feature Branch**: `feat/marketplace`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Marketplace (stage 2 of the rentable-node business). Developers browse a public list of online nodes (device model, iOS version, status free/busy, platform-set hourly price in credits, 1 credit = 1 USD) and pick a free one to rent, which opens the existing relay client. Hosts name their nodes, toggle whether a node is listed, and see a My nodes page with status and session history. Pricing is set by the platform per device class, not by hosts. A public list of nodes can be filtered by device model and iOS version. Billing, credits and payouts are out of scope."

## Clarifications

### Session 2026-12-21

- Q: Initial platform hourly price? → A: one price for every model to start: 0.50 credits/hour (kept per model so it can differ later).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Developer finds and opens a node (Priority: P1)

A developer opens the marketplace, sees the nodes that are online and listed, with device model, iOS version, whether each is free or busy, and its hourly price in credits. They pick a free node and land in the existing remote-device session for it.

**Why this priority**: Without a list, developers can only rent a node whose id someone handed them; this is the storefront.

**Independent Test**: With two nodes online (one free, one rented), open the marketplace and confirm both appear with the right status and price, and that choosing the free one opens its session.

**Acceptance Scenarios**:

1. **Given** a listed node is online and free, **When** a developer opens the marketplace, **Then** it appears with its name, device model, iOS version, "free" and its hourly price.
2. **Given** a listed node is rented by someone else, **When** the developer views the list, **Then** it shows "busy" and cannot be chosen.
3. **Given** a node is offline or unlisted, **When** the list loads, **Then** it does not appear.
4. **Given** a developer is not signed in, **When** they choose a free node, **Then** they are asked to sign in and then continue into that node's session.

---

### User Story 2 - Developer filters the list (Priority: P2)

A developer narrows the list to the device model and iOS version they need to test on.

**Why this priority**: Useful once there are many nodes; with few nodes the plain list works.

**Independent Test**: With nodes of two models and two iOS versions online, apply each filter and confirm only matching nodes remain.

**Acceptance Scenarios**:

1. **Given** nodes with different device models, **When** the developer filters by one model, **Then** only nodes of that model are shown.
2. **Given** nodes with different iOS versions, **When** the developer filters by one version, **Then** only nodes on that version are shown.
3. **Given** a filter that matches nothing, **When** applied, **Then** an empty-state message is shown.

---

### User Story 3 - Host manages their nodes (Priority: P2)

A host opens "My nodes", sees each of their nodes with its status, gives a node a name, and turns its listing on or off. An unlisted node stays online for the host but is hidden from the marketplace and refuses new developers.

**Why this priority**: Hosts need control over what is offered; renting works without it because nodes are listed by default.

**Independent Test**: As a host with one online node, rename it and confirm the marketplace shows the new name; unlist it and confirm it disappears and a developer opening it directly is refused.

**Acceptance Scenarios**:

1. **Given** a host with nodes, **When** they open My nodes, **Then** each node shows name, device model, iOS version, status, listed flag and hourly price.
2. **Given** a host renames a node, **When** saved, **Then** the marketplace shows the new name.
3. **Given** a host unlists a node, **When** a developer opens it, **Then** the developer is refused as "not available"; a session already running continues until it ends.
4. **Given** a host tries to change a node they do not own, **Then** the change is refused.

---

### User Story 4 - Host sees session history (Priority: P3)

From My nodes, a host sees the past sessions on each node: start and end times, duration, and how it ended.

**Why this priority**: Builds trust before billing exists; billing (stage 3) will build on the same records.

**Independent Test**: Run one session on a node, end it, and confirm it appears in the host's history with start, end and a duration equal to end minus start in milliseconds.

**Acceptance Scenarios**:

1. **Given** a finished session, **When** the host opens the node's history, **Then** it shows start, end, duration and end reason.
2. **Given** a session in progress, **Then** it shows as ongoing with no end time.
3. **Given** more sessions than fit on one page, **Then** the newest are shown first and older ones can be loaded.

### Edge Cases

- A node's device model has no price set by the platform: it is not shown in the marketplace (host sees "no price yet").
- A node goes busy or offline between the list loading and the developer choosing it: the developer gets the existing busy/offline message.
- A host names a node with an empty or very long name: empty falls back to the device model; names are limited to 60 characters.
- Two developers choose the same free node at once: only one gets it (existing one-renter rule).
- Developer identity is not shown to the host in history (privacy); only that a session happened.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST offer a public marketplace list of nodes that are online, listed and priced, viewable without signing in.
- **FR-002**: Each listed node MUST show name, device model, iOS version, status (free or busy) and hourly price in credits (1 credit = 1 USD).
- **FR-003**: Hourly prices MUST be set by the platform per device model; hosts MUST NOT be able to set or change prices.
- **FR-004**: Nodes whose device model has no platform price MUST NOT be listed.
- **FR-005**: The list MUST be filterable by device model and by iOS version, and the available filter values MUST come from currently listed nodes.
- **FR-006**: Choosing a free node MUST open the existing developer session for it; signed-out developers MUST sign in first and then continue to that node.
- **FR-007**: Hosts MUST be able to name each of their nodes (1–60 characters; empty means the device model is shown).
- **FR-008**: Hosts MUST be able to list or unlist each of their nodes; new nodes are listed by default.
- **FR-009**: An unlisted node MUST refuse new developer connections and MUST let a running session finish.
- **FR-010**: Hosts MUST see a "My nodes" page with every node they own: name, model, iOS version, status, listed flag and hourly price (or "no price yet").
- **FR-011**: Hosts MUST see per-node session history, newest first, paged, with start, end, duration (milliseconds) and end reason; ongoing sessions show no end.
- **FR-012**: Only the owner MUST be able to rename, list/unlist or view the history of a node.
- **FR-013**: Session history MUST NOT reveal developer identity to the host.

### Key Entities

- **Node** (existing): gains a host-chosen name and a listed flag.
- **Device price**: platform-set hourly price in credits for one device model.
- **Node session** (existing): start, end, end reason; read by the host as history.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A developer goes from opening the marketplace to a live session on a free node in under 30 seconds.
- **SC-002**: The marketplace reflects a node going busy, free or offline within 10 seconds.
- **SC-003**: 100% of nodes shown as free can be opened by the developer who chose them unless someone else took them first.
- **SC-004**: An unlisted node never appears in the marketplace and refuses 100% of new developer connections.
- **SC-005**: Every finished session in a host's history shows a duration equal to end minus start in milliseconds.

## Assumptions

- Starting price is a platform default of 0.50 credits/hour that applies to every model without its own price; per-model prices override it.
- Device class means the device model string the node reports (e.g. "iPhone 16 Pro"); the platform keeps one price per model.
- Prices are maintained by the platform team directly in the data store for now; no admin screen in this stage.
- Credits, charging and payouts are out of scope (stages 3–5); the price is shown, not charged.
- The marketplace is a page of the existing web client and the existing relay, sign-in and one-renter rules are reused unchanged.
