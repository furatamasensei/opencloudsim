# Implementation Plan: Session metering

**Branch**: `feat/metering` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

Extend `node_sessions` with price snapshot and metering columns (migration `0003_metering.sql`). The `NodeRelay`
DO tracks node-disconnect pauses in its storage (`pausedSince`, `pausedMs`) for the active session, finalizes
billing in one place (`finishSession(reason, endAt)`) for every end path (developer_left, host_stopped,
node_offline), and sends `session`/`meter` messages to the developer. New endpoints give usage summaries; the
web client shows a running-cost badge in the session view and a Usage view (`/?usage=1`).

## Technical Context

- TypeScript, Cloudflare Workers + D1 + Durable Objects (cloud/), Nuxt 4 + Pinia (app/). No new dependencies.
- All money is integer micro-credits (1 credit = 1,000,000). No floats in stored values.
- Tests: cloud vitest (`@cloudflare/vitest-plugin`), web `bun test ./app/tests`.

## Constitution Check

UI/logic separation (store computes the running cost, components render) · tested changes (formula and pause
tests in DO) · measurable latency unaffected (no per-frame work; meter messages only on start/pause/resume) ·
simplicity (no timers in the DO; the client ticks locally). PASS

## Design notes

- Pause starts when the node socket closes while a session is active (`webSocketClose` for the node) and ends
  when the same node says `hello` again. `pausedMs += now - pausedSince` on resume.
- `node_offline` end: `endAt = pausedSince` (the drop moment), not the alarm time. Developer leaving while paused:
  `endAt = pausedSince` as well, so the open pause is not billed.
- `billable_ms = endAt - started_at - pausedMs` (never below 0).
- `started_at` and the price are written in the same insert; price = node's model price or `*` from `device_prices`.
