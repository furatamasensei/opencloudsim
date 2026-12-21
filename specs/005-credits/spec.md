# Feature Specification: Credits

**Feature Branch**: `feat/credits`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Stage 4: credits. Developers top up credits (1 credit = 1 USD) through Dodo Payments, minimum top-up $10. Anyone with a balance above zero may rent; when the balance runs out mid-session the developer is disconnected immediately. Each ended session's cost is deducted. Developers see their balance and transaction history."

## Clarifications

### Session 2026-12-21

- Q: Payment provider? → A: Dodo Payments (Merchant of Record).
- Q: Minimum top-up? → A: $10.
- Q: Minimum balance to rent? → A: none; any balance above 0 may rent, and the session ends the moment the balance reaches 0.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Developer tops up (Priority: P1)

A developer picks a top-up pack, pays on the payment page, comes back and sees the credits in their balance.

**Why this priority**: Without credits nobody can rent.

**Independent Test**: In test mode, buy the $10 pack with a test card and confirm the balance rises by exactly 10 credits once, even if the payment notice arrives twice.

**Acceptance Scenarios**:

1. **Given** a signed-in developer, **When** they choose the $10 pack and pay, **Then** their balance increases by 10.00 credits and a top-up entry appears in their history.
2. **Given** the payment notice is delivered more than once, **Then** the balance is credited once.
3. **Given** the developer closes the payment page without paying, **Then** the balance is unchanged.
4. **Given** a forged or unsigned payment notice, **Then** it is rejected and nothing is credited.
5. **Given** the developer returns from the payment page before the payment is confirmed, **Then** they see "processing" and the balance updates without reloading once confirmed.

---

### User Story 2 - Renting spends credits (Priority: P1)

A developer with a positive balance rents a node; when the session ends its cost is deducted. If the balance would reach zero during the session, the session ends at that moment.

**Why this priority**: This is what turns metering into revenue.

**Independent Test**: Give a developer 0.001 credits on a 0.50/hour node, start a session and confirm it is ended after about 7.2 seconds with reason "credits exhausted" and the balance ends at 0 (never below the session's cost).

**Acceptance Scenarios**:

1. **Given** a balance of 0, **When** the developer opens a node, **Then** they are refused with "Out of credits" and a way to top up.
2. **Given** a positive balance, **When** a session ends, **Then** its cost is deducted once and shown in history linked to the session.
3. **Given** the balance covers N ms at the session's price, **When** N billable ms have passed, **Then** the session ends immediately with reason "credits exhausted".
4. **Given** the node is unreachable during the session, **Then** the cutoff moves later by the paused time (paused time costs nothing).
5. **Given** the marketplace, **Then** the developer's balance is visible and renting is disabled at 0.

---

### User Story 3 - Credit history (Priority: P2)

A developer sees their balance and every credit movement: top-ups and session charges, newest first.

**Why this priority**: Trust and support; renting works without it.

**Independent Test**: After one top-up and one session, the history lists both with amounts that add up to the balance.

**Acceptance Scenarios**:

1. **Given** any account, **Then** the sum of its history equals its balance.
2. **Given** many entries, **Then** history is paged newest first.

### Edge Cases

- Two sessions on two nodes at once share one balance: each session's cutoff uses the balance at its start, so the balance can go slightly below 0; a negative balance blocks new rentals until topped up.
- A refund or chargeback of a top-up: recorded as a negative entry (out of scope to automate; done manually).
- Unknown product in a payment notice: ignored and logged, not credited.
- Payment notice for an account that no longer exists: ignored.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST offer top-up packs of 10, 25, 50 and 100 credits (1 credit = 1 USD) and nothing below 10.
- **FR-002**: Top-ups MUST be credited only from a verified payment confirmation from the provider, never from the browser return.
- **FR-003**: Each payment confirmation MUST be applied at most once.
- **FR-004**: Every balance change MUST be a history entry; the balance MUST always equal the sum of entries.
- **FR-005**: A developer with balance ≤ 0 MUST be refused when opening a node, with a clear "out of credits" message.
- **FR-006**: An ended session's cost MUST be deducted once, linked to the session.
- **FR-007**: A session MUST end with reason "credits exhausted" when its billable time reaches what the balance at its start covers; paused time extends the cutoff.
- **FR-008**: Developers MUST see their balance in the marketplace, session and usage views, and a paged credit history.
- **FR-009**: Payment provider keys MUST live only on the server.

### Key Entities

- **Credit entry**: account, kind (top-up, session charge, adjustment), signed amount, link to payment or session, time.
- **Balance**: per account, equal to the sum of its entries.
- **Processed payment notice**: provider notice id, to apply each notice once.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of confirmed test payments credit the right amount exactly once, including duplicate deliveries.
- **SC-002**: A session whose balance runs out ends within 2 seconds of the computed cutoff.
- **SC-003**: For every account, balance equals the sum of its history at all times.
- **SC-004**: A developer goes from "out of credits" to renting again in under 2 minutes with a test card.

## Assumptions

- Built and tested in the provider's test mode; switching to live mode is a separate go-live step.
- Prices stay as in stage 2 (0.50 credits/hour default); the provider handles tax as Merchant of Record, so 1 credit = 1 USD before tax.
- Host payouts are stage 5; this stage only records platform/host shares (already done in stage 3).
