# Implementation Plan: Build developer apps on the host

**Branch**: `feat/host-builds` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

The developer drives builds from a build panel on the simulator page. Requests travel on the existing relay socket
(developer → NodeRelay DO → node); the DO checks the active session, mints a 1-hour repository-scoped GitHub App
installation token for GitHub sources, records the build in D1 and forwards a `build-start` to the node. The node runs
a hidden `opencloudsim build-runner` subcommand as the `_ocsbuild` role account through a NOPASSWD sudoers rule limited
to that one binary; it clones (or unpacks the uploaded zip), lists schemes, runs `xcodebuild` for the simulator into a
per-session workspace under `/Users/Shared/OpenCloudSim/builds/<session>`, and streams structured events (stage,
compile count, log batches, parsed errors) back. The node (host user) installs the `.app` with `simctl install` on the
session's simulator and launches it. The DO persists status and log chunks to D1 and forwards events to the developer.

## Technical Context

- **Role account**: the installer runs once with sudo: `sysadminctl -addUser _ocsbuild -roleAccount` (hidden, no GUI
  login, no /Users folder), creates `/Users/Shared/OpenCloudSim/builds` owned by `_ocsbuild:staff` mode 2750 (host user
  is in staff → can read products, cannot write), and `/etc/sudoers.d/opencloudsim` with
  `<host> ALL=(_ocsbuild) NOPASSWD: <home>/.opencloudsim/bin/opencloudsim build-runner *`, validated with `visudo -cf`.
  Combined with the Xcode license prompt when that also runs. Non-admin host → builds reported unavailable.
- **GitHub**: the existing GitHub App (slug `opencloudsim`). User access tokens from GitHub sign-in/link are now stored
  AES-GCM encrypted (`TOKEN_ENC_KEY` secret) with refresh tokens; repository list uses `GET /user/installations` and
  `/user/installations/{id}/repositories` with the user token; build tokens use the app JWT (RS256, `GITHUB_APP_ID`,
  `GITHUB_APP_PRIVATE_KEY` PKCS#8 secret) → `POST /app/installations/{id}/access_tokens` with `repositories:[name]`,
  `permissions:{contents:read}`. "Add repositories" links to `https://github.com/apps/opencloudsim/installations/new`.
- **Uploads**: zip ≤ 100 MB (Workers request body limit on the free plan), sent as binary frames on the relay socket
  (256 KiB chunks with sequence numbers), forwarded by the DO to the node, which writes them into the workspace.
- **Storage**: `builds` and `build_logs` (64 KiB chunks, max 2 MiB per build) in D1; a daily cron deletes builds older
  than 7 days.
- **Limits**: one build per session, 30 min timeout, disk ≥ 10 GB free, workspace deleted when the renter disconnects
  or the session ends.

## Constitution Check

Isolation (role account, sudo limited to one command, workspace permissions) · secrets never reach hosts except the
1-hour repo token · validated at every edge · tested with fakes (GitHub API, xcodebuild output fixtures, sudo spawn) ·
no new dependencies. PASS
