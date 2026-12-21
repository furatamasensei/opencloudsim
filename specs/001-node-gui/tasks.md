# Tasks: Node control GUI

**Input**: Design documents from `specs/001-node-gui/`
**Prerequisites**: plan.md, spec.md, research.md, data-model.md, quickstart.md

## Phase 1: Setup

- [x] T001 Create the Flutter project in `gui/` for Windows and macOS (`flutter create --platforms=windows,macos --project-name opencloudsim_node gui`)
- [x] T002 [P] Set the window to 800x800 in `gui/windows/runner/main.cpp`
- [x] T003 [P] Set the window to 800x800 in `gui/macos/Runner/MainFlutterWindow.swift`

## Phase 2: User Story 1 - Start and stop (P1)

**Independent Test**: press Start, label reads Stop; press Stop, label reads Start.

- [x] T004 [US1] Write controller test for toggle and start/stop log lines in `gui/test/node_controller_test.dart`
- [x] T005 [US1] Implement `NodeController` (running, lines, toggle, dispose) in `gui/lib/node_controller.dart`
- [x] T006 [US1] Write widget test for the button label in `gui/test/widget_test.dart`
- [x] T007 [US1] Implement the window with the top-left Start/Stop button in `gui/lib/main.dart`

## Phase 3: User Story 2 - Log panel (P2)

**Independent Test**: press Start, lines appear about once a second; press Stop, they stop.

- [x] T008 [US2] Extend controller test: mock line every second while running, none after stop, 1000-line cap
- [x] T009 [US2] Implement the mock timer and line cap in `gui/lib/node_controller.dart`
- [x] T010 [US2] Extend widget test: lines appear in the panel
- [x] T011 [US2] Implement the monospace auto-following log panel in `gui/lib/main.dart`

## Phase 4: Polish

- [x] T012 Run `flutter analyze` and `flutter test` in `gui/`
- [x] T013 Run on this device with `flutter run -d windows` for UI review
- [x] T014 Add a short GUI section to `README.md`

## Dependencies

T001 before all; T002/T003 parallel; US1 before US2; tests before implementation in each story.
