# Tasks: Build developer apps on the host

## Phase 1: Cloud (agent: cloud-builds)
- [x] T001 Migration `0007_builds.sql`; secrets `TOKEN_ENC_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (+ test values); cron trigger daily cleanup
- [x] T002 Store GitHub user tokens encrypted at sign-in/link (oauth.ts) with refresh; `cloud/src/github.ts` (app JWT RS256, installation token per repo, user installations/repos/branches)
- [x] T003 Build HTTP API per contracts/api.md
- [x] T004 NodeRelay: build/upload message routing per contracts/relay-build.md, session checks, token minting, D1 persistence, cleanup on renter leave/session end
- [x] T005 Tests first (mocked GitHub fetch): JWT shape, token scoped to one repo, repos only from user installations, messages refused without active session, token never stored/forwarded to the developer, log chunking cap, history scoped to owner, 7-day cleanup

## Phase 2: Node (agent: node-builds)
- [x] T006 `opencloudsim build-runner` (git clone with GIT_ASKPASS, zip unpack with path traversal guard, `xcodebuild -list -json`, simulator build with derived data in workspace, timeout, output parser: stages, compile count, errors file:line:col)
- [x] T007 Node side of the relay contract: spawn runner via `sudo -n -u _ocsbuild`, log batching, install `.app` with simctl on the session simulator, read bundle id, launch, cancel, cleanup, upload frames to workspace, `build-unavailable` when sudo rule missing
- [x] T008 Installer: role account, shared workspace dir, sudoers rule validated with visudo, one sudo prompt (merged with Xcode license step); uninstall removes them
- [x] T009 Tests first: parser fixtures (success, compile errors, linker error, missing scheme), zip traversal refused, token absent from argv/logs, runner command built correctly, batching, cleanup

## Phase 3: Web (agent: web-builds)
- [x] T010 `app/stores/builds.ts`: sources (GitHub repo picker data, URL, zip upload chunks), schemes, build lifecycle from build-events, errors, cancel, reload-resume, history
- [x] T011 `BuildPanel.vue` beside the simulator: source tabs (GitHub with search + branch, URL + optional token, Upload zip), scheme select, stage stepper, compile count, elapsed, live log (virtualized tail), pinned errors, cancel; GitHub not connected → Connect / Add repositories buttons
- [x] T012 `BuildsView.vue` at `/?builds=1` history with log viewer; tests first for the store

## Phase 4: Parent
- [ ] T013 Tests, typecheck; migration; secrets (PKCS#8 key); deploy; release node; install on the Mac Studio (role account); live: GitHub repo build → app running, URL build, zip build, cancel, error display, isolation check (build cannot read the host's home)
