# Feature Specification: Build developer apps on the host

**Feature Branch**: `feat/host-builds`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "A simulator alone is useless: developers must be able to build their app from their existing code and run it on the rented simulator. Builds run on the host Mac, isolated in a separate macOS user."

## Clarifications

### Session 2026-12-21

- Q: Where do builds run? → A: on the host Mac that serves the session (no separate build service).
- Q: How is the host protected from developer code (build scripts run arbitrary code)? → A: builds run as a dedicated hidden macOS role account (`_ocsbuild`, non-admin), never as the host's own user.
- Q: Does the build account change the host's Mac login? → A: no. It is a role account: not on the login window or FileVault unlock screen, cannot log in graphically, has no folder in /Users; auto-login, passwords and Touch ID are unchanged.
- Q: Host intervention? → A: the installer creates the account once with the Mac password (one prompt, combined with the Xcode license prompt when Xcode is also installed). Nothing afterwards.
- Q: Is build time billed? → A: yes, as normal session time.
- Q: How do developers pick code? → A: like Vercel: connect GitHub (GitHub App installation where the user chooses which repositories to grant) and pick a repository and branch from a list; pasting a git URL stays available.
- Q: Which credential reaches the host? → A: only a short-lived (1 hour), repository-scoped token minted by the platform for that one fetch; never the user's GitHub sign-in.
- Q: How is a build monitored? → A: a build panel next to the simulator with stages (fetch, dependencies, compile with progress such as 34/120, install, launch), live log, errors pinned with file and line, and a build history.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Pick a repository from GitHub (Priority: P1)

A developer connects their GitHub account once (choosing which repositories to grant), then during a session picks a repository and branch from a searchable list, picks the scheme, and the app builds, installs and opens on the simulator.

**Why this priority**: Picking from a list is the expected flow (as on Vercel) and avoids copying URLs and tokens.

**Independent Test**: Connect GitHub granting one private sample repository, pick it in a session, see the app running; a repository not granted does not appear.

**Acceptance Scenarios**:

1. **Given** GitHub is not connected, **When** the developer chooses "Connect GitHub", **Then** they grant access on GitHub (all or selected repositories) and return to the build panel with the list loaded.
2. **Given** a connected account, **Then** only granted repositories are listed, searchable, with branches selectable (default branch preselected).
3. **Given** a build starts, **Then** the host receives only a 1-hour token limited to that repository.
4. **Given** the developer revokes access on GitHub, **Then** the list empties and builds from those repositories are refused with the reason.

---

### User Story 2 - Build from a git URL (Priority: P1)

During a session a developer gives a git URL (and branch), picks the app scheme from the list found in the project, and the app builds on the host, installs on the simulator and opens, while the build log streams to their browser.

**Why this priority**: This turns the rented simulator into something useful.

**Independent Test**: With a public sample Xcode project, the developer pastes its URL, picks the scheme, and within the build time sees the app running on the streamed simulator.

**Acceptance Scenarios**:

1. **Given** a session and a public git URL, **When** the developer submits it, **Then** the host fetches it and lists the buildable schemes.
2. **Given** a chosen scheme, **When** the build succeeds, **Then** the app is installed on the session's simulator and launched.
3. **Given** a build error, **Then** the developer sees the full log with the error, and the simulator keeps running.
4. **Given** a private repository, **When** the developer supplies an access token, **Then** it is used only for that fetch and never stored.

---

### User Story 3 - Build from uploaded source (Priority: P2)

A developer uploads a zip of their project instead of a git URL.

**Why this priority**: Not all code lives in a reachable git host.

**Independent Test**: Upload a zipped sample project, pick the scheme, see it running.

**Acceptance Scenarios**:

1. **Given** a zip up to the size limit, **Then** it is unpacked and handled like a fetched repository.
2. **Given** a zip over the limit or not a valid archive, **Then** it is refused with the reason.

---

### User Story 4 - Monitor the build (Priority: P1)

While a build runs, the developer sees which stage it is in (fetching, resolving dependencies, compiling with a count such as 34/120, installing, launching), elapsed time, and the live log; on failure the errors are listed with file and line at the top; past builds of their sessions are listed with status, duration and log.

**Why this priority**: Without visibility a 5-minute build looks broken.

**Independent Test**: Start a build, watch stages advance and the compile count rise; break a file, rebuild, see the error with its file and line pinned; reopen the history and read the earlier log.

**Acceptance Scenarios**:

1. **Given** a running build, **Then** the current stage, elapsed time and compile progress update live.
2. **Given** a failed build, **Then** errors are listed first with file, line and message, followed by the full log.
3. **Given** the developer closes and reopens the panel or reloads the page during the session, **Then** the running build and its log so far are shown again.
4. **Given** past builds, **Then** the developer sees each with source, scheme, status, duration and its log for 7 days.
5. **Given** a running build, **When** the developer cancels it, **Then** it stops and the simulator keeps running.

---

### User Story 5 - Rebuild quickly (Priority: P2)

After changing code, the developer rebuilds within the same session; unchanged dependencies and intermediate results are reused so the second build is faster.

**Independent Test**: A second build of the same project in the same session finishes faster than the first.

### Edge Cases

- A build runs longer than the limit: it is stopped and the developer is told.
- The session ends during a build: the build is stopped and the workspace deleted.
- The developer's code tries to read the host's files: refused by the operating system (the build account has no access).
- Two builds requested at once in a session: the second waits or replaces the first, never runs in parallel.
- The project needs tools the host does not have (CocoaPods, Flutter, React Native toolchains): the developer is told which tool is missing.
- Disk space low on the host: refuse the build with the reason.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Developers MUST be able to start a build from a connected GitHub repository, a git URL (optional branch and access token) or an uploaded zip, only while their session is active.
- **FR-011**: Developers MUST be able to connect GitHub by granting the platform's GitHub integration access to all or selected repositories, list and search granted repositories and branches, and disconnect.
- **FR-012**: The host MUST receive only a repository-scoped credential valid for at most 1 hour per build; the user's GitHub sign-in MUST never leave the platform.
- **FR-013**: The build panel MUST show stage, elapsed time, compile progress, live log, pinned errors (file, line, message), and allow cancel; it MUST survive page reloads during the session.
- **FR-014**: Build history (source, scheme, status, duration, log) MUST be kept per developer for 7 days and visible only to that developer.
- **FR-002**: The system MUST list the project's buildable app schemes for the developer to choose.
- **FR-003**: Builds MUST run on the session's host as the dedicated build account, never as the host's user, and that account MUST NOT be able to read the host's personal files.
- **FR-004**: The build account MUST be a hidden role account that does not appear on the login or FileVault screens and does not change how the host logs in.
- **FR-005**: The installer MUST create the build account once, with at most one administrator prompt per install.
- **FR-006**: The build log MUST stream to the developer live; the full log stays available until the session ends.
- **FR-007**: A successful build MUST be installed on the session's simulator and launched; the simulator is the same one used for the session (never a second one).
- **FR-008**: Each session MUST get a fresh workspace; it and any access token MUST be deleted when the session ends.
- **FR-009**: Builds MUST have limits: one at a time per session, maximum duration 30 minutes, upload size 100 MB (free-plan request limit), and a disk-space check.
- **FR-010**: Build time MUST be billed as normal session time.

### Key Entities

- **Build**: session, source (git URL + branch, or upload), scheme, state (fetching, listing, building, installing, done, failed, stopped), log, start and end times.
- **Workspace**: per-session folder owned by the build account, deleted at session end.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A developer goes from pasting a git URL of a small sample app to seeing it run in under 5 minutes.
- **SC-002**: 0 host files readable by developer code (verified by an attempted read during a build).
- **SC-003**: 0 changes to the host's login screen, FileVault screen or login behavior after install.
- **SC-004**: A rebuild in the same session takes less time than the first build.

## Assumptions

- First release supports native Xcode projects and workspaces (Swift Package Manager dependencies included); CocoaPods, Flutter and React Native come later, as host-installed toolchains.
- Builds have network access to fetch dependencies.
- Hosts are administrators of their Mac (needed once to create the build account); for non-admin hosts the build feature stays off.
- Depends on spec 009 (Google and GitHub sign-in) for the GitHub connection, spec 007 (CLI installer) for account creation and on the node's existing app install path.
