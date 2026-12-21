# Tasks: One-command host install (CLI)

## Phase 1: CLI (agent: cli-node)
- [ ] T001 Tests first: arg parsing, plist rendering, credentials store (0600, round trip), env defaults for `run`, 401 handling, login retries network errors but not wrong passwords, simulator reboot on crash reuses the same device
- [ ] T002 [US1] `node/cli.ts` commands `login`, `run` (defaults + exit on sign-in expiry), `start` (LaunchAgent), wired from `node/main.ts`; keep `--relay`
- [ ] T003 [US2] `logout`, `stop`, `status`, `uninstall`, `--version`, `help`
- [ ] T004 `package.json` script `build:node` producing both arch binaries

## Phase 2: Installer and release (agent: installer)
- [ ] T005 [US1] `public/install.sh` per contract (POSIX sh, idempotent, retry helper with backoff on every network step, checksum, installs Xcode via xcodes / iOS runtime / iPhone device when missing, Xcode mirror, venv, /dev/tty login)
- [ ] T006 `.github/workflows/release-node.yml` on tag `node-v*` (macOS runner: bun compile both arches, universal helper via lipo, idb_companion, tarballs, SHA256SUMS, release)
- [ ] T007 README host quickstart = the one command; document commands

## Phase 3: Parent
- [ ] T008 Run tests/typecheck; build a tarball on the Mac Studio, install with `OCS_TARBALL`, verify online + smooth stream + restart via launchctl + uninstall; deploy Worker (serves /install.sh)
