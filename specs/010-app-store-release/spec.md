# Feature Specification: Release to the App Store from OpenCloudSim

**Feature Branch**: `feat/app-store-release`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "We do not release apps; developers release their own app from our service, like downloading an AAB on Android. Connect App Store Connect on our server, build on the host, sign on our server, download the IPA or send it to TestFlight."

## Clarifications

### Session 2026-12-21

- Q: Who releases? → A: the developer, under their own Apple Developer account. OpenCloudSim never publishes apps.
- Q: What is the deliverable? → A: a signed, App Store-ready IPA (the iOS counterpart of an AAB): downloadable, or uploaded to TestFlight in one click; the developer submits for review in App Store Connect.
- Q: Where do Apple credentials live? → A: only on the OpenCloudSim server. The developer connects an App Store Connect API key (.p8 file, Key ID, Issuer ID) once; it is verified with Apple and stored encrypted. It never reaches a host Mac.
- Q: How is the build split? → A: the host builds an unsigned release archive for real devices (as the hidden build account from spec 008); the server creates or reuses the signing certificate and App Store profile through the App Store Connect API and signs the app without a Mac (open-source signing tool in a Linux container).
- Q: Apple account requirement? → A: the developer's paid Apple Developer Program membership (Apple's rule for App Store and TestFlight).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Connect App Store Connect (Priority: P1)

A developer creates an API key in App Store Connect (App Manager role), uploads the .p8 file with its Key ID and Issuer ID on their OpenCloudSim account page, and sees "Connected" with their team name.

**Why this priority**: Nothing can be signed or uploaded without it.

**Independent Test**: Upload a valid key: connected with the team name; upload a wrong Issuer ID: refused with Apple's reason; disconnect: the key is deleted.

**Acceptance Scenarios**:

1. **Given** a valid key, **Then** the server verifies it with Apple, stores it encrypted and shows the team name and key role.
2. **Given** an invalid, revoked or under-privileged key, **Then** it is refused with the reason and nothing is stored.
3. **Given** a connected key, **Then** the developer can replace or disconnect it; disconnecting deletes it immediately.
4. **Given** any page, API response or host, **Then** the private key is never shown or sent again after upload.

---

### User Story 2 - Build for release (Priority: P1)

During a session, after a successful simulator build, the developer chooses "Build for release", picks the App Store Connect app (matched by bundle ID) and version/build number, and gets a signed IPA.

**Why this priority**: This is the deliverable.

**Independent Test**: For a sample app registered in App Store Connect, "Build for release" produces an IPA that Apple accepts on upload.

**Acceptance Scenarios**:

1. **Given** a connected key and a project, **When** the developer builds for release, **Then** the host builds an unsigned device archive and the server signs it with a distribution certificate and App Store profile for the app's bundle ID.
2. **Given** no matching certificate or profile, **Then** the server creates them through the App Store Connect API (and reuses them next time).
3. **Given** the bundle ID is not registered, **Then** the developer can register it in one click or gets the reason.
4. **Given** the build number already exists on App Store Connect, **Then** it is raised automatically (the developer can turn this off).
5. **Given** the release build runs, **Then** progress and logs appear in the build panel (spec 008), with a separate "Signing" stage.

---

### User Story 3 - Download or send to TestFlight (Priority: P1)

The developer downloads the signed IPA, or sends it to TestFlight and sees its processing status until it is ready for testers.

**Independent Test**: Send a signed IPA to TestFlight and see it reach "Ready to test"; download the same IPA and verify its signature.

**Acceptance Scenarios**:

1. **Given** a signed IPA, **Then** it can be downloaded for 7 days.
2. **Given** "Send to TestFlight", **Then** the IPA is uploaded under the developer's account and its processing status is shown until ready or failed (with Apple's reason).
3. **Given** an upload rejection (missing icon, invalid entitlements, version issues), **Then** Apple's message is shown in full.

### Edge Cases

- The app uses capabilities (push, iCloud, App Groups): the profile includes them; capabilities the key cannot enable are reported.
- Extensions and multiple targets: each is signed with its own profile.
- The certificate limit is reached on the Apple account: the developer is told and can choose to revoke an old OpenCloudSim certificate.
- The session ends during a release build: the build stops; nothing is uploaded.
- A host tries to tamper with the archive: the server only signs archives matching the session's build, and the developer can inspect the IPA before sending.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Developers MUST be able to connect, replace and disconnect an App Store Connect API key; it MUST be verified with Apple before storing.
- **FR-002**: The private key MUST be stored encrypted on the server, used only server-side, and never sent to hosts, browsers or logs.
- **FR-003**: Release archives MUST be built on the session's host without any signing credential.
- **FR-004**: The server MUST create or reuse the distribution certificate, App Store provisioning profiles and bundle IDs through the App Store Connect API and sign the app (all targets) without a Mac.
- **FR-005**: The signed IPA MUST be downloadable for 7 days and uploadable to TestFlight with processing status shown.
- **FR-006**: Build numbers MUST be raised automatically when they collide, unless the developer turns it off.
- **FR-007**: Every signing and upload MUST be recorded (who, app, version, build, time, result) and visible to the developer.
- **FR-008**: OpenCloudSim MUST never submit apps for App Store review or publish them; that stays with the developer in App Store Connect.
- **FR-009**: Release build time on the host MUST be billed as normal session time.

### Key Entities

- **App Store Connect connection**: account, team, key ID, issuer ID, encrypted private key, role, verified time.
- **Signing assets**: certificate (with encrypted private key), profiles per bundle ID, expiry.
- **Release**: session build, app, version, build number, IPA, TestFlight status, log, times.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: From a successful simulator build to a downloadable signed IPA in under 10 minutes for a small app.
- **SC-002**: 100% of IPAs produced pass Apple's upload validation when the app itself meets Apple's rules.
- **SC-003**: 0 occurrences of the private key or certificate private key outside the server (verified by inspecting host workspaces and logs).
- **SC-004**: A first-time developer connects App Store Connect in under 3 minutes following the in-app steps.

## Assumptions

- Requires spec 008 (host builds) and the developer's paid Apple Developer Program membership.
- Signing without a Mac uses an open-source cross-platform signing tool running in a server-side Linux container; this needs a paid server plan (about $5/month).
- App Store review submission, metadata and screenshots stay in App Store Connect (out of scope).
