# Feature Specification: Host payouts

**Feature Branch**: `feat/payouts`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Stage 5: pay hosts their 40% share by manual transfer. Earnings are held 14 days before they can be withdrawn, minimum withdrawal $10, hosts give a local bank account or PayPal, and an admin approves payouts and marks them paid."

## Clarifications

### Session 2026-12-21

- Q: Payout rail? → A: manual transfer by the platform.
- Q: Holding period? → A: 14 days after the session ends.
- Q: Minimum withdrawal? → A: $10.
- Q: Payout details? → A: local bank account (bank name, account number, account holder) or PayPal email; the host picks one.
- Q: Who is admin? → A: the owner's account, identified by email in server configuration (never in the public repo).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Host sees earnings (Priority: P1)

A host sees how much they have earned, split into pending (held, ended less than 14 days ago), available (withdrawable), requested (in a payout being processed) and paid out, all in US dollars.

**Why this priority**: Hosts need to see their money before they can ask for it.

**Independent Test**: With one session ended 20 days ago and one ended yesterday on a host's node, the host sees the first share as available and the second as pending.

**Acceptance Scenarios**:

1. **Given** a session ended 14 or more days ago, **Then** its host share counts as available.
2. **Given** a session ended less than 14 days ago, **Then** its host share counts as pending, with the date it becomes available.
3. **Given** a payout requested or paid, **Then** its amount is no longer available.

---

### User Story 2 - Host requests a payout (Priority: P1)

A host saves bank or PayPal details and requests a payout of their whole available balance once it is at least $10.

**Why this priority**: This is how hosts get paid.

**Independent Test**: A host with $12 available and saved bank details requests a payout; the request shows $12 with their details, and available drops to $0.

**Acceptance Scenarios**:

1. **Given** no saved payout details, **When** the host tries to request, **Then** they are asked to add details first.
2. **Given** available below $10, **Then** requesting is disabled with the amount still needed.
3. **Given** an open request, **Then** the host cannot open another until it is paid or rejected.
4. **Given** the host changes details after requesting, **Then** the open request keeps the details it was made with.

---

### User Story 3 - Admin pays out (Priority: P1)

The admin sees open payout requests with the host's details and amount, transfers the money outside the platform, then marks the request paid with a transfer reference, or rejects it with a reason.

**Why this priority**: Without it no host is ever paid.

**Independent Test**: Admin marks a request paid with a reference; the host sees it as paid with the reference. Admin rejects another; the host sees the reason and the amount is available again.

**Acceptance Scenarios**:

1. **Given** open requests, **When** the admin opens the payout queue, **Then** each shows host email, amount, details and request date, oldest first.
2. **Given** the admin marks one paid with a reference, **Then** it moves to paid with the reference and date.
3. **Given** the admin rejects one with a reason, **Then** the amount returns to the host's available balance and the host sees the reason.
4. **Given** a non-admin account, **Then** the queue and its actions are refused.

### Edge Cases

- A session's share ends up negative or zero: it adds nothing.
- The admin marks a request paid twice: the second action is refused, nothing changes.
- PayPal email and bank details are validated for shape (non-empty, reasonable lengths, email format).
- Chargebacks and refunds against hosts are handled manually and are out of scope.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Earnings MUST be the host shares of ended sessions on nodes the host owns, in US dollars.
- **FR-002**: A share MUST become available 14 days after its session ended; before that it is pending.
- **FR-003**: Available MUST equal available shares minus requested and paid payouts; rejected payouts return to available.
- **FR-004**: Hosts MUST save one payout method: local bank (bank name, account number, account holder) or PayPal (email).
- **FR-005**: A host MUST be able to request a payout of the whole available amount when it is at least $10 and they have no open request.
- **FR-006**: Each request MUST keep a copy of the payout details at request time.
- **FR-007**: Only admins (accounts whose email is in the server's admin list) MUST see the queue and mark requests paid (with reference) or rejected (with reason).
- **FR-008**: A request MUST change state only from requested to paid or rejected, once.
- **FR-009**: Hosts MUST see their payout history with status, amount, dates, reference or reason.
- **FR-010**: Payout details MUST be visible only to their owner and admins.

### Key Entities

- **Payout method**: per host; bank or PayPal details.
- **Payout**: host, amount, status (requested, paid, rejected), details snapshot, requested/decided times, reference or reason.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: For every host, pending + available + requested + paid = total earnings, at all times.
- **SC-002**: No payout can exceed the host's available amount, even with two requests sent at once.
- **SC-003**: A host goes from "available ≥ $10" to a submitted request in under 1 minute.
- **SC-004**: 100% of non-admin attempts on admin actions are refused.

## Assumptions

- Money leaves the platform by manual transfer; the system only records requests and their outcome.
- The 14-day hold is counted from session end time.
- The admin list lives in server configuration as a secret.
