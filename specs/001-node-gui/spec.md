# Feature Specification: Node control GUI

**Feature Branch**: `feat/node-gui`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "We no longer need a GitHub Actions workflow to run our node; future nodes simply install the dmg. First we need a GUI: a simple 800x800 window with a start button that toggles into a stop button at the top left, and a logging panel below it. Make it with Flutter and run it on this device so I can see the UI. Behavior can be mocked for now."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Start and stop the node from a window (Priority: P1)

A Mac owner who installed the node dmg opens the app and sees one window with a Start button in the top-left corner.
Pressing Start begins the node; the button turns into Stop. Pressing Stop ends it and the button turns back into Start.

**Why this priority**: Starting and stopping is the whole job of the app; without it nothing else matters.

**Independent Test**: Launch the app, press Start, confirm the button reads Stop; press Stop, confirm it reads Start.

**Acceptance Scenarios**:

1. **Given** the app just opened, **When** the user looks at it, **Then** a Start button is at the top left and the node is stopped.
2. **Given** the node is stopped, **When** the user presses Start, **Then** the button reads Stop.
3. **Given** the node is running, **When** the user presses Stop, **Then** the button reads Start.

---

### User Story 2 - Watch what the node is doing (Priority: P2)

While the node runs, the owner sees its log lines appear in a panel below the button, newest at the bottom, so they can
tell it is working without opening a terminal.

**Why this priority**: The terminal window from the current `.command` launcher is the only feedback today; the panel replaces it.

**Independent Test**: Press Start and watch new lines appear in the panel; press Stop and confirm lines stop appearing.

**Acceptance Scenarios**:

1. **Given** the node is running, **When** it produces a log line, **Then** the line appears at the bottom of the panel and the panel follows it.
2. **Given** the node was stopped, **When** time passes, **Then** no new lines appear, and earlier lines stay visible.
3. **Given** many lines were logged, **When** the user scrolls up, **Then** older lines are readable.

### Edge Cases

- Pressing Start/Stop rapidly never leaves the button and the node state out of step.
- A very long session keeps memory bounded: only the most recent lines are kept.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The app MUST open a single window of 800x800 logical pixels.
- **FR-002**: The window MUST show one button at its top-left corner labeled Start while the node is stopped and Stop while it runs.
- **FR-003**: Pressing the button MUST toggle the node between running and stopped.
- **FR-004**: The window MUST show a log panel filling the space below the button, in a monospace font, newest line at the bottom, scrollable.
- **FR-005**: Start and stop MUST each add a log line saying so.
- **FR-006**: In this version node behavior MUST be mocked: while running, a sample log line is produced about once a second; no real process is started.
- **FR-007**: The log panel MUST keep at most the most recent 1000 lines.

### Key Entities

- **Node session**: running or stopped, plus its ordered log lines.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A user can start and stop the node with one click each, and the button label always matches the state.
- **SC-002**: A new log line is visible within 1 second of being produced.
- **SC-003**: The app runs on this Windows device for UI review; the same code targets macOS for the dmg.

## Assumptions

- The real node is the existing `node/main.ts` binary; wiring it to the button and packaging the app into the dmg are later features.
- Removing the GitHub Actions session workflow is a separate follow-up once the dmg node replaces it.
- No settings (port, bind address) in this version.
