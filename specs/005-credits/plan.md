# Implementation Plan: Credits

**Branch**: `feat/credits` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

Own ledger in D1 (`credit_entries` + `accounts.balance_micro` kept in step in one `DB.batch`), Dodo Payments
one-time products per pack, a checkout endpoint that returns the Dodo `checkout_url`, and a signed webhook that
credits the pack exactly once (dedupe by `webhook-id`, unique `payment_id`). The NodeRelay DO refuses developers
with balance ≤ 0 (close 4402), debits the session cost in `finishSession`, and schedules a `cutoffAt` alarm
(next to `offlineAt`/`freeAt`) that ends the session with `credits_exhausted`. The web client shows the balance,
a Credits view (`/?credits=1`) with packs and history, and handles 4402 and the `credits_exhausted` end.

## Technical Context

- Workers + D1 + DO (cloud/), Nuxt 4 + Pinia (app/). New dependency in cloud/ only: `dodopayments` (SDK, fetch-based;
  used for `checkoutSessions.create` and `webhooks.unwrap`). If it cannot run in Workers, use `standardwebhooks` + fetch.
- Config (server only): secrets `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`; vars `DODO_PAYMENTS_ENVIRONMENT`
  (default `test_mode`), `DODO_PRODUCT_PACK_10|25|50|100` (product ids), `PUBLIC_BASE_URL` (return URL).
- Money: integer micro-credits everywhere (10 credits = 10,000,000).

## Constitution Check

UI/logic separation (credits store) · tested (webhook signature/dedupe, ledger invariant, cutoff alarm, 4402) ·
latency unaffected · simplicity (own ledger, fixed packs, no subscriptions). PASS

## Design notes

- Cutoff: at accept, read `balance_micro` (B, > 0) and price P → `allowedMs = floor(B * 3_600_000 / P)`; store
  `allowedMs` in DO storage; `cutoffAt = startedAt + pausedMs + allowedMs` while running; while paused no cutoff;
  recompute on resume. `alarm()` handles the earliest of `offlineAt`, `freeAt`, `cutoffAt`.
- Debit: `finishSession` writes the session row, a `session` entry `-cost_micro` (unique `session_id`) and
  `balance_micro -= cost_micro` in one batch. For `credits_exhausted`, billable = allowedMs, so cost ≤ B.
- Webhook: raw body → `unwrap`; on `payment.succeeded` map product id → pack server-side, account from
  `metadata.account_id`; one batch: insert `webhook_events(webhook_id)`, insert entry (unique `payment_id`),
  update balance. Duplicate → 200 no-op. Bad signature → 401.
