# Feature Specification: Node relay and registration

**Feature Branch**: `feat/node-relay`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Turn people's unused Macs into simulator nodes that developers rent by the hour. Step 1: the node connects out to our central server and registers, so hosts need no networking setup. Hosts sign in inside the node GUI. One renter per node at a time. The central server runs on Cloudflare."

## Clarifications

### Session 2026-12-21

- Q: How do hosts and developers sign in? → A: Email and password, in the Mac app and on the website.
- Q: What happens if a host presses Stop while a developer is using the node? → A: The app warns the host that the node is being rented; if they confirm, it stops right away and the developer sees that the node went offline.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Host puts a Mac online (Priority: P1)

A Mac owner (host) opens the node app, signs in with their account, and presses Start. The node boots the local iOS
Simulator, connects out to the central server and shows up as online under the host's account. No router, port or
tunnel setup is needed. Pressing Stop takes it offline.

**Why this priority**: Without nodes online there is nothing to rent.

**Independent Test**: Sign in on a Mac, press Start, and confirm the server lists that node as online and owned by the
host; press Stop and confirm it goes offline.

**Acceptance Scenarios**:

1. **Given** a signed-out app, **When** the host presses Start, **Then** the app asks them to sign in first.
2. **Given** a signed-in host, **When** they press Start, **Then** within 60 seconds the node is listed online with its device model and iOS version, owned by that host.
3. **Given** an online node with no renter, **When** the host presses Stop or quits the app, **Then** the node is listed offline within 10 seconds.
5. **Given** a node in use by a developer, **When** the host presses Stop, **Then** the app warns that the node is being rented and stops only if the host confirms.
4. **Given** an online node, **When** its network drops briefly, **Then** it reconnects on its own and is listed online again without the host doing anything.

---

### User Story 2 - Developer uses a remote node (Priority: P1)

A signed-in developer picks an online node and opens it in the browser. They see its live screen and can tap, swipe,
type and go home, exactly as with the current single-simulator page, with the node's input and video travelling through
the central server.

**Why this priority**: This is the product the developer pays for.

**Independent Test**: With one node online, a developer opens it by its id and can see the screen change after a tap.

**Acceptance Scenarios**:

1. **Given** an online, free node, **When** a developer opens it, **Then** they see the live screen and their input reaches the simulator.
2. **Given** a node in use by developer A, **When** developer B tries to open it, **Then** B is told it is busy and gets no screen or input access.
3. **Given** developer A closes the page or disconnects, **When** 30 seconds pass without A reconnecting, **Then** the node becomes free for others.
4. **Given** a node goes offline during use, **When** this happens, **Then** the developer sees that the node disconnected.

---

### User Story 3 - Host sees who is using the node (Priority: P2)

While the node is online, the host's app log shows when a developer connects and disconnects (without the
developer's personal details), so they know their Mac is being used.

**Why this priority**: Builds host trust; not required for a rental to work.

**Independent Test**: Connect as a developer and confirm the host's log shows a "renter connected" line, then a
"renter disconnected" line after leaving.

**Acceptance Scenarios**:

1. **Given** an online node, **When** a developer connects or disconnects, **Then** the host log shows it with the time.

### Edge Cases

- The same host starts the app on a second Mac: each Mac is its own node.
- The same Mac restarts the app: it reappears as the same node, not a new one.
- A node sends malformed or oversized messages: the server drops them and never forwards them to developers.
- Someone without a valid host session tries to register a node: rejected.
- Someone without a developer session tries to open a node: rejected.
- Network latency between developer and node stays close to the direct path; the relay must not add buffering.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Hosts and developers MUST be able to create an account and sign in with email and password.
- **FR-002**: The node app MUST let a host sign in inside the app and stay signed in across restarts until they sign out.
- **FR-003**: On Start, the node MUST connect out to the central server over a single secure WebSocket and register with a stable node identity tied to that Mac and the signed-in host.
- **FR-004**: The central server MUST keep a live registry of nodes with: owner, status (offline, online-free, online-busy), device model, iOS version, last seen time.
- **FR-005**: A signed-in developer MUST be able to open a specific online node and receive its live screen (state, video and frames) and send it input (touch, text, home).
- **FR-006**: A node MUST serve at most one developer at a time; a second developer MUST be refused while it is busy.
- **FR-007**: The server MUST forward video and input between node and developer without buffering beyond what the connection requires, and MUST validate all input before forwarding it.
- **FR-008**: A node MUST reconnect automatically with backoff after a dropped connection.
- **FR-009**: The node MUST be marked free 30 seconds after its developer disconnects without reconnecting, and offline 10 seconds after its own connection ends.
- **FR-010**: The server MUST record each connection of a developer to a node (start time, end time, node, developer) with millisecond precision, as the raw input for billing in a later feature.
- **FR-011**: The host's app log MUST show developer connect and disconnect events without personal details of the developer.
- **FR-012**: When the host presses Stop while a developer is connected, the app MUST ask for confirmation before stopping; on confirm the session record ends at that moment and the developer is told the node went offline.

### Key Entities

- **Account**: email, password hash, roles (host, developer); one person can be both.
- **Node**: stable id, owner account, device model, iOS version, status, last seen.
- **Node connection**: the live link from a node to the server.
- **Session record**: developer, node, start and end timestamps in milliseconds.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A host goes from opening the app to a node listed online in under 2 minutes, with no network configuration.
- **SC-002**: Input round trip through the relay is within 30 ms of the direct node-to-developer network round trip.
- **SC-003**: A node that loses its network for under 60 seconds is online again without host action in 100% of tests.
- **SC-004**: Two developers can never control the same node at once.
- **SC-005**: Every developer connection produces exactly one session record with start and end times in milliseconds.

## Assumptions

- Marketplace browsing, pricing, credits, billing and payouts are later features; this one only records sessions.
- Developers open a node by its id (link) in this feature; the listing page comes with the marketplace.
- The central server, website and relay run on Cloudflare; the existing single-simulator page keeps working for local use.
- Email verification and password reset can follow later; sign up and sign in are enough to start.
- "Actively using" (idle detection) is defined with billing, not here; this feature records connection time.
