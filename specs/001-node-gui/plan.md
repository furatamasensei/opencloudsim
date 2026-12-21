# Implementation Plan: Node control GUI

**Branch**: `feat/node-gui` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)
**Input**: Feature specification from `specs/001-node-gui/spec.md`

## Summary

A Flutter desktop app in `gui/` with one 800x800 window: a Start/Stop toggle button at the top left and a monospace,
auto-following log panel below it. Node behavior is mocked: a `NodeController` (ChangeNotifier) flips running state,
logs start/stop, and emits a sample line every second while running, keeping the last 1000 lines.

## Technical Context

**Language/Version**: Dart 3 / Flutter 3.50 (stable, installed)
**Primary Dependencies**: Flutter SDK only (no packages)
**Storage**: None (in-memory log lines)
**Testing**: `flutter test` (widget test + controller test)
**Target Platform**: Windows desktop (UI review on this device), macOS desktop (dmg target)
**Project Type**: Desktop app
**Performance Goals**: New log line visible within 1 s (SC-002)
**Constraints**: 800x800 window set in the native runners; no extra dependencies; memory bounded to 1000 lines
**Scale/Scope**: One screen, one controller

## Constitution Check

- I. Real Devices Only: PASS. Mocking is allowed here because the spec labels this version a UI prototype (FR-006); the mock lives in one clearly named place.
- II. Separation of UI and Logic: PASS. `NodeController` owns state and timing; the widget only renders it and calls `toggle()`.
- III. Tested Changes: PASS. Controller test (toggle, logging, 1000-line cap) and a widget test (button label, lines appear).
- IV. Measurable Latency: N/A for a mocked UI.
- V. Simplicity: PASS. No packages; window size set in the existing runner files instead of adding `window_manager`.

## Project Structure

### Documentation (this feature)

```text
specs/001-node-gui/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
└── tasks.md
```

### Source Code (repository root)

```text
gui/
├── lib/
│   ├── main.dart              # app + NodeScreen widget
│   └── node_controller.dart   # running state, log lines, mocked output
├── test/
│   ├── node_controller_test.dart
│   └── widget_test.dart
├── windows/runner/main.cpp    # 800x800 window
└── macos/Runner/MainFlutterWindow.swift  # 800x800 window
```

**Structure Decision**: A separate `gui/` Flutter project beside the existing Nuxt app and `node/` script, so the Bun
toolchain and Flutter toolchain stay independent.

## Complexity Tracking

None.
