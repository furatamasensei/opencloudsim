# Feature Specification: One-command host install (CLI)

**Feature Branch**: `feat/cli-installer`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "Stage 6: instead of a signed dmg, a host installs the node with one terminal command and is done. No Apple Developer account, no Homebrew, no Screen Recording permission, no manual setup."

## Clarifications

### Session 2026-12-21

- Q: App or CLI? → A: CLI installed with one `curl … | sh` command (no signing or notarization needed: files fetched by curl are not quarantined).
- Q: Video path? → A: the native framebuffer helper (PR #8): headless, no Screen Recording permission.
- Q: How many simulators? → A: exactly one per host, booted once and reused across restarts.
- Q: Missing Xcode or iOS runtime? → A: the installer installs them, not just checks. Xcode is downloaded in the terminal with the host's Apple ID (Apple requires one), the iOS runtime and first-launch components follow automatically.
- Q: Failures during install? → A: every step that can fail on its own (downloads, Xcode download, runtime download, package install, server reachability) retries automatically with growing waits before giving up.
- Q: What does "done" mean? → A: after the install command and one sign-in, the node runs now and at every login, with no further steps.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Install and go (Priority: P1)

A Mac owner pastes one command into Terminal, signs in with their OpenCloudSim email and password when asked, and their Mac appears online in the marketplace.

**Why this priority**: This is the whole stage: hosting must take one command.

**Independent Test**: On a clean Mac (with or without Xcode), run the install command, sign in, and see the node online in "My nodes" within 2 minutes, streaming smoothly to a developer.

**Acceptance Scenarios**:

1. **Given** a Mac with Xcode and an iOS runtime, **When** the host runs the install command and signs in, **Then** the node comes online without any other step.
2. **Given** the Mac restarts and the host logs in, **Then** the node comes back online by itself.
3. **Given** a Mac without Xcode, **Then** the installer downloads and installs it (asking for the Apple ID Apple requires, and the Mac password once to accept the Xcode license), then continues.
4. **Given** Xcode without an iOS runtime, **Then** the installer downloads the latest iOS runtime and continues.
5. **Given** a download or network step fails, **Then** the installer retries it automatically (up to 5 times, waits growing from 2 s to 30 s) and resumes partial downloads; only after the last attempt does it stop with the reason, and the same command resumes where it left off.
6. **Given** the node loses the server or the simulator crashes after install, **Then** it reconnects and recovers by itself without the host doing anything.
7. **Given** a wrong OpenCloudSim password, **Then** the host is asked again (up to 3 times) and nothing is left half-installed.

---

### User Story 2 - Manage the node (Priority: P2)

The host can see whether the node is running, stop and start it, sign out, update to the latest version, and remove everything.

**Why this priority**: Hosts need control over their Mac.

**Independent Test**: `status` shows signed-in account, running state and node id; `stop` takes the node offline; `start` brings it back; re-running the install command updates in place; `uninstall` leaves no files or background service.

**Acceptance Scenarios**:

1. **Given** a running node, **When** the host stops it, **Then** it goes offline and stays off until started again (also across logins).
2. **Given** the host signs out, **Then** the node stops and the stored sign-in is deleted.
3. **Given** the install command is run again, **Then** it updates in place and keeps the sign-in and node identity.
4. **Given** uninstall, **Then** the background service, binaries and stored data are removed; the simulator device itself is left alone.

### Edge Cases

- Not enough disk space for Xcode (~40 GB with a runtime): stop before downloading, with the space needed.
- No network during install: stop with the reason, nothing installed.
- A download is corrupted: checksum mismatch stops the install.
- Intel and Apple silicon Macs are both supported.
- The Xcode layout moved a framework the input tool expects: the installer adapts without touching Xcode itself.
- The host's account is deleted or the sign-in expires: the node stops retrying with a clear log line and `status` says to sign in again.
- A simulator is already booted: it is reused; the node never boots a second one.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: One command MUST install everything the node needs, without Homebrew or system permission prompts; administrator rights only for Xcode's license step.
- **FR-002**: The installer MUST install whatever is missing: Xcode, its license acceptance and first-launch components, and an iOS runtime; it stops with a precise reason only when it cannot (unsupported macOS, no disk space, Apple ID refused).
- **FR-003**: Downloads MUST be verified against published checksums.
- **FR-004**: The installer MUST ask for sign-in once and keep the credential readable only by the host's account.
- **FR-005**: The node MUST start right after install and at every login, and restart if it crashes.
- **FR-006**: The node MUST use exactly one simulator and reuse a booted one.
- **FR-007**: The node MUST stream video headless at smooth frame rates by default (60 fps target).
- **FR-008**: Hosts MUST be able to see status, stop, start, sign out, update and uninstall with single commands.
- **FR-009**: Re-running the install command MUST update in place and keep sign-in and node identity.
- **FR-011**: Every installer step that can fail transiently MUST retry automatically with backoff (5 attempts, 2 s → 30 s), resume partial downloads, and report each retry; wrong credentials and missing disk space are not retried.
- **FR-012**: After install, server disconnects, simulator crashes and node crashes MUST recover automatically (reconnect with backoff, reboot the same simulator, service restart).
- **FR-010**: Logs MUST be kept in one known file the host can read.

### Key Entities

- **Release**: versioned set of node files per CPU type plus checksums.
- **Node install**: the host's installed files, stored sign-in, node identity and background service.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A host with Xcode goes from paste to online in under 3 minutes with one sign-in and no other input; without Xcode, the only extra input is the Apple ID and one Mac password.
- **SC-002**: 0 permission dialogs; at most 1 administrator prompt, and only when Xcode is installed by the installer.
- **SC-003**: The node is back online within 1 minute of the host logging in after a restart.
- **SC-004**: Uninstall leaves no service and no files outside the simulator device.

## Assumptions

- Apple distributes Xcode only to signed-in Apple IDs; the installer uses the open-source `xcodes` tool (downloaded as a release binary, checksum-verified) for that download.
- Supported macOS is the one the current Xcode requires; older macOS stops with the reason.
- Releases are published on the project's public GitHub releases; the install script is served from the OpenCloudSim site.
- The Flutter GUI (spec 001) stays as an optional front end; it is not part of this install.
