# Implementation Plan: Host payouts

**Branch**: `feat/payouts` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

Migration `0005_payouts.sql` adds `payout_methods` and `payouts`. Earnings are computed from `node_sessions.host_share_micro`
joined to `nodes.owner_id` (no copy), split by `ended_at` vs now − 14 days. Requests insert a payout with a details
snapshot only if the computed available ≥ $10 and no open request exists, in one guarded statement (`INSERT … SELECT …
WHERE`), plus a partial unique index allowing one `requested` payout per account. Admin endpoints check the caller's
email against `ADMIN_EMAILS` (secret, comma-separated, case-insensitive). Web: Earnings view `/?earnings=1` for hosts and
Payouts admin view `/?admin=1`.

## Technical Context

Workers + D1 (cloud/), Nuxt 4 + Pinia (app/). No new dependencies. Money in integer micro-USD (1 credit = $1 = 1,000,000).
Constants: `HOLD_MS = 14 days`, `MIN_PAYOUT_MICRO = 10,000,000`.

## Constitution Check

UI/logic separation (stores) · tested (earnings buckets, guarded request, double request race, admin auth, state
transitions) · latency unaffected · simplicity (computed earnings, manual rail, no new deps). PASS
