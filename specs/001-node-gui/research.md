# Research: Node control GUI

## Window size

- Decision: set 800x800 in `windows/runner/main.cpp` (`Win32Window::Size`) and `macos/Runner/MainFlutterWindow.swift` (`setContentSize`).
- Rationale: the runners already create the window; two one-line edits avoid a plugin.
- Alternatives considered: `window_manager` package (extra dependency for one value).

## Mocked node behavior

- Decision: `NodeController` uses `Timer.periodic(1s)` to append sample lines while running.
- Rationale: matches FR-006 and is easy to drive in tests with `tester.pump`.
- Alternatives considered: spawning the real `node/main.ts` binary (out of scope for this version).

## Log panel

- Decision: `ListView.builder` over the line list, scrolled to the end after each new line when the user is already at the bottom.
- Rationale: handles 1000 lines cheaply and lets the user scroll up without being yanked back.
- Alternatives considered: a single `SelectableText` (re-lays out everything on each line).
