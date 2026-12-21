# Implementation Plan: One-command host install (CLI)

**Branch**: `feat/cli-installer` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

`node/main.ts` becomes a CLI with subcommands (`login`, `logout`, `start`, `stop`, `run`, `status`, `uninstall`), compiled
with `bun build --compile` into one binary per arch. A release workflow on a macOS runner builds the binaries, the
universal native capture helper, bundles idb_companion, and publishes tarballs + `SHA256SUMS` to GitHub Releases on tag
`node-v*`. `public/install.sh` (served by the Worker at `/install.sh`) installs missing prerequisites (no Xcode → `xcodes install --latest --experimental-unxip` into `/Applications` after an Apple ID prompt on the TTY, `sudo xcodebuild -license accept` and `xcodebuild -runFirstLaunch`, `xcode-select -s` only through `DEVELOPER_DIR` for our processes; no iOS runtime → `xcodebuild -downloadPlatform iOS`), downloads and verifies the
tarball, installs into `~/.opencloudsim`, creates a private Python venv with fb-idb, adapts the Xcode layout if
SimulatorKit moved (symlink mirror under `~/.opencloudsim/xcode`, the fix proven on the Mac Studio), links
`~/.local/bin/opencloudsim`, then runs `opencloudsim login` and `opencloudsim start` reading from `/dev/tty`.
`start` writes a LaunchAgent (`org.opencloudsim.node`, RunAtLoad, KeepAlive) that runs `opencloudsim run`.

## Technical Context

Bun 1.x (`--compile --target=bun-darwin-arm64|bun-darwin-x64`), Swift (helper, universal via lipo), POSIX sh
(installer), launchd (`launchctl bootstrap/bootout gui/$UID`). No new npm dependencies. The existing `--relay` mode
stays for the Flutter GUI. Defaults set by `run` when unset: `IOS_CAPTURE_BIN` (helper next to the binary),
`IOS_VIDEO_FPS=60`, `IOS_VIDEO_SCALE=0.75`, PATH with bundled idb_companion and the venv's idb, `DEVELOPER_DIR` when
the Xcode mirror exists. Server URL defaults to the production Worker; `--server` overrides.

## Constitution Check

Logic separated and unit-tested (arg parsing, plist rendering, token storage, env defaults) · installer validates at the
edge and is idempotent · latency unchanged (same relay path) · simplicity: no new deps, no signing. PASS
