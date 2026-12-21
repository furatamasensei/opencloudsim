# Feature Specification: Sign in with Google and GitHub

**Feature Branch**: `feat/social-login`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Let users sign in with GitHub, or with Google and then connect GitHub (like Vercel), so their repositories can be picked directly. Email and password stays."

## Clarifications

### Session 2026-12-21

- Q: Which sign-in methods? → A: Google, GitHub, and the existing email + password.
- Q: Google users and GitHub? → A: they connect GitHub afterwards from their account; one OpenCloudSim account can have Google, GitHub and a password linked.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Sign in with GitHub or Google (Priority: P1)

A new visitor chooses "Continue with GitHub" or "Continue with Google", approves on that site, and lands signed in with a new account (or their existing one).

**Independent Test**: Sign in with GitHub on a fresh browser: a new account is created; sign out and sign in again: the same account is used.

**Acceptance Scenarios**:

1. **Given** no account, **When** the visitor continues with Google or GitHub, **Then** an account is created with the verified email from that provider.
2. **Given** an existing account with the same verified email, **Then** the provider is linked to it instead of creating a duplicate.
3. **Given** the visitor cancels on the provider's page, **Then** they return to the sign-in page with nothing created.
4. **Given** the host CLI or GUI, **Then** hosts can still sign in with email + password, and accounts created via Google or GitHub can set a password for that.

---

### User Story 2 - Connect GitHub to a Google account (Priority: P1)

A developer signed in with Google connects GitHub from their account page (or from the build panel) and can then pick repositories.

**Independent Test**: Sign in with Google, connect GitHub, see the GitHub username on the account page and repositories in the build panel; disconnect and see them gone.

**Acceptance Scenarios**:

1. **Given** a Google-only account, **When** "Connect GitHub" completes, **Then** the GitHub identity is linked and repositories become available.
2. **Given** that GitHub identity already belongs to another account, **Then** linking is refused with the reason.
3. **Given** an account, **Then** it can unlink a provider as long as one sign-in method remains.

### Edge Cases

- The provider returns no verified email: refuse with the reason (GitHub: ask the user to verify an email on GitHub).
- The provider is down: show the error, email + password keeps working.
- Forged or replayed sign-in callbacks are rejected.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Users MUST be able to sign in with Google, GitHub, or email + password.
- **FR-002**: Provider sign-in MUST create an account on first use and reuse it afterwards; a verified email that matches an existing account links instead of duplicating.
- **FR-003**: Users MUST be able to link and unlink Google and GitHub, keeping at least one sign-in method.
- **FR-004**: Accounts without a password MUST be able to set one (needed for the host CLI).
- **FR-005**: Sign-in callbacks MUST be protected against forgery and replay; provider tokens MUST stay on the platform.
- **FR-006**: Existing sessions, balances, nodes, earnings and payouts MUST be unaffected for current email accounts.

### Key Entities

- **Identity**: account, provider (google, github), provider user id, email, linked time.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A new user signs in with Google or GitHub in under 30 seconds.
- **SC-002**: 0 duplicate accounts for the same verified email.
- **SC-003**: 100% of forged callbacks rejected.

## Assumptions

- Provider apps (Google OAuth client, GitHub App with user sign-in) are registered by the owner; their secrets live only in server configuration.
- Host CLI sign-in stays email + password in this stage.
