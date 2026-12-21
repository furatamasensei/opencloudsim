# OpenCloudSim Constitution

## Core Principles

### I. Real Devices Only
Every frame shown to users comes from a real Apple iOS Simulator and every input is injected into it. No fake
simulators in shipped code; mocks are allowed only in tests and in explicitly labeled UI prototypes.

### II. Separation of UI and Logic
UI layers only render state and forward user intent. Sockets, process control, device state and input handling
live in stores/services that can be tested without the UI.

### III. Tested Changes
New non-trivial logic (a branch, a loop, a parser, process control) ships with a small automated test. Only the
tests affected by a change run before a PR; the full suite runs on request.

### IV. Measurable Latency
Interactive paths (input, video) carry logging that separates network time from server time, so delay can be
attributed before it is fixed.

### V. Simplicity
The smallest change that fully solves the problem wins. Reuse what the codebase already has; no abstractions,
options or dependencies nobody asked for.

## Security and Distribution

- Input from browsers and nodes is validated at the server boundary.
- No secrets in the repository; tunnel and API tokens live in CI secrets or user-only files.
- Device nodes are distributed as a macOS dmg that a non-developer can double-click.

## Development Workflow

- Every change goes on a branch with Conventional Commits; PRs fill the repo template and merge only when every
  check passes.
- New features follow Spec Kit: specify, plan, tasks, analyze, implement.

## Governance

This constitution guides every spec and plan in this repo. Amendments are made through a PR that updates this file
and its version.

**Version**: 1.0.0 | **Ratified**: 2026-12-21 | **Last Amended**: 2026-12-21
